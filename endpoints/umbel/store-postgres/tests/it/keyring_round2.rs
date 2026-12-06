//! Round 2 review regression tests for PR 1 (`umbel-store-postgres` keyring/rotation ops):
//! - AEAD verification of `epoch_keys` against `period_id` before destruction
//! - Live advisory-lock identity challenge rejecting same-`system_identifier` clones/databases
//! - One-way period destruction refusal when HSM handle is no longer `Active`
//! - Crash recovery of durable `'root_alloc'` and `'creating'` pre-creation intents
//! - Root rotation failing closed when a prior pending destruction cannot be resumed
//! - Fault-injection coverage of `pg_xact_status` (`Committed`, `Aborted`, `Unknown`) across
//!   period allocation, root rotation, host rotation, head switch, and rewrap batch
//! - Interrupted forced rekey retiring unused `E+1` without stalling subsequent scheduled rotation
//! - Cleanup-first ordering in `rekey_on_demand` at `FilesKeyring` `MAX_STATE_JSON_BYTES`

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::sync::Arc;
use std::time::Duration;

use umbel_store::StoreError;
use umbel_store::admin::KeyAdmin;
use umbel_store_postgres::{
    AAD_VERSION_V2, CommitFault, DataKey, FilesKeyring, IndexAtomicMirror, KeyHandle, KeyService,
    KeyState, Keyring, KeyringBackend, LookupDomain, PgAdminConnection, PgClock, PgConnectConfig,
    PgEndpoint, PgKeyAdmin, PgRoleCredentials, PostgresKeyring, TestClock, TestKeyService, TxMode,
    begin_write_tx, derive_space_lookup_key, host_key_name, lookup_value, migrate_keyring,
    migrate_meta, migrate_space, seal_mirror, wrap_data_key,
};
use umbel_testkit_pg::PgCluster;

use crate::support::{open_runtime_and_admin, test_schema};

