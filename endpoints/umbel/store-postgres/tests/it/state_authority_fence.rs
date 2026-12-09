//! Focused regression tests for #4101 retry deadline enforcement and superseded-move fencing
//! (Astra focused-pass B1–B3).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

use umbel_store::StoreError;
use umbel_store::conformance::suite_projection;
use umbel_store::state::{CursorActor, CursorRecord, CursorStore as _, StateError};
use umbel_store_postgres::tx::{AdvisoryNamespace, TxMode, advisory_lock_key, begin_write_tx};
use umbel_store_postgres::{
    DEFAULT_ROTATE_HOURS, KeyService, Keyring, KeyringBackend, NAMING_KEY, PgAdminConnection,
    PgPool, PgStateContext, PostgresKeyring, STATE_SPACE_NAME, SchemaName, TestKeyService,
    migrate_keyring, migrate_meta, migrate_state,
};
use umbel_testkit_pg::PgCluster;

use crate::support::{open_runtime_and_admin, runtime_tcp_config};

type HookCb = Box<dyn Fn() + Send + Sync>;

/// When a test's hook finished setting up the contention, read after the call's result is checked
/// so a call that failed before the hook reports its own error. The retry deadline starts after the
/// hook returns (at the keyring-ahead mismatch the hook causes), so a deadline test measures from
/// here: timing from before the call would count the hook's own peer advances, connections and
/// lock-holder threads, which overrun under host load without the code overrunning (#4647).
#[derive(Clone, Default)]
struct HookDone(Arc<Mutex<Option<Instant>>>);

impl HookDone {
    fn mark(&self) {
        *self.0.lock().unwrap() = Some(Instant::now());
    }

    /// Time since the hook finished, or `None` if it never ran.
    fn elapsed(&self) -> Option<Duration> {
        self.0.lock().unwrap().map(|done| done.elapsed())
    }
}

struct AdvanceHookKeyring {
    inner: Arc<PostgresKeyring>,
    on_advance: Mutex<Option<HookCb>>,
    on_advance_after: Mutex<Option<HookCb>>,
}

impl AdvanceHookKeyring {
    fn new(inner: Arc<PostgresKeyring>) -> Arc<Self> {
        Arc::new(Self {
            inner,
            on_advance: Mutex::new(None),
            on_advance_after: Mutex::new(None),
        })
    }
}

