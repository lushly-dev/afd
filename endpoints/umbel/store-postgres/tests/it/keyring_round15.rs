//! Targeted failing-first regression tests for PR 1 Round 15 findings (`454`–`457`):
//! - `454`: `destroy_period_under_item_lock` final commit reconciliation (`LostAckAfterCommit` /
//!   `LostAckUnknown`) across both `resume_pending_destructions` and reconciled `tx1` in
//!   `destroy_epoch_key`.
//! - `455`: `'creating'` period reservation commit reconciliation distinguishing committed
//!   reservation (`intent_recorded == true`), definite abort (`!intent_recorded && !commit_unknown`),
//!   and unknown outcome (`commit_unknown == true`).
//! - `456`: `rekey_on_demand` pre-write `Busy` lock timeout on `head FOR UPDATE` leaves
//!   `uncertain_destroyed_epochs` empty.
//! - `457`: `rekey_on_demand` error after a committed epoch switch before batch 0 reports
//!   unmeasured `remaining_rows` rather than `0`.

use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use umbel_store::{DocumentStore, Expect, StoreError};
use umbel_store_postgres::keyring::PeriodAllocation;
use umbel_store_postgres::{
    CommitFault, Keyring, KeyringBackend, NAMING_KEY, PgDocumentStore, PgKeyAdmin, PgPool,
    PgSpaceContext, PostgresKeyring, TestClock, TestKeyService, TxMode, begin_write_tx,
    migrate_keyring, migrate_meta, migrate_space,
};
use umbel_testkit_pg::PgCluster;

use crate::support::{open_runtime_and_admin, test_schema};

fn start_clusters(
    t0: i64,
) -> (
    Arc<PgCluster>,
    PgPool,
    umbel_store_postgres::PgAdminConnection,
    PgCluster,
    PgPool,
    Arc<TestClock>,
    Arc<PostgresKeyring>,
) {
    let content = Arc::new(PgCluster::start().expect("content cluster"));
    let (content_pool, content_admin) = open_runtime_and_admin(&content);
    migrate_meta(&content_admin, content.runtime().user()).expect("migrate meta");
    let kr_cluster = PgCluster::start().expect("keyring cluster");
    let (kr_pool, kr_admin) = open_runtime_and_admin(&kr_cluster);
    migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("migrate keyring");
    let clock = Arc::new(TestClock::new(t0));
    let ks = Arc::new(TestKeyService::with_clock_and_delay(clock.clone(), 0));
    let pg_kr = Arc::new(PostgresKeyring::new(kr_pool.clone(), ks).with_clock(clock.clone()));
    let _ = pg_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("bootstrap");
    (
        content,
        content_pool,
        content_admin,
        kr_cluster,
        kr_pool,
        clock,
        pg_kr,
    )
}