#[test]
fn round2_epoch_auth_live_challenge_alloc_intents_root_resume_and_lost_commit() {
    let kr_cluster = PgCluster::start().expect("keyring cluster");
    let (kr_pool, kr_admin) = open_runtime_and_admin(&kr_cluster);
    migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("migrate keyring");

    let clock = Arc::new(TestClock::new(1_760_000_000_000));
    let ks = Arc::new(TestKeyService::with_clock_and_delay(clock.clone(), 0));
    let pg_kr =
        Arc::new(PostgresKeyring::new(kr_pool.clone(), ks.clone()).with_clock(clock.clone()));
    let _ = pg_kr
        .get_or_create_long_lived(&host_key_name("http.token"))
        .expect("bootstrap + create host key");

    let schema = test_schema("round2-kr-space");

    // -------------------------------------------------------------------------
    // 1. Blocker #333: destroy_epoch_key must authenticate `wrapped_key` against
    //    `period_id` before deleting, refusing a runtime-role `period_id` swap.
    // -------------------------------------------------------------------------
    let _ = pg_kr
        .ensure_epoch_key("main", schema.as_str(), 1, 10)
        .expect("alloc ep 1 in period 10");
    let _ = pg_kr
        .ensure_epoch_key("main", schema.as_str(), 2, 11)
        .expect("alloc ep 2 in period 11");

    let p10_handle: String = kr_pool
        .runtime()
        .block_on({
            let inner = kr_pool.inner().clone();
            let s = schema.as_str().to_owned();
            async move {
                let mut c = inner.get().await.expect("pool conn");
                let tx = begin_write_tx(&mut c, TxMode::Rotation).await?;
                let h: String = tx
                    .query_one(
                        "SELECT key_handle FROM umbel_keyring.period_keys \
                         WHERE backend_id = 'main' AND period_id = 10",
                        &[],
                    )
                    .await
                    .expect("select p10")
                    .get(0);
                // Runtime role rewrites epoch 1's period_id to 11 without rewrapping.
                tx.execute(
                    "UPDATE umbel_keyring.epoch_keys SET period_id = 11 \
                     WHERE backend_id = 'main' AND schema_name = $1 AND epoch = 1",
                    &[&s],
                )
                .await
                .expect("tamper period_id");
                tx.commit().await.expect("commit tamper");
                Ok(h)
            }
        })
        .expect("tamper setup");

    let tamper_err = pg_kr
        .destroy_epoch_key("main", schema.as_str(), 1)
        .expect_err("destroy_epoch_key must reject tampered period_id via AEAD");
    assert!(
        matches!(tamper_err, StoreError::Corrupt(_)),
        "expected Corrupt on tampered period_id, got {tamper_err:?}"
    );
    let p10_kh = KeyHandle::parse(&p10_handle).expect("p10 handle");
    assert_eq!(
        ks.state(&p10_kh).expect("p10 state"),
        KeyState::Active,
        "period 10 must remain untouched after tampered destroy refusal"
    );

    // Restore period_id = 10 and verify destruction succeeds and destroys period 10.
    kr_pool
        .runtime()
        .block_on({
            let inner = kr_pool.inner().clone();
            let s = schema.as_str().to_owned();
            async move {
                let mut c = inner.get().await.expect("pool conn");
                let tx = begin_write_tx(&mut c, TxMode::Rotation).await?;
                tx.execute(
                    "UPDATE umbel_keyring.epoch_keys SET period_id = 10 \
                     WHERE backend_id = 'main' AND schema_name = $1 AND epoch = 1",
                    &[&s],
                )
                .await
                .expect("restore period_id");
                tx.commit().await.expect("commit restore");
                Ok(())
            }
        })
        .expect("restore period_id");
    pg_kr
        .destroy_epoch_key("main", schema.as_str(), 1)
        .expect("destroy authentic ep 1");
    assert_eq!(
        ks.state(&p10_kh).expect("p10 destroyed"),
        KeyState::Destroyed
    );

    // -------------------------------------------------------------------------
    // 2. Blocker #335: live advisory-lock challenge rejects an admin connection
    //    to a DIFFERENT database on the SAME cluster (same system_identifier!).
    // -------------------------------------------------------------------------
    kr_cluster
        .run_sql_socket(
            kr_cluster.superuser(),
            kr_cluster.database(),
            "CREATE DATABASE umbel_clone_db;",
        )
        .expect("create sibling db");
    let clone_admin_cfg = PgConnectConfig::admin(
        PgEndpoint::Tcp {
            host: kr_cluster.host().to_owned(),
            port: kr_cluster.port(),
        },
        "umbel_clone_db",
        PgRoleCredentials::with_password(kr_cluster.admin().user(), kr_cluster.admin().password()),
    )
    .with_ca_file(kr_cluster.tls().ca_file());
    let clone_admin =
        PgAdminConnection::connect_with(clone_admin_cfg, Arc::clone(kr_pool.runtime()))
            .expect("clone admin conn");
    let mismatch_err = pg_kr
        .rotate_root_key(&clone_admin)
        .expect_err("rotate_root_key must reject admin on different database");
    assert!(
        matches!(mismatch_err, StoreError::Invalid(_)),
        "expected Invalid on mismatched live database, got {mismatch_err:?}"
    );
    drop(clone_admin);

    // -------------------------------------------------------------------------
    // 3. Blocker #336: one-way period destruction — flipping DB state back to
    //    'active' on a destroyed HSM handle must fail closed on Exact allocation.
    // -------------------------------------------------------------------------
    kr_pool
        .runtime()
        .block_on({
            let inner = kr_pool.inner().clone();
            async move {
                let mut c = inner.get().await.expect("conn");
                let tx = begin_write_tx(&mut c, TxMode::Rotation).await?;
                tx.execute(
                    "UPDATE umbel_keyring.period_keys SET state = 'active' \
                     WHERE backend_id = 'main' AND period_id = 10",
                    &[],
                )
                .await
                .expect("flip p10 active");
                tx.commit().await.expect("commit flip");
                Ok(())
            }
        })
        .expect("flip p10");
    let revive_err = pg_kr
        .ensure_epoch_key("main", schema.as_str(), 99, 10)
        .expect_err("cannot bind new epoch to period whose HSM handle is Destroyed");
    assert!(
        matches!(revive_err, StoreError::Corrupt(_)),
        "expected Corrupt on destroyed HSM period handle, got {revive_err:?}"
    );
    kr_pool
        .runtime()
        .block_on({
            let inner = kr_pool.inner().clone();
            async move {
                let mut c = inner.get().await.expect("conn");
                let tx = begin_write_tx(&mut c, TxMode::Rotation).await?;
                tx.execute(
                    "UPDATE umbel_keyring.period_keys SET state = 'destroyed' \
                     WHERE backend_id = 'main' AND period_id = 10",
                    &[],
                )
                .await
                .expect("restore p10 destroyed");
                tx.commit().await.expect("commit restore p10");
                Ok(())
            }
        })
        .expect("restore p10");

    // -------------------------------------------------------------------------
    // 4. Blocker #337: crash recovery destroys durable `'root_alloc'` and
    //    `'creating'` pre-creation intents left behind by a crashed allocator.
    // -------------------------------------------------------------------------
    let orphan_root = ks
        .create("umbel-root-crashed01")
        .expect("create orphan root");
    let orphan_period = ks
        .create("umbel-p-main-crashed01")
        .expect("create orphan period");
    kr_cluster
        .run_sql_socket(
            kr_cluster.superuser(),
            kr_cluster.database(),
            &format!(
                "INSERT INTO umbel_keyring.pending_key_destructions \
                 (key_handle, kind, created_at) VALUES ('{}', 'root_alloc', 100); \
                 INSERT INTO umbel_keyring.period_keys \
                 (backend_id, period_id, key_handle, state, created_at) \
                 VALUES ('main', 777, '{}', 'creating', 100);",
                orphan_root.as_str(),
                orphan_period.as_str()
            ),
        )
        .expect("seed crash intents");

    let resumed = pg_kr
        .resume_pending_destructions()
        .expect("resume crash intents");
    assert!(
        resumed >= 2,
        "expected both crashed intents resumed, got {resumed}"
    );
    assert_eq!(
        ks.state(&orphan_root).expect("orphan root state"),
        KeyState::Destroyed
    );
    assert_eq!(
        ks.state(&orphan_period).expect("orphan period state"),
        KeyState::Destroyed
    );

    // -------------------------------------------------------------------------
    // 5. Blocker #338: rotate_root_key fails closed when resuming a prior
    //    pending destruction fails (never leaving an earlier root alive silently).
    // -------------------------------------------------------------------------
    let root_before = pg_kr.root_key_info().expect("root info before").handle;
    kr_cluster
        .run_sql_socket(
            kr_cluster.superuser(),
            kr_cluster.database(),
            "INSERT INTO umbel_keyring.pending_key_destructions \
             (key_handle, kind, created_at) VALUES ('umbel-root-stuck01', 'root', 100);",
        )
        .expect("seed stuck pending root");
    ks.set_unavailable(true);
    let stuck_err = pg_kr
        .rotate_root_key(&kr_admin)
        .expect_err("rotate_root_key must propagate resume_pending_destructions failure");
    assert!(
        !matches!(stuck_err, StoreError::Invalid(_)),
        "expected unavailable/resume error, got {stuck_err:?}"
    );
    ks.set_unavailable(false);
    assert_eq!(
        pg_kr.root_key_info().expect("root unchanged").handle,
        root_before,
        "active root must not change when resume_pending_destructions failed"
    );
    pg_kr
        .resume_pending_destructions()
        .expect("clear synthetic pending root");

    // -------------------------------------------------------------------------
    // 6. Blocker #339: lost-COMMIT `pg_xact_status` fault injection across
    //    period allocation, root rotation, and host rotation.
    // -------------------------------------------------------------------------
    // 6a. Period allocation: Committed -> Ok, handle stays Active.
    pg_kr.inject_next_commit_fault(CommitFault::LostAckAfterCommit);
    let alloc_ok = pg_kr
        .ensure_epoch_key("main", schema.as_str(), 20, 200)
        .expect("LostAckAfterCommit on period alloc must reconcile as Ok");
    let loaded_20 = pg_kr
        .load_epoch_key("main", schema.as_str(), 20)
        .expect("epoch 20 must be readable after LostAckAfterCommit");
    assert_eq!(alloc_ok.as_bytes(), loaded_20.as_bytes());

    // 6b. Period allocation: Aborted -> Err, newly created period handle destroyed and
    //     never-activated `'creating'` reservation removed so exact-period retry succeeds.
    pg_kr.inject_next_commit_fault(CommitFault::LostAckAfterAbort);
    let alloc_abort = pg_kr
        .ensure_epoch_key("main", schema.as_str(), 21, 201)
        .expect_err("LostAckAfterAbort on period alloc must return Err");
    assert!(matches!(alloc_abort, StoreError::Unavailable { .. }));
    let p201_row: Option<(String, String)> = kr_pool
        .runtime()
        .block_on({
            let inner = kr_pool.inner().clone();
            async move {
                let mut c = inner.get().await.expect("conn");
                let tx = begin_write_tx(&mut c, TxMode::Rotation).await?;
                let r = tx
                    .query_opt(
                        "SELECT key_handle, state FROM umbel_keyring.period_keys \
                         WHERE backend_id = 'main' AND period_id = 201",
                        &[],
                    )
                    .await
                    .expect("select p201");
                tx.commit().await.expect("commit");
                Ok(r.map(|row| (row.get(0), row.get(1))))
            }
        })
        .expect("p201 query");
    assert!(
        p201_row.is_none(),
        "aborted never-activated creating row for period 201 must be removed: {p201_row:?}"
    );
    let _ = pg_kr
        .ensure_epoch_key("main", schema.as_str(), 21, 201)
        .expect("retrying exact period 201 after aborted alloc must succeed");

    // 6c. Period allocation: Unknown -> commit_unknown=true, handle preserved Active!
    pg_kr.inject_next_commit_fault(CommitFault::LostAckUnknown);
    let alloc_unk = pg_kr
        .ensure_epoch_key_in_allocation_detailed(
            "main",
            schema.as_str(),
            22,
            umbel_store_postgres::keyring::PeriodAllocation::Exact(202),
        )
        .expect_err("LostAckUnknown must return Err");
    assert!(alloc_unk.commit_unknown, "must flag commit_unknown");
    let p202_handle: String = kr_pool
        .runtime()
        .block_on({
            let inner = kr_pool.inner().clone();
            async move {
                let mut c = inner.get().await.expect("conn");
                let tx = begin_write_tx(&mut c, TxMode::Rotation).await?;
                let r = tx
                    .query_one(
                        "SELECT key_handle FROM umbel_keyring.period_keys \
                         WHERE backend_id = 'main' AND period_id = 202",
                        &[],
                    )
                    .await
                    .expect("select p202");
                tx.commit().await.expect("commit");
                Ok(r.get(0))
            }
        })
        .expect("p202 row");
    assert_eq!(
        ks.state(&KeyHandle::parse(&p202_handle).expect("p202 kh"))
            .expect("p202 preserved"),
        KeyState::Active,
        "Unknown COMMIT outcome must preserve newly created period handle"
    );
    let _ = pg_kr.resume_pending_destructions().expect("cleanup p202");

    // 6d. Root rotation: Committed / Aborted / Unknown.
    let r_start = pg_kr
        .root_key_info()
        .expect("r_start")
        .handle
        .expect("r_start handle");
    pg_kr.inject_next_commit_fault(CommitFault::LostAckAfterCommit);
    let r_commit_err = pg_kr
        .rotate_root_key_with_partial(&kr_admin)
        .expect_err("LostAckAfterCommit returns partial error with committed report");
    let r_report = r_commit_err
        .committed
        .expect("Committed must populate committed report");
    assert!(!r_commit_err.commit_unknown);
    assert_eq!(r_report.previous_handle, r_start);
    assert_eq!(
        ks.state(&r_report.new_handle).expect("new root active"),
        KeyState::Active
    );
    assert_eq!(
        pg_kr.root_key_info().expect("active root").handle,
        Some(r_report.new_handle.clone())
    );
    pg_kr
        .resume_pending_destructions()
        .expect("destroy old root after committed lost-ack");
    assert_eq!(ks.state(&r_start).expect("old root"), KeyState::Destroyed);

    let r_live = r_report.new_handle;
    pg_kr.inject_next_commit_fault(CommitFault::LostAckAfterAbort);
    let r_abort_err = pg_kr
        .rotate_root_key_with_partial(&kr_admin)
        .expect_err("LostAckAfterAbort returns error");
    assert!(r_abort_err.committed.is_none());
    assert!(!r_abort_err.commit_unknown);
    assert_eq!(
        pg_kr.root_key_info().expect("still r_live").handle,
        Some(r_live.clone())
    );

    pg_kr.inject_next_commit_fault(CommitFault::LostAckUnknown);
    let r_unk_err = pg_kr
        .rotate_root_key_with_partial(&kr_admin)
        .expect_err("LostAckUnknown returns commit_unknown");
    assert!(r_unk_err.committed.is_none());
    assert!(r_unk_err.commit_unknown);
    let unk_h = r_unk_err
        .attempted_new_handle
        .expect("must report preserved attempted_new_handle");
    assert_eq!(
        ks.state(&unk_h).expect("unk root preserved"),
        KeyState::Active
    );
    assert_eq!(
        ks.state(&r_live).expect("live root preserved"),
        KeyState::Active
    );
    pg_kr
        .resume_pending_destructions()
        .expect("cleanup unk root_alloc");
    assert_eq!(
        ks.state(&unk_h).expect("unk root cleaned"),
        KeyState::Destroyed
    );

    // 6e. Host rotation: Committed / Aborted / Unknown.
    pg_kr.inject_next_commit_fault(CommitFault::LostAckAfterCommit);
    let h_commit = pg_kr
        .rotate_host_keys_with_partial(&kr_admin)
        .expect_err("host LostAckAfterCommit");
    assert!(h_commit.committed);
    assert!(!h_commit.commit_unknown);
    assert!(!h_commit.affected_keys.is_empty());

    pg_kr.inject_next_commit_fault(CommitFault::LostAckAfterAbort);
    let h_abort = pg_kr
        .rotate_host_keys_with_partial(&kr_admin)
        .expect_err("host LostAckAfterAbort");
    assert!(!h_abort.committed);
    assert!(!h_abort.commit_unknown);
    assert!(h_abort.affected_keys.is_empty());

    pg_kr.inject_next_commit_fault(CommitFault::LostAckUnknown);
    let h_unk = pg_kr
        .rotate_host_keys_with_partial(&kr_admin)
        .expect_err("host LostAckUnknown");
    assert!(!h_unk.committed);
    assert!(h_unk.commit_unknown);
    assert!(!h_unk.affected_keys.is_empty());
}