impl KeyringBackend for AdvanceHookKeyring {
    fn kind(&self) -> umbel_store_postgres::KeyringKind {
        self.inner.kind()
    }
    fn key_service_delay_days(&self) -> Option<u64> {
        self.inner.key_service_delay_days()
    }
    fn generation(&self) -> Result<u64, StoreError> {
        self.inner.generation()
    }
    fn ensure_epoch_key_in_allocation_detailed(
        &self,
        b: &str,
        s: &str,
        e: u64,
        a: umbel_store_postgres::keyring::PeriodAllocation,
    ) -> Result<umbel_store_postgres::EpochAllocOutcome, umbel_store_postgres::EpochAllocError>
    {
        self.inner
            .ensure_epoch_key_in_allocation_detailed(b, s, e, a)
    }
    fn ensure_epoch_key_in_allocation(
        &self,
        b: &str,
        s: &str,
        e: u64,
        a: umbel_store_postgres::keyring::PeriodAllocation,
    ) -> Result<(umbel_store_postgres::seal::EpochKey, u64), StoreError> {
        self.inner.ensure_epoch_key_in_allocation(b, s, e, a)
    }
    fn ensure_epoch_key(
        &self,
        b: &str,
        s: &str,
        e: u64,
        p: u64,
    ) -> Result<umbel_store_postgres::seal::EpochKey, StoreError> {
        self.inner.ensure_epoch_key(b, s, e, p)
    }
    fn load_epoch_key(
        &self,
        b: &str,
        s: &str,
        e: u64,
    ) -> Result<umbel_store_postgres::seal::EpochKey, StoreError> {
        self.inner.load_epoch_key(b, s, e)
    }
    fn mark_epoch_current(&self, b: &str, s: &str, e: u64) -> Result<(), StoreError> {
        self.inner.mark_epoch_current(b, s, e)
    }
    fn mark_epoch_retired(&self, b: &str, s: &str, e: u64) -> Result<(), StoreError> {
        self.inner.mark_epoch_retired(b, s, e)
    }
    fn destroy_epoch_key(&self, b: &str, s: &str, e: u64) -> Result<u64, StoreError> {
        self.inner.destroy_epoch_key(b, s, e)
    }
    fn resume_pending_destructions(&self) -> Result<usize, StoreError> {
        self.inner.resume_pending_destructions()
    }
    fn list_epochs(
        &self,
        b: &str,
        s: &str,
    ) -> Result<Vec<umbel_store_postgres::EpochEntryMeta>, StoreError> {
        self.inner.list_epochs(b, s)
    }
    fn list_all_live_epoch_keys(
        &self,
    ) -> Result<std::collections::HashSet<(String, String, u64)>, StoreError> {
        self.inner.list_all_live_epoch_keys()
    }
    fn max_period_id(&self, b: &str) -> Result<u64, StoreError> {
        self.inner.max_period_id(b)
    }
    fn get_or_create_long_lived(
        &self,
        n: &str,
    ) -> Result<zeroize::Zeroizing<[u8; 32]>, StoreError> {
        self.inner.get_or_create_long_lived(n)
    }
    fn load_long_lived(&self, n: &str) -> Result<Option<zeroize::Zeroizing<[u8; 32]>>, StoreError> {
        self.inner.load_long_lived(n)
    }
    fn import_long_lived(&self, n: &str, k: &[u8; 32]) -> Result<(), StoreError> {
        self.inner.import_long_lived(n, k)
    }
    fn import_extended_long_lived(
        &self,
        n: &str,
        bytes: &[u8],
        rm: Option<(
            &str,
            &str,
            Option<&umbel_store_postgres::StateAuthorityProof>,
        )>,
    ) -> Result<(), StoreError> {
        self.inner.import_extended_long_lived(n, bytes, rm)
    }
    fn get_or_create_extended_long_lived(
        &self,
        n: &str,
    ) -> Result<zeroize::Zeroizing<Vec<u8>>, StoreError> {
        self.inner.get_or_create_extended_long_lived(n)
    }
    fn load_extended_long_lived(
        &self,
        n: &str,
    ) -> Result<Option<zeroize::Zeroizing<Vec<u8>>>, StoreError> {
        self.inner.load_extended_long_lived(n)
    }
    fn root_key_info(&self) -> Result<umbel_store_postgres::RootKeyInfo, StoreError> {
        self.inner.root_key_info()
    }
    fn record_backup_verified(&self, verified_at_ms: i64) -> Result<(), StoreError> {
        self.inner.record_backup_verified(verified_at_ms)
    }
    fn copy_epoch_keys(&self, b: &str, f: &str, t: &str, e: &[u64]) -> Result<(), StoreError> {
        self.inner.copy_epoch_keys(b, f, t, e)
    }
    fn pg_naming_key_fingerprint(
        &self,
    ) -> Result<Option<umbel_store_postgres::PgKeyringIdentity>, StoreError> {
        self.inner.pg_naming_key_fingerprint()
    }
    fn pg_pool(&self) -> Option<&PgPool> {
        self.inner.pg_pool()
    }
    fn claim_state_binding(
        &self,
        p: &umbel_store_postgres::StatePrimaryIdentity,
        n: &str,
    ) -> Result<(), StoreError> {
        self.inner.claim_state_binding(p, n)
    }
    fn advance_state_authority_fence(
        &self,
        p: &umbel_store_postgres::StatePrimaryIdentity,
        cur_seq: u64,
        cur_nonce: &str,
        pending_nonce: &str,
    ) -> Result<umbel_store_postgres::StateAuthorityProof, StoreError> {
        if let Some(cb) = self.on_advance.lock().unwrap().as_ref() {
            cb();
        }
        let res = self
            .inner
            .advance_state_authority_fence(p, cur_seq, cur_nonce, pending_nonce);
        if let Some(cb) = self.on_advance_after.lock().unwrap().as_ref() {
            cb();
        }
        res
    }
    fn verify_state_authority_fence(
        &self,
        p: &umbel_store_postgres::StatePrimaryIdentity,
        cur_seq: u64,
        cur_nonce: &str,
        pending_nonce: Option<&str>,
    ) -> Result<umbel_store_postgres::StateAuthorityProof, StoreError> {
        self.inner
            .verify_state_authority_fence(p, cur_seq, cur_nonce, pending_nonce)
    }
}