#[test]
fn round15_454_period_finalization_lost_commit_reconciles_and_propagates_commit_unknown() {
    let (content, content_pool, content_admin, _kr, kr_pool, clock, pg_kr) =
        start_clusters(1_760_000_000_000);
    let keyring = Arc::new(Keyring::new(pg_kr.clone() as Arc<dyn KeyringBackend>));
    let schema = test_schema("r15-454-period-fin");
    migrate_space(
        &content_admin,
        &schema,
        content.runtime().user(),
        "st-r15-454",
    )
    .expect("migrate");
    let admin = PgKeyAdmin::new(
        content_pool,
        Arc::clone(&keyring),
        "main",
        "r15-454-period-fin",
        schema.clone(),
        24,
    )
    .with_clock(clock.clone());
    admin.initialize_epoch().expect("init ep 1");
    let _ = admin
        .rekey_on_demand(true, 30, None)
        .expect("rotate to ep 2");

    // Case A: Reconciled `tx1` (`LostAckAfterCommit`) + `LostAckUnknown` on period finalization
    // (`tx2` inside `destroy_period_under_item_lock`) -> must propagate `commit_unknown == true`.
    clock.advance_ms(31 * 86_400_000);
    pg_kr.inject_next_commit_fault(CommitFault::LostAckAfterCommit);
    pg_kr.inject_next_period_finalize_commit_fault(CommitFault::LostAckUnknown);
    let err = admin
        .try_run_maintenance_cycle_with_allocation(30, 16, Duration::ZERO, None, false)
        .expect_err("LostAckUnknown on period finalize after reconciled tx1 must return Err");
    assert!(
        err.partial.commit_unknown,
        "LostAckUnknown on period finalize via reconciled tx1 must set commit_unknown = true: {:?}",
        err.partial
    );

    // Case B: Leave a `'destroying'` period row and lose ACK on `resume_pending_destructions`:
    // first `LostAckUnknown` must set `maint.partial.commit_unknown = true`, then
    // `LostAckAfterCommit` must reconcile as `Ok` and finalize the row to `'destroyed'`.
    let _ = admin
        .rekey_on_demand(true, 30, None)
        .expect("rotate to ep 3");
    let ep2_period = pg_kr
        .list_epochs("main", schema.as_str())
        .expect("list")
        .into_iter()
        .find(|e| e.epoch == 2)
        .expect("ep 2")
        .period_id;
    clock.advance_ms(31 * 86_400_000);
    // Simulate a worker crash right after epoch 2 delete committed and marked period `'destroying'`.
    kr_pool
        .runtime()
        .block_on({
            let inner = kr_pool.inner().clone();
            let s = schema.as_str().to_owned();
            let p_i64 = i64::try_from(ep2_period).unwrap();
            async move {
                let mut c = inner.get().await.expect("conn");
                let tx = begin_write_tx(&mut c, TxMode::Rotation).await.unwrap();
                tx.execute(
                    "DELETE FROM umbel_keyring.epoch_keys WHERE backend_id = 'main' AND schema_name = $1 AND epoch = 2",
                    &[&s],
                )
                .await
                .unwrap();
                tx.execute(
                    "UPDATE umbel_keyring.period_keys SET state = 'destroying' WHERE backend_id = 'main' AND period_id = $1",
                    &[&p_i64],
                )
                .await
                .unwrap();
                tx.commit().await.unwrap();
                Ok(())
            }
        })
        .expect("mark period destroying");
    pg_kr.inject_next_period_finalize_commit_fault(CommitFault::LostAckUnknown);
    let resume_err = admin
        .try_run_maintenance_cycle_with_allocation(30, 16, Duration::ZERO, None, false)
        .expect_err(
            "LostAckUnknown on resume_pending_destructions period finalize must return Err",
        );
    assert!(
        resume_err.partial.commit_unknown,
        "LostAckUnknown during resume_pending_destructions must set commit_unknown = true: {:?}",
        resume_err.partial
    );
    // Also verify `LostAckAfterCommit` on period finalization reconciles as `Ok`!
    pg_kr.inject_next_period_finalize_commit_fault(CommitFault::LostAckAfterCommit);
    let resume_ok = admin
        .try_run_maintenance_cycle_with_allocation(30, 16, Duration::ZERO, None, false)
        .expect("LostAckAfterCommit on period finalize must reconcile as Ok");
    assert!(!resume_ok.commit_unknown);
}

#[test]
fn round15_455_period_creating_reservation_lost_commit_distinguishes_committed_aborted_unknown() {
    let (_content, _content_pool, _content_admin, _kr, _kr_pool, _clock, pg_kr) =
        start_clusters(1_760_000_000_000);
    let schema = test_schema("r15-455-reserve");

    // 1. Committed reservation whose ACK was lost: `intent_recorded == true && !commit_unknown`.
    pg_kr.inject_next_reservation_commit_fault(CommitFault::LostAckAfterCommit);
    let err_committed = pg_kr
        .ensure_epoch_key_in_allocation_detailed(
            "main",
            schema.as_str(),
            1,
            PeriodAllocation::Exact(501),
        )
        .expect_err("LostAckAfterCommit on reservation must return Err");
    assert!(
        err_committed.intent_recorded && !err_committed.commit_unknown,
        "committed reservation must report intent_recorded=true, commit_unknown=false: {err_committed:?}"
    );

    // 2. Definitively aborted reservation: `!intent_recorded && !commit_unknown`.
    pg_kr.inject_next_reservation_commit_fault(CommitFault::LostAckAfterAbort);
    let err_aborted = pg_kr
        .ensure_epoch_key_in_allocation_detailed(
            "main",
            schema.as_str(),
            2,
            PeriodAllocation::Exact(502),
        )
        .expect_err("LostAckAfterAbort on reservation must return Err");
    assert!(
        !err_aborted.intent_recorded && !err_aborted.commit_unknown,
        "aborted reservation must report intent_recorded=false, commit_unknown=false: {err_aborted:?}"
    );

    // 3. Unknown reservation commit outcome: `commit_unknown == true`.
    pg_kr.inject_next_reservation_commit_fault(CommitFault::LostAckUnknown);
    let err_unknown = pg_kr
        .ensure_epoch_key_in_allocation_detailed(
            "main",
            schema.as_str(),
            3,
            PeriodAllocation::Exact(503),
        )
        .expect_err("LostAckUnknown on reservation must return Err");
    assert!(
        err_unknown.commit_unknown,
        "unknown reservation outcome must report commit_unknown=true: {err_unknown:?}"
    );
}