#[test]
fn round2_scheduled_skip_after_interrupted_forced_rekey_rekey_cleanup_first_and_lost_commit() {
    let content = PgCluster::start().expect("content cluster");
    let (content_pool, content_admin) = open_runtime_and_admin(&content);
    migrate_meta(&content_admin, content.runtime().user()).expect("migrate meta");

    let kr_cluster = PgCluster::start().expect("keyring cluster");
    let (kr_pool, kr_admin) = open_runtime_and_admin(&kr_cluster);
    migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("migrate keyring");

    let clock = Arc::new(TestClock::new(1_760_000_000_000));
    let ks = Arc::new(TestKeyService::with_clock_and_delay(clock.clone(), 0));
    let pg_kr = Arc::new(PostgresKeyring::new(kr_pool, ks.clone()).with_clock(clock.clone()));
    let _ = pg_kr
        .get_or_create_long_lived(umbel_store_postgres::NAMING_KEY)
        .expect("bootstrap keyring state");
    let keyring = Arc::new(Keyring::new(pg_kr.clone() as Arc<dyn KeyringBackend>));

    let schema = test_schema("round2-rot-space");
    migrate_space(
        &content_admin,
        &schema,
        content.runtime().user(),
        "st-round2-rot",
    )
    .expect("migrate space");

    let key_admin = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "round2-rot-space",
        schema.clone(),
        24,
    )
    .with_clock(clock.clone());
    key_admin.initialize_epoch().expect("init ep 1");

    // Seed one sealed `index_atomic` row on epoch 1 so rewrap batches have real work.
    let ek1 = keyring.epoch_key("main", schema.as_str(), 1).expect("ek1");
    let lk1 = derive_space_lookup_key(&ek1, "round2-rot-space", 1);
    let dk = DataKey::generate().expect("dk");
    let nl = lookup_value(&lk1, LookupDomain::IndexFile, b"meta.json");
    let wk = wrap_data_key(&ek1, "round2-rot-space", 1, "index_atomic", &nl, &dk).expect("wk");
    let mirror = IndexAtomicMirror {
        name: "meta.json".to_owned(),
        generation: 1,
    };
    let (sealed_m, _) = seal_mirror(
        &dk,
        "round2-rot-space",
        "index_atomic",
        AAD_VERSION_V2,
        &mirror,
    )
    .expect("seal mirror");
    content_pool
        .runtime()
        .block_on({
            let inner = content_pool.inner().clone();
            let s = schema.as_str().to_owned();
            async move {
                let mut c = inner.get().await.expect("conn");
                let tx = begin_write_tx(&mut c, TxMode::Derivation).await?;
                let dummy = b"blob".as_slice();
                let sql = format!(
                    "INSERT INTO {s}.index_atomic \
                     (name_lookup, epoch, generation, wrapped_key, sealed_name, sealed_bytes, sealed_mirror) \
                     VALUES ($1, 1, 1, $2, $3, $3, $4)"
                );
                tx.execute(&sql, &[&nl, &wk, &dummy, &sealed_m])
                    .await
                    .expect("insert index_atomic");
                tx.commit().await.expect("commit");
                Ok(())
            }
        })
        .expect("seed index_atomic row");

    // -------------------------------------------------------------------------
    // 1. Blocker #330/#334: Interrupted `store-rekey --now` retires unused E+1
    //    (epoch 2, switched_at = NULL) and aborts before switching head to E+2.
    //    Subsequent scheduled maintenance must skip never-switched retired epoch 2
    //    instead of stalling with Corrupt!
    // -------------------------------------------------------------------------
    let _ = pg_kr
        .ensure_epoch_key("main", schema.as_str(), 2, 10)
        .expect("seed interrupted scheduled ep 2");
    key_admin.inject_next_commit_fault(CommitFault::LostAckAfterAbort);
    let interrupted = key_admin
        .rekey_on_demand(true, 30, None)
        .expect_err("forced rekey switch aborted");
    assert_eq!(
        key_admin.status().expect("status").current,
        1,
        "head must still be at epoch 1 after aborted switch ({interrupted:?})"
    );
    let ep2_meta = pg_kr
        .list_epochs("main", schema.as_str())
        .expect("list")
        .into_iter()
        .find(|e| e.epoch == 2)
        .expect("ep 2 exists");
    assert_eq!(
        ep2_meta.state,
        umbel_store_postgres::EpochState::Retired,
        "unused ep 2 must be Retired"
    );
    assert!(
        ep2_meta.switched_at.is_none(),
        "unused ep 2 must have switched_at = None"
    );

    // Advance past rotate_hours so scheduled maintenance is due.
    clock.advance_hours(25);
    let maint = key_admin
        .try_run_maintenance_cycle(30, 16, Duration::ZERO, None)
        .expect("scheduled maintenance must skip never-switched retired ep 2 and succeed");
    assert_eq!(
        maint.started_epoch,
        Some(3),
        "scheduled maintenance must advance cleanly to epoch 3"
    );
    assert_eq!(key_admin.status().expect("status ep 3").current, 3);

    // -------------------------------------------------------------------------
    // 2. Blocker #339: Head switch & rewrap batch lost-COMMIT reconciliation.
    // -------------------------------------------------------------------------
    // 2a. Head switch Unknown -> commit_unknown = true, head stays at 3.
    key_admin.inject_next_commit_fault(CommitFault::LostAckUnknown);
    let sw_unk = key_admin
        .rekey_on_demand(true, 30, None)
        .expect_err("switch LostAckUnknown");
    assert!(sw_unk.partial.commit_unknown);
    assert_eq!(key_admin.status().expect("still 3").current, 3);

    // 2b. Head switch Committed -> skips unused epoch 4 from step 2a, starts epoch 5, head is 5.
    key_admin.inject_next_commit_fault(CommitFault::LostAckAfterCommit);
    let sw_com = key_admin
        .rekey_on_demand(true, 30, None)
        .expect_err("switch LostAckAfterCommit");
    assert!(!sw_com.partial.commit_unknown);
    assert_eq!(sw_com.partial.started_epoch, Some(5));
    assert_eq!(key_admin.status().expect("now 5").current, 5);

    // 2c. Rewrap batch: Unknown / Aborted / Committed.
    key_admin.inject_next_commit_fault(CommitFault::LostAckUnknown);
    let rw_unk = key_admin
        .rekey_on_demand(false, 30, None)
        .expect_err("rewrap LostAckUnknown");
    assert!(rw_unk.partial.commit_unknown);

    key_admin.inject_next_commit_fault(CommitFault::LostAckAfterAbort);
    let rw_ab = key_admin
        .rekey_on_demand(false, 30, None)
        .expect_err("rewrap LostAckAfterAbort");
    assert!(!rw_ab.partial.commit_unknown);
    assert_eq!(rw_ab.partial.batches_run, 0);

    key_admin.inject_next_commit_fault(CommitFault::LostAckAfterCommit);
    let rw_com = key_admin
        .rekey_on_demand(false, 30, None)
        .expect_err("rewrap LostAckAfterCommit");
    assert!(!rw_com.partial.commit_unknown);
    assert_eq!(rw_com.partial.batches_run, 1);
    assert!(rw_com.partial.completed);

    // -------------------------------------------------------------------------
    // 3. Improvement #340: Cleanup-first ordering in `rekey_on_demand` frees
    //    `FilesKeyring` `state.json` space before allocating a new epoch.
    // -------------------------------------------------------------------------
    let tmp = tempfile::tempdir().expect("files tempdir");
    let fk_clock = Arc::new(TestClock::new(1_760_000_000_000));
    let files_kr = Arc::new(
        FilesKeyring::open_with_clock(tmp.path(), fk_clock.clone()).expect("open files keyring"),
    );
    let files_ring = Arc::new(Keyring::new(files_kr as Arc<dyn KeyringBackend>));
    let schema_f = test_schema("round2-files-rekey");
    migrate_space(
        &content_admin,
        &schema_f,
        content.runtime().user(),
        "st-round2-files",
    )
    .expect("migrate files space");
    let f_admin = PgKeyAdmin::new(
        content_pool,
        Arc::clone(&files_ring),
        "main",
        "round2-files-rekey",
        schema_f.clone(),
        24,
    )
    .with_clock(fk_clock.clone());
    f_admin.initialize_epoch().expect("init f ep 1");
    let _ = f_admin
        .rekey_on_demand(true, 30, None)
        .expect("rotate to ep 2");

    let state_path = tmp.path().join("state.json");
    let mut st: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&state_path).expect("read state")).expect("parse");
    let old_ts = 1_750_000_000_000i64;
    content
        .run_sql_socket(
            content.superuser(),
            content.database(),
            &format!(
                "UPDATE umbel_meta.epochs SET retired_at = {old_ts} \
                 WHERE schema_name = '{}' AND epoch = 1;",
                schema_f.as_str()
            ),
        )
        .expect("align umbel_meta.epochs.retired_at");
    st["epochs"][format!("main/{}/1", schema_f.as_str())]["retiredAt"] = serde_json::json!(old_ts);
    st["epochs"][format!("main/{}/2", schema_f.as_str())]["createdAt"] = serde_json::json!(old_ts);
    st["epochs"][format!("main/{}/2", schema_f.as_str())]["switchedAt"] = serde_json::json!(old_ts);
    let pad_schema = "us_pad_schema_for_rekey_cleanup_first_test";
    let mut pad_idx = 10_000u64;
    let max_bytes = 16 * 1024 * 1024usize;
    let target_max = max_bytes - 80;
    loop {
        let cur_len = serde_json::to_vec_pretty(&st).expect("ser").len();
        if cur_len + 360 >= target_max {
            break;
        }
        let batch = ((target_max - cur_len) / 400).clamp(1, 500) as u64;
        let epochs_obj = st["epochs"].as_object_mut().expect("epochs");
        for _ in 0..batch {
            epochs_obj.insert(
                format!("pad/{pad_schema}/{pad_idx}"),
                serde_json::json!({
                    "backendId": "pad",
                    "schemaName": pad_schema,
                    "epoch": pad_idx,
                    "periodId": 1,
                    "state": "retired",
                    "createdAt": old_ts,
                    "switchedAt": old_ts,
                    "retiredAt": old_ts
                }),
            );
            pad_idx += 1;
        }
    }
    let cur_len = serde_json::to_vec_pretty(&st).expect("ser tune").len();
    if cur_len + 260 < target_max {
        let extra = (target_max - cur_len).saturating_sub(260) / 2;
        let tune_schema = format!("us_tune_{}", "x".repeat(extra));
        st["epochs"].as_object_mut().expect("epochs").insert(
            format!("pad/{tune_schema}/{pad_idx}"),
            serde_json::json!({
                "backendId": "pad",
                "schemaName": tune_schema,
                "epoch": pad_idx,
                "periodId": 1,
                "state": "retired",
                "createdAt": old_ts,
                "switchedAt": old_ts,
                "retiredAt": old_ts
            }),
        );
    }
    let bytes = serde_json::to_vec_pretty(&st).expect("ser final");
    assert!(bytes.len() <= max_bytes - 40 && bytes.len() >= max_bytes - 220);
    std::fs::write(&state_path, &bytes).expect("write state");
    #[cfg(unix)]
    std::fs::set_permissions(&state_path, std::fs::Permissions::from_mode(0o600)).expect("chmod");

    fk_clock.advance_days(2);
    let rekey_out = f_admin
        .rekey_on_demand(false, 30, Some(old_ts + 1))
        .expect("rekey_on_demand must destroy expired ep 1 before due allocation");
    assert!(
        rekey_out.destroyed_epochs.contains(&1),
        "expired ep 1 must be destroyed first: {rekey_out:?}"
    );
    assert_eq!(rekey_out.started_epoch, Some(3));
}