#[allow(clippy::type_complexity)]
fn setup_cluster_pair() -> (
    PgCluster,
    PgCluster,
    PgPool,
    PgAdminConnection,
    PgAdminConnection,
    Arc<TestKeyService>,
    Arc<PostgresKeyring>,
    PgStateContext,
) {
    let c1 = PgCluster::start().expect("content cluster");
    let kr_cluster = PgCluster::start().expect("keyring cluster");
    let (p1, a1) = open_runtime_and_admin(&c1);
    let (kr_pool, kr_admin) = open_runtime_and_admin(&kr_cluster);
    migrate_meta(&a1, c1.runtime().user()).expect("migrate_meta");
    migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("migrate_keyring");
    let ks = Arc::new(TestKeyService::new());
    let pg_kr = Arc::new(
        PostgresKeyring::open_verified(
            &p1,
            kr_pool.clone(),
            Arc::clone(&ks) as Arc<dyn KeyService>,
        )
        .expect("open verified PostgresKeyring"),
    );
    pg_kr
        .bootstrap_root_and_core_keys()
        .expect("bootstrap core keys");
    let keyring = Arc::new(Keyring::new(Arc::clone(&pg_kr) as Arc<dyn KeyringBackend>));
    let naming_key = keyring.long_lived_key(NAMING_KEY).expect("naming key");
    let schema = SchemaName::for_space(&naming_key, STATE_SPACE_NAME);
    migrate_state(&a1, &schema, c1.runtime().user(), "st-auth-fence").expect("migrate_state");
    let ctx1 = PgStateContext::new(
        p1,
        keyring,
        "pg-main".to_owned(),
        schema,
        DEFAULT_ROTATE_HOURS,
    );
    ctx1.key_admin()
        .initialize_epoch()
        .expect("initialize @state epoch 1");
    (c1, kr_cluster, kr_pool, a1, kr_admin, ks, pg_kr, ctx1)
}