#[test]
fn round15_456_rekey_pre_write_busy_on_head_leaves_uncertain_destroyed_epochs_empty() {
    let (content, content_pool, content_admin, _kr, _kr_pool, clock, pg_kr) =
        start_clusters(1_760_000_000_000);
    let keyring = Arc::new(Keyring::new(pg_kr.clone() as Arc<dyn KeyringBackend>));
    let schema = test_schema("r15-456-head-busy");
    migrate_space(
        &content_admin,
        &schema,
        content.runtime().user(),
        "st-r15-456",
    )
    .expect("migrate");
    let admin = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "r15-456-head-busy",
        schema.clone(),
        24,
    )
    .with_clock(clock.clone());
    admin.initialize_epoch().expect("init ep 1");
    let _ = admin
        .rekey_on_demand(true, 30, None)
        .expect("rotate to ep 2");
    clock.advance_ms(31 * 86_400_000);

    // Hold `<schema>.head FOR UPDATE` on a separate writer connection while `rekey_on_demand`
    // attempts to destroy retired epoch 1, forcing a pre-write `StoreError::Busy` lock timeout.
    let gate = Arc::new((Mutex::new((false, false)), Condvar::new()));
    let gate_bg = Arc::clone(&gate);
    let pool_bg = content_pool.clone();
    let schema_bg = schema.as_str().to_owned();
    let holder = std::thread::spawn(move || {
        let inner = pool_bg.inner().clone();
        let _ = pool_bg.runtime().block_on(async move {
            let mut c = inner.get().await.expect("holder conn");
            let tx = begin_write_tx(&mut c, TxMode::Rotation).await.expect("tx");
            tx.query_one(
                &format!("SELECT current_epoch FROM {schema_bg}.head WHERE id = 1 FOR UPDATE"),
                &[],
            )
            .await
            .expect("lock head");
            {
                let (m, cv) = &*gate_bg;
                let mut st = m.lock().unwrap();
                st.0 = true;
                cv.notify_all();
                while !st.1 {
                    st = cv.wait(st).unwrap();
                }
            }
            let _ = tx.rollback().await;
            Ok(())
        });
    });
    {
        let (m, cv) = &*gate;
        let mut st = m.lock().unwrap();
        while !st.0 {
            st = cv.wait(st).unwrap();
        }
    }

    let err = admin
        .rekey_on_demand(false, 30, None)
        .expect_err("head FOR UPDATE lock timeout must return Err");
    {
        let (m, cv) = &*gate;
        let mut st = m.lock().unwrap();
        st.1 = true;
        cv.notify_all();
    }
    holder.join().expect("join head holder");

    assert!(
        matches!(err.error, StoreError::Busy),
        "expected StoreError::Busy from head lock timeout, got {:?}",
        err.error
    );
    assert!(
        err.partial.uncertain_destroyed_epochs.is_empty(),
        "pre-write Busy before destruction intent/delete must NOT populate uncertain_destroyed_epochs: {:?}",
        err.partial
    );
}

#[test]
fn round15_457_rekey_begin_epoch_lost_commit_before_batch_zero_reports_unmeasured_remaining_rows() {
    let (content, content_pool, content_admin, _kr, _kr_pool, clock, pg_kr) =
        start_clusters(1_760_000_000_000);
    let keyring = Arc::new(Keyring::new(pg_kr.clone() as Arc<dyn KeyringBackend>));
    let schema = test_schema("r15-457-unmeasured");
    migrate_space(
        &content_admin,
        &schema,
        content.runtime().user(),
        "st-r15-457",
    )
    .expect("migrate");
    let admin = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "r15-457-unmeasured",
        schema.clone(),
        24,
    )
    .with_clock(clock);
    admin.initialize_epoch().expect("init ep 1");

    // Seed a document on epoch 1 so rows genuinely remain below epoch 2 after the switch commits.
    let doc_store = PgDocumentStore::new(PgSpaceContext::new(
        content_pool,
        Arc::clone(&keyring),
        "main",
        "r15-457-unmeasured",
        schema,
        24,
    ));
    let mut doc =
        umbel_store::conformance::samples::document("notes/r15.md", &["space"], "body", "tr-r15");
    doc.space = "r15-457-unmeasured".to_owned();
    doc.envelope.space = "r15-457-unmeasured".to_owned();
    doc_store
        .put_document(doc, Expect::Any)
        .expect("put doc on ep 1");

    // Lose the switch COMMIT ACK (reconciled as Committed -> returns Err with started_epoch=Some(2)
    // before batch 0 runs).
    admin.inject_next_commit_fault(CommitFault::LostAckAfterCommit);
    let err = admin
        .rekey_on_demand(true, 30, None)
        .expect_err("LostAckAfterCommit on epoch switch must return Err");
    assert_eq!(err.partial.started_epoch, Some(2));
    assert_eq!(err.partial.batches_run, 0);
    assert_eq!(
        err.partial.remaining_rows, None,
        "unmeasured remaining_rows before batch 0 must be None, not Some(0): {:?}",
        err.partial
    );
}