/// KeyService wrapper that creates the key in the underlying service and then returns
/// `Unavailable` (simulating PKCS#11 session loss after `C_GenerateKey` during attribute checks).
struct CreateThenFailKeyService {
    inner: Arc<TestKeyService>,
    fail_next_create: std::sync::atomic::AtomicBool,
    last_created: std::sync::Mutex<Option<KeyHandle>>,
}

impl KeyService for CreateThenFailKeyService {
    fn descriptor(&self) -> umbel_store_postgres::KeyServiceDescriptor {
        self.inner.descriptor()
    }
    fn create(&self, label: &str) -> Result<KeyHandle, umbel_store_postgres::KeyServiceError> {
        let h = self.inner.create(label)?;
        *self.last_created.lock().unwrap() = Some(h.clone());
        if self
            .fail_next_create
            .swap(false, std::sync::atomic::Ordering::AcqRel)
        {
            return Err(umbel_store_postgres::KeyServiceError::Unavailable(
                "simulated PKCS#11 session loss after token object creation".to_owned(),
            ));
        }
        Ok(h)
    }
    fn wrap(
        &self,
        key: &KeyHandle,
        secret: &[u8; 32],
        aad: &[u8],
    ) -> Result<Vec<u8>, umbel_store_postgres::KeyServiceError> {
        self.inner.wrap(key, secret, aad)
    }
    fn unwrap(
        &self,
        key: &KeyHandle,
        wrapped: &[u8],
        aad: &[u8],
    ) -> Result<zeroize::Zeroizing<[u8; 32]>, umbel_store_postgres::KeyServiceError> {
        self.inner.unwrap(key, wrapped, aad)
    }
    fn destroy(
        &self,
        key: &KeyHandle,
    ) -> Result<umbel_store_postgres::Destroyed, umbel_store_postgres::KeyServiceError> {
        self.inner.destroy(key)
    }
    fn state(&self, key: &KeyHandle) -> Result<KeyState, umbel_store_postgres::KeyServiceError> {
        self.inner.state(key)
    }
}