/// Regression test for Astra focused B1: consecutive lock waits inside Phase 1 retry
/// (`{s}:deployment-instances` EXCLUSIVE followed by `share_state_head` `FOR SHARE`) must share
/// ONE absolute 2-second deadline rather than each getting a fresh 2-second `lock_timeout`.
#[test]
fn phase1_retry_consecutive_lock_waits_share_one_absolute_deadline() {
    let (_c1, _kr_cluster, _kr_pool, _a1, _kr_admin, _ks, pg_kr, ctx1) = setup_cluster_pair();
    let schema_str = ctx1.schema().as_str().to_owned();
    let (k1, k2) = advisory_lock_key(
        AdvisoryNamespace::StateOp,
        &format!("{schema_str}:deployment-instances"),
    );

    let hook = AdvanceHookKeyring::new(Arc::clone(&pg_kr));
    let opener_ctx = PgStateContext::new(
        ctx1.pool().clone(),
        Arc::new(Keyring::new(Arc::clone(&hook) as Arc<dyn KeyringBackend>)),
        ctx1.backend_id().to_owned(),
        ctx1.schema().clone(),
        DEFAULT_ROTATE_HOURS,
    );
    let opener_conn = opener_ctx
        .pool()
        .connect_dedicated()
        .expect("opener dedicated conn");

    let handles: Arc<Mutex<Vec<std::thread::JoinHandle<()>>>> = Arc::new(Mutex::new(Vec::new()));
    let fired = Arc::new(AtomicBool::new(false));
    let hook_done = HookDone::default();
    {
        let peer_ctx = ctx1.clone();
        let fired_cb = Arc::clone(&fired);
        let handles_cb = Arc::clone(&handles);
        let hook_done_cb = hook_done.clone();
        let s_head = schema_str.clone();
        *hook.on_advance.lock().unwrap() = Some(Box::new(move || {
            if !fired_cb.swap(true, Ordering::AcqRel) {
                let peer_conn = peer_ctx
                    .pool()
                    .connect_dedicated()
                    .expect("peer dedicated conn");
                peer_ctx
                    .key_admin()
                    .advance_authority_fence_on_for_test(&peer_conn)
                    .expect("peer advance 1");
                peer_ctx
                    .key_admin()
                    .advance_authority_fence_on_for_test(&peer_conn)
                    .expect("peer advance 2");

                // Thread A: hold `{s}:deployment-instances` SHARED for 1.4s.
                // `read_observed_seq_on_client` takes SHARED (unblocked!), while Phase 1 retry
                // takes EXCLUSIVE (blocks 1.4s).
                // Both holds count from the mark the elapsed time is measured from (`go`), so
                // threads that lock early under load cannot release before the deadline.
                let (tx_a, rx_a) = mpsc::channel();
                let (go_a, wait_a) = mpsc::channel::<()>();
                let pool_a = peer_ctx.pool().clone();
                let jh_a = std::thread::spawn(move || {
                    let conn_a = pool_a.connect_dedicated().expect("conn A");
                    conn_a
                        .with_client(move |cm| async move {
                            let client = cm.lock().await;
                            client
                                .query_one(
                                    "SELECT pg_catalog.pg_advisory_lock_shared($1, $2)",
                                    &[&k1, &k2],
                                )
                                .await
                                .expect("lock deployment-instances SHARED");
                            let _ = tx_a.send(());
                            let _ = tokio::task::spawn_blocking(move || wait_a.recv()).await;
                            tokio::time::sleep(Duration::from_millis(1_400)).await;
                            let _ = client
                                .query_one(
                                    "SELECT pg_catalog.pg_advisory_unlock_shared($1, $2)",
                                    &[&k1, &k2],
                                )
                                .await;
                            Ok::<_, StoreError>(())
                        })
                        .expect("thread A");
                });

                // Thread B: hold `{s}.head FOR UPDATE` for 2.9s (1.5s past Thread A's release).
                // With one shared 2s deadline, Wait 1 (1.4s) + Wait 2 (remaining ~0.6s) MUST abort
                // with `Busy` at ~2.0s instead of succeeding after 2.9s!
                let (tx_b, rx_b) = mpsc::channel();
                let (go_b, wait_b) = mpsc::channel::<()>();
                let pool_b = peer_ctx.pool().clone();
                let s_b = s_head.clone();
                let jh_b = std::thread::spawn(move || {
                    let conn_b = pool_b.connect_dedicated().expect("conn B");
                    conn_b
                        .with_client(move |cm| async move {
                            let mut client = cm.lock().await;
                            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
                            tx.query_one(
                                &format!("SELECT id FROM {s_b}.head WHERE id = 1 FOR UPDATE"),
                                &[],
                            )
                            .await
                            .expect("lock head FOR UPDATE");
                            let _ = tx_b.send(());
                            let _ = tokio::task::spawn_blocking(move || wait_b.recv()).await;
                            tokio::time::sleep(Duration::from_millis(2_900)).await;
                            let _ = tx.commit().await;
                            Ok::<_, StoreError>(())
                        })
                        .expect("thread B");
                });

                rx_a.recv_timeout(Duration::from_secs(5))
                    .expect("wait for Thread A SHARED lock");
                rx_b.recv_timeout(Duration::from_secs(5))
                    .expect("wait for Thread B head FOR UPDATE lock");
                let mut guard = handles_cb.lock().unwrap();
                guard.push(jh_a);
                guard.push(jh_b);
                hook_done_cb.mark();
                go_a.send(()).expect("start Thread A's hold");
                go_b.send(()).expect("start Thread B's hold");
            }
        }));
    }

    let res = opener_ctx
        .key_admin()
        .advance_authority_fence_on_for_test(&opener_conn);
    let elapsed = hook_done.elapsed();
    *hook.on_advance.lock().unwrap() = None;
    for jh in handles.lock().unwrap().drain(..) {
        jh.join().expect("join lock holder");
    }

    assert_eq!(
        res,
        Err(StoreError::Busy),
        "consecutive Phase 1 lock waits exceeding 2s total must fail with Busy, got {res:?} in {elapsed:?}"
    );
    assert!(
        elapsed.expect("the contention hook ran") < Duration::from_millis(2_600),
        "consecutive Phase 1 waits must share one 2s deadline, not reset per lock (elapsed={elapsed:?})"
    );
}