#[test]
fn round3_regressions_destroyed_period_tamper_ambiguous_create_retired_at_crosscheck_and_in_flight_locks()
 {
    let content = PgCluster::start().expect("content cluster");
    let (content_pool, content_admin) = open_runtime_and_admin(&content);
    migrate_meta(&content_admin, content.runtime().user()).expect("migrate meta");

    let kr_cluster = PgCluster::start().expect("keyring cluster");
    let (kr_pool, kr_admin) = open_runtime_and_admin(&kr_cluster);
    migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("migrate keyring");

    let clock = Arc::new(TestClock::new(1_760_000_000_000));
    let inner_ks = Arc::new(TestKeyService::with_clock_and_delay(clock.clone(), 0));
    let faulty_ks = Arc::new(CreateThenFailKeyService {
        inner: inner_ks.clone(),
        fail_next_create: std::sync::atomic::AtomicBool::new(false),
        last_created: std::sync::Mutex::new(None),
    });
    let pg_kr = Arc::new(
        PostgresKeyring::new(kr_pool.clone(), faulty_ks.clone()).with_clock(clock.clone()),
    );
    let _ = pg_kr
        .get_or_create_long_lived(umbel_store_postgres::NAMING_KEY)
        .expect("bootstrap");

    let schema = test_schema("round3-regressions");
    migrate_space(
        &content_admin,
        &schema,
        content.runtime().user(),
        "st-round3",
    )
    .expect("migrate space");

    // -------------------------------------------------------------------------
    // 1. Astra Blocker 1: Runtime role repoints a live epoch_keys row to an
    //    already-DESTROYED period -> destroy_epoch_key must fail closed with Corrupt.
    // -------------------------------------------------------------------------
    let _ = pg_kr
        .ensure_epoch_key("main", schema.as_str(), 50, 500)
        .expect("alloc ep 50 in period 500");
    let _ = pg_kr
        .ensure_epoch_key("main", schema.as_str(), 51, 501)
        .expect("alloc ep 51 in period 501");
    // Legitimately destroy epoch 50 so period 500 is now `destroyed` in DB & HSM.
    pg_kr
        .destroy_epoch_key("main", schema.as_str(), 50)
        .expect("destroy ep 50");
    let p501_handle: String = kr_pool
        .runtime()
        .block_on({
            let inner = kr_pool.inner().clone();
            let s = schema.as_str().to_owned();
            async move {
                let mut c = inner.get().await.expect("conn");
                let tx = begin_write_tx(&mut c, TxMode::Rotation).await?;
                let h: String = tx
                    .query_one(
                        "SELECT key_handle FROM umbel_keyring.period_keys \
                         WHERE backend_id = 'main' AND period_id = 501",
                        &[],
                    )
                    .await
                    .expect("select p501")
                    .get(0);
                // Runtime role points live epoch 51 to already-destroyed period 500.
                tx.execute(
                    "UPDATE umbel_keyring.epoch_keys SET period_id = 500 \
                     WHERE backend_id = 'main' AND schema_name = $1 AND epoch = 51",
                    &[&s],
                )
                .await
                .expect("repoint ep 51 to destroyed p500");
                tx.commit().await.expect("commit");
                Ok(h)
            }
        })
        .expect("setup destroyed period tamper");

    let err = pg_kr
        .destroy_epoch_key("main", schema.as_str(), 51)
        .expect_err("must refuse deleting epoch pointed at already-destroyed period");
    assert!(
        matches!(err, StoreError::Corrupt(_)),
        "expected Corrupt on destroyed-period tamper, got {err:?}"
    );
    assert_eq!(
        inner_ks
            .state(&KeyHandle::parse(&p501_handle).expect("p501 kh"))
            .expect("p501 state"),
        KeyState::Active
    );
    // Restore ep 51 -> period 501 and clean it up cleanly.
    kr_pool
        .runtime()
        .block_on({
            let inner = kr_pool.inner().clone();
            let s = schema.as_str().to_owned();
            async move {
                let mut c = inner.get().await.expect("conn");
                let tx = begin_write_tx(&mut c, TxMode::Rotation).await?;
                tx.execute(
                    "UPDATE umbel_keyring.epoch_keys SET period_id = 501 \
                     WHERE backend_id = 'main' AND schema_name = $1 AND epoch = 51",
                    &[&s],
                )
                .await
                .expect("restore ep 51");
                tx.commit().await.expect("commit");
                Ok(())
            }
        })
        .expect("restore ep 51");
    pg_kr
        .destroy_epoch_key("main", schema.as_str(), 51)
        .expect("cleanup ep 51");

    // -------------------------------------------------------------------------
    // 2. Astra Blocker 2: Ambiguous `ks.create` error after HSM object creation
    //    must retain the intent so `resume_pending_destructions` destroys the object.
    // -------------------------------------------------------------------------
    // 2a. Root rotation ambiguous create.
    faulty_ks
        .fail_next_create
        .store(true, std::sync::atomic::Ordering::Release);
    let _ = pg_kr
        .rotate_root_key(&kr_admin)
        .expect_err("ambiguous root create must error");
    let orphaned_root = faulty_ks
        .last_created
        .lock()
        .unwrap()
        .clone()
        .expect("root handle created before error");
    assert_eq!(
        inner_ks.state(&orphaned_root).expect("orphan root active"),
        KeyState::Active
    );
    pg_kr
        .resume_pending_destructions()
        .expect("resume must destroy root created before session loss");
    assert_eq!(
        inner_ks
            .state(&orphaned_root)
            .expect("orphan root destroyed"),
        KeyState::Destroyed,
        "resume_pending_destructions must destroy root handle left by ambiguous ks.create error"
    );

    // 2b. Period allocation ambiguous create.
    faulty_ks
        .fail_next_create
        .store(true, std::sync::atomic::Ordering::Release);
    let _ = pg_kr
        .ensure_epoch_key("main", schema.as_str(), 60, 600)
        .expect_err("ambiguous period create must error");
    let orphaned_period = faulty_ks
        .last_created
        .lock()
        .unwrap()
        .clone()
        .expect("period handle created before error");
    // Either immediate cleanup or resume must leave the HSM period handle Destroyed.
    let _ = pg_kr
        .resume_pending_destructions()
        .expect("resume ambiguous period");
    assert_eq!(
        inner_ks
            .state(&orphaned_period)
            .expect("orphan period destroyed"),
        KeyState::Destroyed,
        "ambiguous period ks.create failure must not leak an active HSM period handle"
    );

    // -------------------------------------------------------------------------
    // 3. Astra Blocker 3: Backdating ONLY keyring `retired_at` must fail closed
    //    during automatic maintenance without destroying the epoch/period key.
    // -------------------------------------------------------------------------
    let keyring = Arc::new(Keyring::new(pg_kr.clone() as Arc<dyn KeyringBackend>));
    let key_admin = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "round3-regressions",
        schema.clone(),
        24,
    )
    .with_clock(clock.clone());
    key_admin.initialize_epoch().expect("init ep 1");
    let _ = key_admin
        .rekey_on_demand(true, 30, None)
        .expect("rotate to ep 2");
    // Runtime role backdates ONLY `umbel_keyring.epoch_keys.retired_at` for epoch 1 to 60 days ago,
    // while `umbel_meta.epochs.retired_at` is still within the 30-day recovery window.
    let backdated = clock.now_ms() - 60 * 86_400_000;
    kr_pool
        .runtime()
        .block_on({
            let inner = kr_pool.inner().clone();
            let s = schema.as_str().to_owned();
            async move {
                let mut c = inner.get().await.expect("conn");
                let tx = begin_write_tx(&mut c, TxMode::Rotation).await?;
                tx.execute(
                    "UPDATE umbel_keyring.epoch_keys SET retired_at = $1 \
                     WHERE backend_id = 'main' AND schema_name = $2 AND epoch = 1",
                    &[&backdated, &s],
                )
                .await
                .expect("backdate keyring retired_at");
                tx.commit().await.expect("commit");
                Ok(())
            }
        })
        .expect("backdate setup");

    let maint = key_admin
        .try_run_maintenance_cycle(30, 16, Duration::ZERO, None)
        .expect("maintenance retains epoch when meta_ts is still inside recovery window");
    assert!(
        !maint.destroyed_epochs.contains(&1),
        "backdated keyring retired_at must NOT destroy epoch 1 while meta_ts is inside window: {maint:?}"
    );
    assert!(
        pg_kr.load_epoch_key("main", schema.as_str(), 1).is_ok(),
        "epoch 1 key must NOT be destroyed while umbel_meta.epochs.retired_at is inside window"
    );

    // -------------------------------------------------------------------------
    // 4. Opus test improvement: Held session advisory locks keep concurrent
    //    `resume_pending_destructions` away from in-flight `creating` & `root_alloc`.
    // -------------------------------------------------------------------------
    let inflight_root = inner_ks
        .create("umbel-root-inflight01")
        .expect("inflight root");
    let inflight_period = inner_ks
        .create("umbel-p-main-inflight01")
        .expect("inflight period");
    kr_cluster
        .run_sql_socket(
            kr_cluster.superuser(),
            kr_cluster.database(),
            &format!(
                "INSERT INTO umbel_keyring.pending_key_destructions \
                 (key_handle, kind, created_at) VALUES ('{}', 'root_alloc', 100); \
                 INSERT INTO umbel_keyring.period_keys \
                 (backend_id, period_id, key_handle, state, created_at) \
                 VALUES ('main', 888, '{}', 'creating', 100);",
                inflight_root.as_str(),
                inflight_period.as_str()
            ),
        )
        .expect("seed inflight rows");

    let (rk1, rk2) = umbel_store_postgres::advisory_lock_key(
        umbel_store_postgres::AdvisoryNamespace::Migration,
        &format!("umbel_keyring:alloc:{}", inflight_root.as_str()),
    );
    let (pk1, pk2) = umbel_store_postgres::advisory_lock_key(
        umbel_store_postgres::AdvisoryNamespace::RotationLease,
        "umbel_keyring:period_item:main:888",
    );
    let hold_conn = kr_pool.connect_dedicated().expect("dedicated lock holder");
    let holder_pid: i32 = hold_conn
        .with_client(move |cm| async move {
            let c = cm.lock().await;
            c.query_one("SELECT pg_catalog.pg_advisory_lock($1, $2)", &[&rk1, &rk2])
                .await
                .expect("lock root alloc");
            c.query_one("SELECT pg_catalog.pg_advisory_lock($1, $2)", &[&pk1, &pk2])
                .await
                .expect("lock period item");
            let pid = c
                .query_one("SELECT pg_catalog.pg_backend_pid()", &[])
                .await
                .expect("holder pid");
            Ok(pid.get(0))
        })
        .expect("acquire inflight locks");

    let skipped = pg_kr
        .resume_pending_destructions()
        .expect("resume while locked");
    assert_eq!(
        skipped, 0,
        "held session locks must prevent resume from destroying in-flight allocations"
    );
    assert_eq!(
        inner_ks.state(&inflight_root).expect("root still active"),
        KeyState::Active
    );
    assert_eq!(
        inner_ks
            .state(&inflight_period)
            .expect("period still active"),
        KeyState::Active
    );

    // Drop the dedicated lock holder (releasing session locks) -> resume now cleans up both!
    // Dropping the client only closes its socket: the server backend releases the session locks
    // when it exits, a moment later, so wait for it to go before counting what resume cleans
    // (#4129).
    drop(hold_conn);
    let started = std::time::Instant::now();
    loop {
        let alive: i64 = kr_pool
            .runtime()
            .block_on({
                let inner = kr_pool.inner().clone();
                async move {
                    let c = inner.get().await.expect("conn");
                    let r = c
                        .query_one(
                            "SELECT pg_catalog.count(*) FROM pg_catalog.pg_stat_activity \
                             WHERE pid = $1",
                            &[&holder_pid],
                        )
                        .await
                        .expect("query pg_stat_activity");
                    Ok(r.get(0))
                }
            })
            .expect("holder backend");
        if alive == 0 {
            break;
        }
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "the lock holder's backend never exited"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    let cleaned = pg_kr
        .resume_pending_destructions()
        .expect("resume after lock release");
    assert!(cleaned >= 2);
    assert_eq!(
        inner_ks.state(&inflight_root).expect("root destroyed"),
        KeyState::Destroyed
    );
    assert_eq!(
        inner_ks.state(&inflight_period).expect("period destroyed"),
        KeyState::Destroyed
    );
}