/// Regression test for Astra focused B2: when retry re-read encounters an epoch-key cache miss on
/// `authority:fence` while the keyring pool is saturated, marker authentication (`generation` /
/// `list_all_live_epoch_keys` / `load_epoch_key`) must obey the 2-second retry deadline instead of
/// waiting the default 5-second pool timeout.
#[test]
fn fence_retry_reread_bounds_keyring_epoch_key_checkout_to_deadline() {
    let (c1, kr_cluster, _kr_pool, _a1, _kr_admin, ks, _pg_kr, ctx1) = setup_cluster_pair();

    let kr_pool_1slot = PgPool::connect_runtime(
        runtime_tcp_config(&kr_cluster)
            .with_pool_size(1)
            .with_lock_timeout_ms(5_000),
    )
    .expect("1-slot keyring pool");
    let content_pool_opener =
        PgPool::connect_runtime(runtime_tcp_config(&c1)).expect("opener content pool");
    let pg_kr_1slot = Arc::new(
        PostgresKeyring::open_verified(
            &content_pool_opener,
            kr_pool_1slot.clone(),
            Arc::clone(&ks) as Arc<dyn KeyService>,
        )
        .expect("open 1-slot PostgresKeyring"),
    );
    let hook = AdvanceHookKeyring::new(pg_kr_1slot);
    let opener_ctx = PgStateContext::new(
        content_pool_opener,
        Arc::new(Keyring::new(Arc::clone(&hook) as Arc<dyn KeyringBackend>)),
        ctx1.backend_id().to_owned(),
        ctx1.schema().clone(),
        DEFAULT_ROTATE_HOURS,
    );
    let opener_conn = opener_ctx
        .pool()
        .connect_dedicated()
        .expect("opener dedicated conn");

    let holder: Arc<Mutex<Option<std::thread::JoinHandle<()>>>> = Arc::new(Mutex::new(None));
    let fired_before = Arc::new(AtomicBool::new(false));
    let fired_after = Arc::new(AtomicBool::new(false));
    let hook_done = HookDone::default();
    {
        let peer_ctx = ctx1.clone();
        let fired_cb = Arc::clone(&fired_before);
        *hook.on_advance.lock().unwrap() = Some(Box::new(move || {
            if !fired_cb.swap(true, Ordering::AcqRel) {
                // Rotate @state to epoch 2 and advance the fence twice so `authority:fence` is
                // now sealed under epoch 2 (a guaranteed cache miss on `opener_ctx`) and keyring
                // is ahead by 2.
                let new_ep = peer_ctx
                    .key_admin()
                    .begin_epoch_now()
                    .expect("begin epoch 2 on peer");
                assert_eq!(new_ep, 2);
                let peer_conn = peer_ctx
                    .pool()
                    .connect_dedicated()
                    .expect("peer dedicated conn");
                peer_ctx
                    .key_admin()
                    .advance_authority_fence_on_for_test(&peer_conn)
                    .expect("peer advance 1 under epoch 2");
                peer_ctx
                    .key_admin()
                    .advance_authority_fence_on_for_test(&peer_conn)
                    .expect("peer advance 2 under epoch 2");
            }
        }));
    }
    {
        let pool_hold = kr_pool_1slot.clone();
        let fired_cb = Arc::clone(&fired_after);
        let holder_slot = Arc::clone(&holder);
        let hook_done_cb = hook_done.clone();
        *hook.on_advance_after.lock().unwrap() = Some(Box::new(move || {
            if !fired_cb.swap(true, Ordering::AcqRel) {
                let (tx, rx) = mpsc::channel();
                let (go_tx, go_rx) = mpsc::channel::<()>();
                let p = pool_hold.clone();
                let jh = std::thread::spawn(move || {
                    let inner = p.inner().clone();
                    let _ = p.runtime().block_on(async move {
                        let _held_client = inner.get().await.expect("hold sole keyring pool slot");
                        let _ = tx.send(());
                        // The 4s hold counts from the mark the elapsed time is measured from, so
                        // a late mark under load cannot let an unbounded checkout pass the bound.
                        let _ = tokio::task::spawn_blocking(move || go_rx.recv()).await;
                        tokio::time::sleep(Duration::from_secs(4)).await;
                        Ok::<_, StoreError>(())
                    });
                });
                rx.recv_timeout(Duration::from_secs(5))
                    .expect("wait for keyring pool slot to be held");
                *holder_slot.lock().unwrap() = Some(jh);
                hook_done_cb.mark();
                go_tx.send(()).expect("start the 4s hold");
            }
        }));
    }

    let res = opener_ctx
        .key_admin()
        .advance_authority_fence_on_for_test(&opener_conn);
    let elapsed = hook_done.elapsed();
    *hook.on_advance.lock().unwrap() = None;
    *hook.on_advance_after.lock().unwrap() = None;
    if let Some(jh) = holder.lock().unwrap().take() {
        jh.join().expect("join keyring slot holder");
    }

    assert_eq!(
        res,
        Err(StoreError::Busy),
        "cache-miss keyring checkout during retry re-read must fail with Busy at 2s deadline, got {res:?} in {elapsed:?}"
    );
    assert!(
        elapsed.expect("the contention hook ran") < Duration::from_millis(3_300),
        "retry re-read marker auth must respect 2s deadline, not 4-5s pool wait (elapsed={elapsed:?})"
    );
}

/// Regression test for Astra focused B3: when `run_with_move_authority_fence` observes a
/// keyring-ahead mismatch whose `keyring_seq` already exceeds `pinned_authority_proof().fence_seq`,
/// it must fail closed immediately with superseded-move `Conflict` without retrying on a
/// potentially exhausted keyring pool (which would otherwise return transient `Timeout`/`Busy`).
#[test]
fn move_write_conflict_when_keyring_exceeds_pin_and_pool_busy() {
    let (c1, kr_cluster, kr_pool, _a1, _kr_admin, ks, _pg_kr, ctx1) = setup_cluster_pair();

    let move_id = "move-astra-focused-b3";
    let (resumed, tok) = ctx1
        .key_admin()
        .reserve_for_state_move(move_id)
        .expect("reserve state move");
    assert!(!resumed);

    // `kr_tx` waits on `authority-rebind` for as long as the test takes to queue the grabber and
    // advance the fence, which under host load can pass a second (#4647); its lock timeout only
    // has to outlast that, so it is generous rather than the 1s that once timed the write out.
    let kr_pool_1slot = PgPool::connect_runtime(
        runtime_tcp_config(&kr_cluster)
            .with_pool_size(1)
            .with_lock_timeout_ms(30_000),
    )
    .expect("1-slot keyring pool");
    let content_pool_move =
        PgPool::connect_runtime(runtime_tcp_config(&c1)).expect("move content pool");
    let pg_kr_1slot = Arc::new(
        PostgresKeyring::open_verified(
            &content_pool_move,
            kr_pool_1slot.clone(),
            Arc::clone(&ks) as Arc<dyn KeyService>,
        )
        .expect("open 1-slot PostgresKeyring"),
    );
    let move_ctx = PgStateContext::new(
        content_pool_move,
        Arc::new(Keyring::new(pg_kr_1slot as Arc<dyn KeyringBackend>)),
        ctx1.backend_id().to_owned(),
        ctx1.schema().clone(),
        DEFAULT_ROTATE_HOURS,
    );
    let pinned = move_ctx
        .key_admin()
        .pin_authority_connection()
        .expect("pin authority connection");

    // Hold `umbel_keyring:authority-rebind` EXCLUSIVE on a separate dedicated connection so
    // `run_with_move_authority_fence` checks out the sole slot of `kr_pool_1slot` and blocks.
    let (rk1, rk2) = advisory_lock_key(
        AdvisoryNamespace::Migration,
        "umbel_keyring:authority-rebind",
    );
    let kr_lock_conn = kr_pool.connect_dedicated().expect("keyring lock conn");
    kr_lock_conn
        .with_client(move |cm| async move {
            let client = cm.lock().await;
            client
                .query_one("SELECT pg_catalog.pg_advisory_lock($1, $2)", &[&rk1, &rk2])
                .await
                .expect("lock authority-rebind EXCLUSIVE");
            Ok::<_, StoreError>(())
        })
        .expect("lock authority-rebind");

    let writer = std::thread::spawn(move || {
        let stores = pinned.state_stores(move_id, &tok, suite_projection());
        stores.cursors.write(
            "main",
            &"b".repeat(64),
            &CursorRecord {
                version: 0,
                actor: CursorActor {
                    kind: "human".to_owned(),
                    id: "ada".to_owned(),
                },
                consumer: "sync".to_owned(),
                cursor: "v0:main:1".to_owned(),
                updated_at: "2026-12-04T12:00:00.000Z".to_owned(),
            },
        )
    });

    // Wait until `kr_tx` (holding `kr_pool_1slot`'s sole slot) is blocked on `authority-rebind`.
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let waiting = kr_cluster
            .run_sql_socket(
                kr_cluster.superuser(),
                kr_cluster.database(),
                &format!(
                    "SELECT count(*) FROM pg_catalog.pg_locks \
                     WHERE locktype = 'advisory' \
                       AND classid = {}::oid \
                       AND objid = {}::oid \
                       AND NOT granted",
                    rk1 as u32, rk2 as u32
                ),
            )
            .expect("query pg_locks");
        if waiting.trim().parse::<u64>().unwrap_or(0) >= 1 {
            break;
        }
        assert!(Instant::now() < deadline, "timed out waiting for kr_tx");
        std::thread::sleep(Duration::from_millis(10));
    }

    // Queue a waiter on `kr_pool_1slot` that will immediately grab and hold the sole slot for 3s
    // the moment `kr_tx` releases it — ensuring any retry checkout would time out with `Busy`!
    let grabber_pool = kr_pool_1slot.clone();
    let grabber = std::thread::spawn(move || {
        let inner = grabber_pool.inner().clone();
        let _ = grabber_pool.runtime().block_on(async move {
            let _held = inner.get().await.expect("grab released sole slot");
            tokio::time::sleep(Duration::from_secs(3)).await;
            Ok::<_, StoreError>(())
        });
    });
    std::thread::sleep(Duration::from_millis(100));

    // Advance the fence from seq 1 -> 2 on `ctx1`, permanently superseding `pinned` (seq 1).
    let peer_conn = ctx1.pool().connect_dedicated().expect("peer advance conn");
    ctx1.key_admin()
        .advance_authority_fence_on_for_test(&peer_conn)
        .expect("advance fence while move kr_tx waits");

    // Release `authority-rebind` so `kr_tx` observes keyring seq=2 vs content seq=1.
    kr_lock_conn
        .with_client(move |cm| async move {
            let client = cm.lock().await;
            client
                .query_one(
                    "SELECT pg_catalog.pg_advisory_unlock($1, $2)",
                    &[&rk1, &rk2],
                )
                .await
                .expect("unlock authority-rebind");
            Ok::<_, StoreError>(())
        })
        .expect("unlock authority-rebind");

    let res = writer.join().expect("join move writer thread");
    grabber.join().expect("join pool grabber");

    match res {
        Err(StateError::Conflict(msg)) => assert!(
            msg.contains("advanced during move-bound write"),
            "expected superseded-move conflict message, got: {msg}"
        ),
        other => panic!(
            "expected superseded-move StateError::Conflict even with exhausted keyring pool, got {other:?}"
        ),
    }
}