#[test]
fn round4_regressions_upgrade_retired_at_destroyed_epoch_skip_active_hsm_mismatch_oversized_files_and_label_validation()
 {
    let content = PgCluster::start().expect("content cluster");
    let (content_pool, content_admin) = open_runtime_and_admin(&content);
    migrate_meta(&content_admin, content.runtime().user()).expect("migrate meta");

    let kr_cluster = PgCluster::start().expect("keyring cluster");
    let (kr_pool, kr_admin) = open_runtime_and_admin(&kr_cluster);
    migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("migrate keyring");

    // Start 1 hour before a 24h UTC bucket boundary so we also verify `rotation_overdue` parity.
    let day_ms = 86_400_000i64;
    let bucket_start = (1_760_000_000_000i64 / day_ms) * day_ms;
    let clock = Arc::new(TestClock::new(bucket_start + 23 * 3_600_000));
    let ks = Arc::new(TestKeyService::with_clock_and_delay(clock.clone(), 0));
    let pg_kr =
        Arc::new(PostgresKeyring::new(kr_pool.clone(), ks.clone()).with_clock(clock.clone()));
    let _ = pg_kr
        .get_or_create_long_lived(umbel_store_postgres::NAMING_KEY)
        .expect("bootstrap");
    let keyring = Arc::new(Keyring::new(pg_kr.clone() as Arc<dyn KeyringBackend>));

    let schema = test_schema("round4-regressions");
    migrate_space(&content_admin, &schema, content.runtime().user(), "st-r4").expect("migrate");

    // -------------------------------------------------------------------------
    // 1. Blocker 5: Overlong `backend_id` rejected BEFORE inserting `creating`
    //    intent, leaving `resume_pending_destructions` completely unblocked.
    // -------------------------------------------------------------------------
    let huge_backend = "b".repeat(120);
    let label_err = pg_kr
        .ensure_epoch_key(&huge_backend, schema.as_str(), 1, 1)
        .expect_err("overlong backend_id must fail before inserting intent");
    assert!(
        matches!(label_err, StoreError::Invalid(_)),
        "expected Invalid on overlong backend_id, got {label_err:?}"
    );
    pg_kr
        .resume_pending_destructions()
        .expect("resume must remain unblocked after rejected overlong backend_id");

    // -------------------------------------------------------------------------
    // 2. Blocker 3: Runtime role sets `period_keys.state = 'destroyed'` while
    //    the HSM handle is still Active -> `destroy_epoch_key` must fail closed
    //    with Corrupt without deleting the epoch row or leaving HSM key alive.
    // -------------------------------------------------------------------------
    let _ = pg_kr
        .ensure_epoch_key("main", schema.as_str(), 90, 900)
        .expect("alloc ep 90 in p900");
    let p900_handle: String = kr_pool
        .runtime()
        .block_on({
            let inner = kr_pool.inner().clone();
            async move {
                let mut c = inner.get().await.expect("conn");
                let tx = begin_write_tx(&mut c, TxMode::Rotation).await?;
                let h: String = tx
                    .query_one(
                        "SELECT key_handle FROM umbel_keyring.period_keys \
                         WHERE backend_id = 'main' AND period_id = 900",
                        &[],
                    )
                    .await
                    .expect("select p900")
                    .get(0);
                tx.execute(
                    "UPDATE umbel_keyring.period_keys SET state = 'destroyed' \
                     WHERE backend_id = 'main' AND period_id = 900",
                    &[],
                )
                .await
                .expect("tamper p900 destroyed");
                tx.commit().await.expect("commit");
                Ok(h)
            }
        })
        .expect("tamper p900");
    let state_err = pg_kr
        .destroy_epoch_key("main", schema.as_str(), 90)
        .expect_err("must reject deleting epoch when period_keys.state=destroyed but HSM Active");
    assert!(
        matches!(state_err, StoreError::Corrupt(_)),
        "expected Corrupt, got {state_err:?}"
    );
    assert_eq!(
        ks.state(&KeyHandle::parse(&p900_handle).expect("p900 kh"))
            .expect("p900 still active"),
        KeyState::Active
    );
    // Restore active and destroy cleanly.
    kr_pool
        .runtime()
        .block_on({
            let inner = kr_pool.inner().clone();
            async move {
                let mut c = inner.get().await.expect("conn");
                let tx = begin_write_tx(&mut c, TxMode::Rotation).await?;
                tx.execute(
                    "UPDATE umbel_keyring.period_keys SET state = 'active' \
                     WHERE backend_id = 'main' AND period_id = 900",
                    &[],
                )
                .await
                .expect("restore p900");
                tx.commit().await.expect("commit");
                Ok(())
            }
        })
        .expect("restore p900");
    pg_kr
        .destroy_epoch_key("main", schema.as_str(), 90)
        .expect("destroy ep 90");
    assert_eq!(
        ks.state(&KeyHandle::parse(&p900_handle).expect("p900 kh"))
            .expect("p900 destroyed"),
        KeyState::Destroyed
    );

    // -------------------------------------------------------------------------
    // 3. Astra Improvement (`rotation_overdue` parity) + Blocker 1 (upgrade
    //    `kr_ts == meta_ts + 15ms` succeeds while `kr_ts < meta_ts` fails Corrupt)
    //    + Blocker 2 (destroyed epoch number in `umbel_meta.epochs` never reused).
    // -------------------------------------------------------------------------
    let key_admin = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "round4-regressions",
        schema.clone(),
        24,
    )
    .with_clock(clock.clone());
    key_admin.initialize_epoch().expect("init ep 1");
    assert!(
        !key_admin
            .status()
            .expect("status before boundary")
            .rotation_overdue
    );
    // Advance 2 hours (only 2h after space start, but past the shared 24h bucket boundary!).
    clock.advance_hours(2);
    assert!(
        key_admin
            .status()
            .expect("status past boundary")
            .rotation_overdue,
        "status().rotation_overdue must agree with maintenance shared period bucket deadline"
    );

    // Rotate to epoch 2, then simulate legacy upgrade where keyring retired_at is +15ms after meta.
    let _ = key_admin
        .rekey_on_demand(true, 30, None)
        .expect("rotate to ep 2");
    kr_pool
        .runtime()
        .block_on({
            let inner = kr_pool.inner().clone();
            let s = schema.as_str().to_owned();
            async move {
                let mut c = inner.get().await.expect("conn");
                let tx = begin_write_tx(&mut c, TxMode::Rotation).await?;
                tx.execute(
                    "UPDATE umbel_keyring.epoch_keys SET retired_at = retired_at + 15 \
                     WHERE backend_id = 'main' AND schema_name = $1 AND epoch = 1",
                    &[&s],
                )
                .await
                .expect("add 15ms legacy upgrade drift");
                tx.commit().await.expect("commit");
                Ok(())
            }
        })
        .expect("legacy drift");
    // Maintenance AND `list_retired_before` both accept legacy `+15ms` drift cleanly!
    let preview = key_admin
        .list_retired_before(clock.now_ms() + 1_000)
        .expect("list_retired_before must accept legacy +15ms upgrade drift");
    assert!(preview.iter().any(|e| e.epoch == 1));
    let _ = key_admin
        .try_run_maintenance_cycle(30, 16, Duration::ZERO, None)
        .expect("maintenance must accept legacy +15ms upgrade drift");

    // Blocker 2: Seed interrupted unused epoch 3 -> retire unused -> destroy past window ->
    // next rotation must skip destroyed epoch 3 and jump to epoch 4 (never reusing 3!).
    let _ = pg_kr
        .ensure_epoch_key("main", schema.as_str(), 3, 950)
        .expect("seed unused ep 3");
    key_admin.inject_next_commit_fault(CommitFault::LostAckAfterAbort);
    let _ = key_admin
        .rekey_on_demand(true, 30, None)
        .expect_err("forced rekey switch aborted after retiring unused ep 3");
    assert_eq!(key_admin.status().expect("still ep 2").current, 2);
    // Destroy unused retired epoch 3 cleanly after 31 days (deletes from keyring, marks destroyed in meta).
    clock.advance_days(31);
    let _ = key_admin
        .try_run_maintenance_cycle_with_allocation(30, 16, Duration::ZERO, None, false)
        .expect("destroy expired unused ep 3 without allocating");
    // Now run scheduled maintenance WITH allocation: must skip destroyed epoch 3 and allocate epoch 4!
    let after_destroy = key_admin
        .try_run_maintenance_cycle(30, 16, Duration::ZERO, None)
        .expect("scheduled rotation must skip destroyed epoch 3");
    assert_eq!(
        after_destroy.started_epoch,
        Some(4),
        "must never reuse destroyed epoch 3: {after_destroy:?}"
    );

    // -------------------------------------------------------------------------
    // 4. Blocker 4: Pre-existing oversized v1 `FilesKeyring` `state.json`
    //    (> 16 MiB) opens cleanly, refuses growing writes, shrinks via
    //    `destroy_epoch_key`, and resumes normal allocation once <= 16 MiB.
    // -------------------------------------------------------------------------
    let tmp = tempfile::tempdir().expect("oversized files tempdir");
    let fk = FilesKeyring::open_with_clock(tmp.path(), clock.clone()).expect("open files");
    let _ = fk
        .ensure_epoch_key("main", schema.as_str(), 1, 1)
        .expect("seed ep 1");
    let _ = fk
        .ensure_epoch_key("main", schema.as_str(), 2, 2)
        .expect("seed ep 2");
    drop(fk);

    let state_path = tmp.path().join("state.json");
    let mut st: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&state_path).expect("read")).expect("parse");
    let pad_schema = "us_oversized_upgrade_fixture_padding_schema";
    let mut pad_idx = 10_000u64;
    let max_bytes = 16 * 1024 * 1024usize;
    let target_over = max_bytes + 400;
    loop {
        let cur_len = serde_json::to_vec_pretty(&st).expect("ser").len();
        if cur_len > target_over {
            break;
        }
        let batch = ((target_over - cur_len) / 280).clamp(1, 500) as u64;
        let epochs_obj = st["epochs"].as_object_mut().expect("epochs");
        for _ in 0..batch {
            epochs_obj.insert(
                format!("pad/{pad_schema}/{pad_idx}"),
                serde_json::json!({
                    "backendId": "pad", "schemaName": pad_schema, "epoch": pad_idx, "periodId": 1,
                    "state": "retired", "createdAt": 100, "switchedAt": 100, "retiredAt": 100
                }),
            );
            pad_idx += 1;
        }
    }
    let over_bytes = serde_json::to_vec_pretty(&st).expect("ser over");
    assert!(
        over_bytes.len() > max_bytes,
        "fixture must exceed 16 MiB, got {}",
        over_bytes.len()
    );
    std::fs::write(&state_path, &over_bytes).expect("write oversized");
    #[cfg(unix)]
    std::fs::set_permissions(&state_path, std::fs::Permissions::from_mode(0o600)).expect("chmod");

    // Reopen oversized upgrade fixture -> must succeed!
    let fk_over = FilesKeyring::open_with_clock(tmp.path(), clock.clone())
        .expect("pre-existing oversized v1 state.json must open for cleanup");
    // Growing write above 16 MiB must still fail TooLarge.
    let grow_err = fk_over
        .ensure_epoch_key("main", schema.as_str(), 3, 3)
        .expect_err("growing oversized state.json must fail TooLarge");
    assert!(
        matches!(grow_err, StoreError::TooLarge(_)),
        "expected TooLarge, got {grow_err:?}"
    );
    // Shrinking via `destroy_epoch_key` on expired padded entries must succeed and drop size <= 16 MiB!
    let mut destroyed_pad = 0usize;
    for idx in 10_000..pad_idx {
        fk_over
            .destroy_epoch_key("pad", pad_schema, idx)
            .expect("destroy must shrink oversized state.json");
        destroyed_pad += 1;
        if std::fs::metadata(&state_path).expect("meta").len() <= (max_bytes as u64) - 2_000 {
            break;
        }
    }
    assert!(destroyed_pad > 0);
    // Once back below 16 MiB, normal allocation succeeds again!
    let _ = fk_over
        .ensure_epoch_key("main", schema.as_str(), 3, 3)
        .expect("allocation must succeed once oversized state.json has shrunk below 16 MiB");
}
