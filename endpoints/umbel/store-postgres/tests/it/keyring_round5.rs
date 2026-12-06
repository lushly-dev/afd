//! Targeted regression tests for PR 1 Round 5 fixes:
//! 1. Content-side `umbel_meta.epochs.retired_at` backdating cannot bypass recovery window while
//!    keyring `retired_at` is still inside window (both timestamps must reach cutoff)
//! 2. Premature runtime-role `UPDATE (destroyed_at)` on `pending_key_destructions` cannot hide an
//!    undestroyed retired root from `resume_pending_destructions` or `rotate_root_key`
//! 3. `handle != label` mismatch fails closed WITHOUT destroying the unexpected handle
//! 4. `FilesKeyring::rotate_host_keys` wipes and unlinks stale `.tmp-*` host-key hard links
//! 5. `FilesKeyring::destroy_epoch_key` succeeds at the EXACT 16 MiB `state.json` boundary
//! 6. `list_retired_before` skips concurrently-destroyed epochs without false `Corrupt`

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use umbel_store::{KeyAdmin, StoreError};
use umbel_store_postgres::keyring::PeriodAllocation;
use umbel_store_postgres::{
    AdvisoryNamespace, CommitFault, FilesKeyring, KeyHandle, KeyService, KeyState, Keyring,
    KeyringBackend, NAMING_KEY, PgClock, PgKeyAdmin, PostgresKeyring, TestClock, TestKeyService,
    TxAccess, TxMode, advisory_lock_key, begin_read_tx, begin_write_tx, encode_hex, host_key_name,
    migrate_keyring, migrate_meta, migrate_space,
};
use umbel_testkit_pg::PgCluster;

use crate::support::{open_runtime_and_admin, test_schema};

struct WrongHandleKeyService {
    inner: Arc<TestKeyService>,
    override_next_create: std::sync::Mutex<Option<KeyHandle>>,
}

impl KeyService for WrongHandleKeyService {
    fn descriptor(&self) -> umbel_store_postgres::KeyServiceDescriptor {
        self.inner.descriptor()
    }
    fn create(&self, label: &str) -> Result<KeyHandle, umbel_store_postgres::KeyServiceError> {
        if let Some(h) = self.override_next_create.lock().unwrap().take() {
            return Ok(h);
        }
        self.inner.create(label)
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
fn content_retired_at_backdating_cannot_destroy_inside_recovery_window() {
    let content = PgCluster::start().expect("content cluster");
    let (content_pool, content_admin) = open_runtime_and_admin(&content);
    migrate_meta(&content_admin, content.runtime().user()).expect("migrate meta");

    let kr_cluster = PgCluster::start().expect("keyring cluster");
    let (kr_pool, kr_admin) = open_runtime_and_admin(&kr_cluster);
    migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("migrate keyring");

    let clock = Arc::new(TestClock::new(1_760_000_000_000));
    let ks = Arc::new(TestKeyService::with_clock_and_delay(clock.clone(), 0));
    let pg_kr = Arc::new(PostgresKeyring::new(kr_pool, ks).with_clock(clock.clone()));
    let _ = pg_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("bootstrap");
    let keyring = Arc::new(Keyring::new(pg_kr.clone() as Arc<dyn KeyringBackend>));

    let schema = test_schema("r5-backdate-meta");
    migrate_space(&content_admin, &schema, content.runtime().user(), "st-r5-1").expect("migrate");
    let admin = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "r5-backdate-meta",
        schema.clone(),
        24,
    )
    .with_clock(clock.clone());
    admin.initialize_epoch().expect("init ep 1");
    let _ = admin
        .rekey_on_demand(true, 30, None)
        .expect("rotate to ep 2");

    // Content runtime role backdates `umbel_meta.epochs.retired_at` for epoch 1 to 60 days ago,
    // while keyring `retired_at` is still at `clock.now_ms()` (inside the 30-day recovery window).
    let backdated = clock.now_ms() - 60 * 86_400_000;
    content_pool
        .runtime()
        .block_on({
            let inner = content_pool.inner().clone();
            let s = schema.as_str().to_owned();
            async move {
                let mut c = inner.get().await.expect("conn");
                let tx = begin_write_tx(&mut c, TxMode::Rotation).await?;
                tx.execute(
                    "UPDATE umbel_meta.epochs SET retired_at = $1 \
                     WHERE schema_name = $2 AND epoch = 1",
                    &[&backdated, &s],
                )
                .await
                .expect("backdate meta retired_at");
                tx.commit().await.expect("commit");
                Ok(())
            }
        })
        .expect("backdate meta");

    let maint = admin
        .try_run_maintenance_cycle(30, 16, Duration::ZERO, None)
        .expect("maintenance runs without destroying epoch 1");
    assert!(
        !maint.destroyed_epochs.contains(&1),
        "epoch 1 must NOT be destroyed when keyring retired_at is still inside recovery window: {maint:?}"
    );
    assert!(
        pg_kr.load_epoch_key("main", schema.as_str(), 1).is_ok(),
        "epoch 1 key must remain intact"
    );

    // Fix #7: if `umbel_meta.epochs` marks an epoch `destroyed` (concurrent destruction),
    // `list_retired_before` skips it cleanly instead of returning false Corrupt.
    content_pool
        .runtime()
        .block_on({
            let inner = content_pool.inner().clone();
            let s = schema.as_str().to_owned();
            async move {
                let mut c = inner.get().await.expect("conn");
                let tx = begin_write_tx(&mut c, TxMode::Rotation).await?;
                tx.execute(
                    "UPDATE umbel_meta.epochs SET state = 'destroyed', destroyed_at = $1 \
                     WHERE schema_name = $2 AND epoch = 1",
                    &[&backdated, &s],
                )
                .await
                .expect("mark destroyed");
                tx.commit().await.expect("commit");
                Ok(())
            }
        })
        .expect("mark destroyed");
    let preview = admin
        .list_retired_before(clock.now_ms() + 1_000)
        .expect("list_retired_before must skip concurrently-destroyed epoch cleanly");
    assert!(!preview.iter().any(|e| e.epoch == 1));
}

#[test]
fn premature_destroyed_at_stamp_and_wrong_handle_mismatch_are_safe() {
    let kr_cluster = PgCluster::start().expect("keyring cluster");
    let (kr_pool, kr_admin) = open_runtime_and_admin(&kr_cluster);
    migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("migrate keyring");

    let clock = Arc::new(TestClock::new(1_760_000_000_000));
    let inner_ks = Arc::new(TestKeyService::with_clock_and_delay(clock.clone(), 0));
    let wrong_ks = Arc::new(WrongHandleKeyService {
        inner: inner_ks.clone(),
        override_next_create: std::sync::Mutex::new(None),
    });
    let pg_kr =
        Arc::new(PostgresKeyring::new(kr_pool.clone(), wrong_ks.clone()).with_clock(clock.clone()));
    let _ = pg_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("bootstrap");

    // 1. Fix #2: Premature runtime-role `UPDATE (destroyed_at)` on an Active retired root cannot
    //    hide it from `resume_pending_destructions` or `rotate_root_key`.
    let leaked_root = inner_ks
        .create("umbel-root-premature01")
        .expect("create leaked retired root");
    kr_cluster
        .run_sql_socket(
            kr_cluster.superuser(),
            kr_cluster.database(),
            &format!(
                "INSERT INTO umbel_keyring.pending_key_destructions \
                 (key_handle, kind, created_at, destroyed_at) \
                 VALUES ('{}', 'root', 100, 100);",
                leaked_root.as_str()
            ),
        )
        .expect("seed prematurely stamped pending root");
    // Runtime role could also stamp it directly; verify `resume_pending_destructions` inspects
    // `ks.state(&leaked_root)` and destroys the still-Active handle!
    let resumed = pg_kr
        .resume_pending_destructions()
        .expect("resume must verify HSM state and destroy prematurely stamped root");
    assert_eq!(resumed, 1);
    assert_eq!(
        inner_ks.state(&leaked_root).expect("state"),
        KeyState::Destroyed,
        "prematurely stamped retired root must be destroyed in HSM"
    );

    // 2. Fix #3: On `handle != label` mismatch, neither root rotation nor period allocation
    //    destroys the unexpected live handle.
    let precious_live = inner_ks
        .create("umbel-root-precious01")
        .expect("create precious live key");
    *wrong_ks.override_next_create.lock().unwrap() = Some(precious_live.clone());
    let root_err = pg_kr
        .rotate_root_key(&kr_admin)
        .expect_err("root handle mismatch must fail closed");
    assert!(matches!(root_err, StoreError::Corrupt(_)));
    assert_eq!(
        inner_ks
            .state(&precious_live)
            .expect("precious root intact"),
        KeyState::Active,
        "root mismatch error path must NEVER destroy an unexpected handle"
    );

    let schema = test_schema("r5-wrong-handle");
    let precious_period = inner_ks
        .create("umbel-p-precious01")
        .expect("create precious period key");
    *wrong_ks.override_next_create.lock().unwrap() = Some(precious_period.clone());
    let period_err = pg_kr
        .ensure_epoch_key("main", schema.as_str(), 1, 1)
        .expect_err("period handle mismatch must fail closed");
    assert!(matches!(period_err, StoreError::Corrupt(_)));
    assert_eq!(
        inner_ks
            .state(&precious_period)
            .expect("precious period intact"),
        KeyState::Active,
        "period mismatch error path must NEVER destroy an unexpected handle"
    );
}

#[test]
fn files_host_rotation_sweeps_stale_tmp_links_and_exact_16mib_destroy_succeeds() {
    let tmp = tempfile::tempdir().expect("files tempdir");
    let clock = Arc::new(TestClock::new(1_760_000_000_000));
    let fk = FilesKeyring::open_with_clock(tmp.path(), clock.clone()).expect("open files");

    let host_name = host_key_name("alpha");
    let old_host = fk
        .get_or_create_long_lived(&host_name)
        .expect("create host key");
    let naming_before = fk
        .get_or_create_long_lived(NAMING_KEY)
        .expect("create naming key");

    // 1. Fix #4: Simulate a crash between `linkat` and `unlinkat` leaving a dot-prefixed temp
    //    hard link to the old host key in `long_lived/`.
    let ll_dir = tmp.path().join("long_lived");
    let host_leaf = format!("{}.key", encode_hex(host_name.as_bytes()));
    let stale_tmp = ll_dir.join(format!(".{host_leaf}.tmp-deadbeef01234567"));
    std::fs::hard_link(ll_dir.join(&host_leaf), &stale_tmp).expect("create stale temp hard link");
    assert!(stale_tmp.exists());

    let rotated = fk.rotate_host_keys().expect("rotate host keys");
    assert_eq!(rotated, vec![host_name.clone()]);
    assert!(
        !stale_tmp.exists(),
        "stale dot-prefixed host key hard link must be wiped and removed during host rotation"
    );
    let new_host = fk
        .get_or_create_long_lived(&host_name)
        .expect("read new host key");
    assert_ne!(*new_host, *old_host);
    assert_eq!(
        *fk.get_or_create_long_lived(NAMING_KEY).expect("naming"),
        *naming_before,
        "non-host long-lived keys must remain intact"
    );

    // 2. Fix #5: `destroy_epoch_key` succeeds when `state.json` sits at EXACTLY `16 MiB`
    //    (where `retired -> destroying` adds +3 bytes before Phase 3 shrinks the file).
    let schema = test_schema("r5-exact-16mib");
    let _ = fk
        .ensure_epoch_key("main", schema.as_str(), 1, 1)
        .expect("seed ep 1");
    let _ = fk
        .ensure_epoch_key("main", schema.as_str(), 2, 2)
        .expect("seed ep 2");
    fk.mark_epoch_retired("main", schema.as_str(), 1)
        .expect("retire ep 1");

    let state_path = tmp.path().join("state.json");
    let mut st: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&state_path).expect("read")).expect("parse");
    let pad_schema = "us_exact_16mib_boundary_test_padding_schema";
    let mut pad_idx = 10_000u64;
    let max_bytes = 16 * 1024 * 1024usize;
    loop {
        let cur_len = serde_json::to_vec_pretty(&st).expect("ser").len();
        if cur_len + 360 >= max_bytes {
            break;
        }
        let batch = ((max_bytes - cur_len) / 400).clamp(1, 500) as u64;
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
    // Hit EXACT `max_bytes` (16_777_216 bytes) by tuning one final entry's `schemaName` length.
    let base_entry_schema = "us_ex";
    st["epochs"].as_object_mut().expect("epochs").insert(
        format!("pad/{base_entry_schema}/{pad_idx}"),
        serde_json::json!({
            "backendId": "pad", "schemaName": base_entry_schema, "epoch": pad_idx, "periodId": 1,
            "state": "retired", "createdAt": 100, "switchedAt": 100, "retiredAt": 100
        }),
    );
    let pre_len = serde_json::to_vec_pretty(&st).expect("ser pre").len();
    let rem = max_bytes.saturating_sub(pre_len);
    // `schemaName` appears twice (in the map key and in `"schemaName"`), so `rem / 2` lands at
    // `max_bytes` or `max_bytes - 1` (either way, +3B `retired -> destroying` crosses 16 MiB!).
    let tune_backend = "pad";
    let tune_schema = format!("{base_entry_schema}{}", "x".repeat(rem / 2));
    st["epochs"]
        .as_object_mut()
        .expect("epochs")
        .remove(&format!("pad/{base_entry_schema}/{pad_idx}"));
    st["epochs"].as_object_mut().expect("epochs").insert(
        format!("{tune_backend}/{tune_schema}/{pad_idx}"),
        serde_json::json!({
            "backendId": tune_backend, "schemaName": tune_schema, "epoch": pad_idx, "periodId": 1,
            "state": "retired", "createdAt": 100, "switchedAt": 100, "retiredAt": 100
        }),
    );
    let exact_bytes = serde_json::to_vec_pretty(&st).expect("ser exact");
    assert!(
        exact_bytes.len() <= max_bytes && exact_bytes.len() + 2 >= max_bytes,
        "test fixture must sit right at 16 MiB boundary, got {} (limit {max_bytes})",
        exact_bytes.len()
    );
    std::fs::write(&state_path, &exact_bytes).expect("write exact");
    #[cfg(unix)]
    std::fs::set_permissions(&state_path, std::fs::Permissions::from_mode(0o600)).expect("chmod");

    fk.destroy_epoch_key("main", schema.as_str(), 1)
        .expect("destroy_epoch_key must succeed at exact 16 MiB boundary (+3B headroom)");
    assert!(
        std::fs::metadata(&state_path).expect("meta").len() < max_bytes as u64,
        "state.json must shrink below 16 MiB after destroying epoch 1"
    );
}

// =============================================================================
// Round 6 targeted regression tests
// =============================================================================

#[test]
fn round6_pre_retirement_backdated_meta_retired_at_is_overwritten_at_retirement() {
    let content = PgCluster::start().expect("content cluster");
    let (content_pool, content_admin) = open_runtime_and_admin(&content);
    migrate_meta(&content_admin, content.runtime().user()).expect("migrate meta");

    let kr_cluster = PgCluster::start().expect("keyring cluster");
    let (kr_pool, kr_admin) = open_runtime_and_admin(&kr_cluster);
    migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("migrate keyring");

    let t0 = 1_760_000_000_000i64;
    let clock = Arc::new(TestClock::new(t0));
    let ks = Arc::new(TestKeyService::with_clock_and_delay(clock.clone(), 0));
    let pg_kr = Arc::new(PostgresKeyring::new(kr_pool, ks).with_clock(clock.clone()));
    let _ = pg_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("bootstrap");
    let keyring = Arc::new(Keyring::new(pg_kr.clone() as Arc<dyn KeyringBackend>));

    let schema = test_schema("r6-pre-retire-backdate");
    migrate_space(&content_admin, &schema, content.runtime().user(), "st-r6-1").expect("migrate");
    let admin = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "r6-pre-retire-backdate",
        schema.clone(),
        24,
    )
    .with_clock(clock.clone());
    admin.initialize_epoch().expect("init ep 1");

    // 1. Content runtime role pre-backdates `umbel_meta.epochs.retired_at` on epoch 1 BEFORE
    //    retirement (while epoch 1 is still `'current'`).
    let backdated = t0 - 60 * 86_400_000;
    content_pool
        .runtime()
        .block_on({
            let inner = content_pool.inner().clone();
            let s = schema.as_str().to_owned();
            async move {
                let mut c = inner.get().await.expect("conn");
                let tx = begin_write_tx(&mut c, TxMode::Rotation).await?;
                tx.execute(
                    "UPDATE umbel_meta.epochs SET retired_at = $1 \
                     WHERE schema_name = $2 AND epoch = 1",
                    &[&backdated, &s],
                )
                .await
                .expect("pre-backdate meta retired_at");
                tx.commit().await.expect("commit");
                Ok(())
            }
        })
        .expect("pre-backdate");

    // Rotate epoch 1 -> epoch 2 and run maintenance inside the 30-day recovery window.
    let rekey = admin
        .rekey_on_demand(true, 30, None)
        .expect("rekey_on_demand must succeed");
    assert!(
        !rekey.destroyed_epochs.contains(&1),
        "epoch 1 must NOT be destroyed in the same cycle despite pre-retirement backdating: {rekey:?}"
    );
    let maint = admin
        .try_run_maintenance_cycle(30, 16, Duration::ZERO, None)
        .expect("maintenance");
    assert!(
        !maint.destroyed_epochs.contains(&1),
        "epoch 1 must remain inside recovery window during maintenance: {maint:?}"
    );
    assert!(
        pg_kr.load_epoch_key("main", schema.as_str(), 1).is_ok(),
        "epoch 1 key must remain intact"
    );

    let meta_ep1_retired: Option<i64> = content_pool
        .runtime()
        .block_on({
            let inner = content_pool.inner().clone();
            let s = schema.as_str().to_owned();
            async move {
                let mut c = inner.get().await.expect("conn");
                let tx = begin_write_tx(&mut c, TxMode::Rotation).await?;
                let r = tx
                    .query_one(
                        "SELECT retired_at FROM umbel_meta.epochs \
                         WHERE schema_name = $1 AND epoch = 1",
                        &[&s],
                    )
                    .await
                    .expect("select meta retired_at");
                tx.commit().await.expect("commit");
                Ok(r.get(0))
            }
        })
        .expect("meta retired_at");
    assert_eq!(
        meta_ep1_retired,
        Some(t0),
        "retirement must overwrite pre-set backdated meta retired_at with now"
    );
    let kr_ep1 = pg_kr
        .list_epochs("main", schema.as_str())
        .expect("list_epochs")
        .into_iter()
        .find(|e| e.epoch == 1)
        .expect("ep 1 in keyring");
    assert_eq!(
        kr_ep1.retired_at,
        Some(t0),
        "keyring retired_at must equal retirement timestamp now, not backdated value"
    );

    // 2. Crash-replay path (`reconcile_keyring_epochs_from_meta`): seed an unretired epoch 9 in
    //    the keyring (`Created`) whose `umbel_meta.epochs` row has `state = 'retired'` and a
    //    backdated `retired_at`. Replay must stamp the keyring with `now` (not `backdated`) so
    //    epoch 9 cannot be destroyed inside the recovery window.
    let _ = pg_kr
        .ensure_epoch_key("main", schema.as_str(), 9, 900)
        .expect("seed ep 9");
    content_pool
        .runtime()
        .block_on({
            let inner = content_pool.inner().clone();
            let s = schema.as_str().to_owned();
            async move {
                let mut c = inner.get().await.expect("conn");
                let tx = begin_write_tx(&mut c, TxMode::Rotation).await?;
                tx.execute(
                    "INSERT INTO umbel_meta.epochs \
                     (schema_name, epoch, state, created_at, retired_at) \
                     VALUES ($1, 9, 'retired', $2, $3)",
                    &[&s, &t0, &backdated],
                )
                .await
                .expect("seed retired meta ep 9");
                tx.commit().await.expect("commit");
                Ok(())
            }
        })
        .expect("seed meta ep 9");

    let maint2 = admin
        .try_run_maintenance_cycle(30, 16, Duration::ZERO, None)
        .expect("reconcile + maintenance");
    assert!(
        !maint2.destroyed_epochs.contains(&9),
        "replayed retired epoch 9 must not be destroyed immediately via backdated meta retired_at"
    );
    let kr_ep9 = pg_kr
        .list_epochs("main", schema.as_str())
        .expect("list_epochs")
        .into_iter()
        .find(|e| e.epoch == 9)
        .expect("ep 9 in keyring");
    assert_eq!(
        kr_ep9.retired_at,
        Some(t0),
        "crash-replay must not copy backdated meta retired_at into keyring"
    );
}

#[test]
fn round6_future_meta_switched_at_cannot_postpone_forced_epoch_maintenance() {
    let content = PgCluster::start().expect("content cluster");
    let (content_pool, content_admin) = open_runtime_and_admin(&content);
    migrate_meta(&content_admin, content.runtime().user()).expect("migrate meta");

    let kr_cluster = PgCluster::start().expect("keyring cluster");
    let (kr_pool, kr_admin) = open_runtime_and_admin(&kr_cluster);
    migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("migrate keyring");

    let t0 = 1_760_000_000_000i64;
    let clock = Arc::new(TestClock::new(t0));
    let ks = Arc::new(TestKeyService::with_clock_and_delay(clock.clone(), 0));
    let pg_kr = Arc::new(PostgresKeyring::new(kr_pool, ks).with_clock(clock.clone()));
    let _ = pg_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("bootstrap");
    let keyring = Arc::new(Keyring::new(pg_kr.clone() as Arc<dyn KeyringBackend>));

    let schema = test_schema("r6-future-switched");
    migrate_space(&content_admin, &schema, content.runtime().user(), "st-r6-2").expect("migrate");
    let admin = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "r6-future-switched",
        schema.clone(),
        24,
    )
    .with_clock(clock.clone());
    admin.initialize_epoch().expect("init ep 1");
    // Forced rekey moves epoch 2 onto a forced period (`>= FORCED_PERIOD_BASE`), where due
    // detection relies on `started_at` rather than the scheduled bucket deadline.
    let rekey = admin
        .rekey_on_demand(true, 30, None)
        .expect("forced rekey to ep 2");
    assert_eq!(rekey.current_epoch, 2);

    // Content runtime role pushes `umbel_meta.epochs.switched_at` 365 days into the future.
    let future_ts = t0 + 365 * 86_400_000;
    content_pool
        .runtime()
        .block_on({
            let inner = content_pool.inner().clone();
            let s = schema.as_str().to_owned();
            async move {
                let mut c = inner.get().await.expect("conn");
                let tx = begin_write_tx(&mut c, TxMode::Rotation).await?;
                tx.execute(
                    "UPDATE umbel_meta.epochs SET switched_at = $1 \
                     WHERE schema_name = $2 AND epoch = 2",
                    &[&future_ts, &s],
                )
                .await
                .expect("push meta switched_at into future");
                tx.commit().await.expect("commit");
                Ok(())
            }
        })
        .expect("future meta switched_at");

    // Advance clock past the 24h rotation interval.
    clock.advance_ms(25 * 3_600_000);
    let maint = admin
        .try_run_maintenance_cycle(30, 16, Duration::ZERO, None)
        .expect("maintenance cycle");
    assert_eq!(
        maint.started_epoch,
        Some(3),
        "future meta switched_at must NOT postpone maintenance rotation on forced-period epoch"
    );
}

struct GateCreateKeyService {
    inner: Arc<TestKeyService>,
    gate: Arc<(Mutex<(bool, bool)>, Condvar)>,
}

impl KeyService for GateCreateKeyService {
    fn descriptor(&self) -> umbel_store_postgres::KeyServiceDescriptor {
        self.inner.descriptor()
    }
    fn create(&self, label: &str) -> Result<KeyHandle, umbel_store_postgres::KeyServiceError> {
        if label.starts_with("umbel-p-") {
            let (lock, cvar) = &*self.gate;
            let mut st = lock.lock().unwrap();
            if !st.0 {
                st.0 = true;
                cvar.notify_all();
                while !st.1 {
                    st = cvar.wait(st).unwrap();
                }
            }
        }
        self.inner.create(label)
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
fn round6_concurrent_ensure_epoch_key_for_same_new_epoch_and_period_succeeds() {
    let kr_cluster = PgCluster::start().expect("keyring cluster");
    let (kr_pool, kr_admin) = open_runtime_and_admin(&kr_cluster);
    migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("migrate keyring");

    let clock = Arc::new(TestClock::new(1_760_000_000_000));
    let inner_ks = Arc::new(TestKeyService::with_clock_and_delay(clock.clone(), 0));
    let gate = Arc::new((Mutex::new((false, false)), Condvar::new()));
    let gated_ks = Arc::new(GateCreateKeyService {
        inner: inner_ks.clone(),
        gate: gate.clone(),
    });
    let pg_kr = Arc::new(PostgresKeyring::new(kr_pool.clone(), gated_ks).with_clock(clock.clone()));
    let _ = pg_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("bootstrap");

    let schema = test_schema("r6-concurrent-alloc");

    // Thread A allocates epoch 77 on brand-new period 770 and pauses inside Phase 2 (`ks.create`)
    // after committing Phase 1's `'creating'` row and releasing the backend-wide `period` lock.
    let kr_a = pg_kr.clone();
    let s_a = schema.as_str().to_owned();
    let t_a = std::thread::spawn(move || kr_a.ensure_epoch_key("main", &s_a, 77, 770));

    // Wait until Thread A is inside `ks.create`.
    {
        let (lock, cvar) = &*gate;
        let mut st = lock.lock().unwrap();
        while !st.0 {
            st = cvar.wait(st).unwrap();
        }
    }

    // Launch Thread B for the EXACT same `(main, schema, 77, 770)` while Thread A is in Phase 2.
    let kr_b = pg_kr.clone();
    let s_b = schema.as_str().to_owned();
    let t_b = std::thread::spawn(move || kr_b.ensure_epoch_key("main", &s_b, 77, 770));

    // Wait deterministically via `pg_locks` until Thread B has passed the initial `epoch_keys`
    // lookup and is blocked waiting on the per-period advisory lock held by Thread A.
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    let mut observed_waiter = false;
    while std::time::Instant::now() < deadline {
        let waiting: i64 = kr_pool
            .runtime()
            .block_on({
                let inner = kr_pool.inner().clone();
                async move {
                    let c = inner.get().await.expect("conn");
                    let r = c
                        .query_one(
                            "SELECT count(*) FROM pg_catalog.pg_locks \
                             WHERE locktype = 'advisory' AND NOT granted",
                            &[],
                        )
                        .await
                        .expect("query pg_locks");
                    Ok(r.get(0))
                }
            })
            .expect("pg_locks");
        if waiting > 0 {
            observed_waiter = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(
        observed_waiter,
        "Thread B must be observed blocked on the per-period advisory lock before releasing Thread A"
    );

    // Release Thread A to finish Phase 2 and commit `epoch_keys(77, 770)`.
    {
        let (lock, cvar) = &*gate;
        let mut st = lock.lock().unwrap();
        st.1 = true;
        cvar.notify_all();
    }

    let key_a = t_a.join().expect("join A").expect("Thread A must succeed");
    let key_b = t_b
        .join()
        .expect("join B")
        .expect("Thread B must succeed and return Thread A's epoch key without Conflict");
    assert_eq!(
        key_a.as_bytes(),
        key_b.as_bytes(),
        "both concurrent callers must receive identical epoch keys"
    );

    // Also exercise concurrent `FreshNext` callers for the same new epoch 78.
    {
        let (lock, _) = &*gate;
        let mut st = lock.lock().unwrap();
        *st = (false, false);
    }
    let kr_c = pg_kr.clone();
    let s_c = schema.as_str().to_owned();
    let t_c = std::thread::spawn(move || {
        kr_c.ensure_epoch_key_in_allocation("main", &s_c, 78, PeriodAllocation::FreshNext)
    });
    {
        let (lock, cvar) = &*gate;
        let mut st = lock.lock().unwrap();
        while !st.0 {
            st = cvar.wait(st).unwrap();
        }
    }
    let kr_d = pg_kr.clone();
    let s_d = schema.as_str().to_owned();
    let t_d = std::thread::spawn(move || {
        kr_d.ensure_epoch_key_in_allocation("main", &s_d, 78, PeriodAllocation::FreshNext)
    });
    // Release Thread C immediately so both race through Phase 2 on distinct forced periods.
    {
        let (lock, cvar) = &*gate;
        let mut st = lock.lock().unwrap();
        st.1 = true;
        cvar.notify_all();
    }
    let (key_c, pid_c) = t_c
        .join()
        .expect("join C")
        .expect("FreshNext caller C must succeed");
    let (key_d, pid_d) = t_d
        .join()
        .expect("join D")
        .expect("FreshNext caller D must succeed without Conflict");
    assert_eq!(key_c.as_bytes(), key_d.as_bytes());
    assert_eq!(pid_c, pid_d);
    assert_eq!(
        pg_kr
            .resume_pending_destructions()
            .expect("no leaked periods"),
        0
    );
}

#[test]
fn round6_aborted_commit_cleanup_distinguishes_already_destroyed_from_contended() {
    let kr_cluster = PgCluster::start().expect("keyring cluster");
    let (kr_pool, kr_admin) = open_runtime_and_admin(&kr_cluster);
    migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("migrate keyring");

    let clock = Arc::new(TestClock::new(1_760_000_000_000));
    let ks = Arc::new(TestKeyService::with_clock_and_delay(clock.clone(), 0));
    let pg_kr = Arc::new(PostgresKeyring::new(kr_pool.clone(), ks.clone()).with_clock(clock));
    let _ = pg_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("bootstrap");

    let schema = test_schema("r6-abort-cleanup");

    // Case A: Another instance runs `resume_pending_destructions` between Phase 2 unlock and
    // lost-COMMIT `Aborted` cleanup, destroying the aborted period handle first. The caller must
    // NOT misreport `cleanup_failed: true` / `orphaned_handle: Some(...)`.
    pg_kr.inject_next_commit_fault(CommitFault::LostAckAfterAbort);
    let kr_reaper = pg_kr.clone();
    pg_kr.set_next_before_abort_cleanup(move || {
        let reaped = kr_reaper
            .resume_pending_destructions()
            .expect("concurrent reaper destroys aborted creating row");
        assert_eq!(reaped, 1);
    });
    let err_a = pg_kr
        .ensure_epoch_key_in_allocation_detailed(
            "main",
            schema.as_str(),
            21,
            PeriodAllocation::Exact(211),
        )
        .expect_err("LostAckAfterAbort must still return Err");
    assert!(
        !err_a.cleanup_failed && err_a.orphaned_handle.is_none(),
        "already-destroyed aborted handle must NOT be misreported as cleanup_failed: {err_a:?}"
    );

    // Case B: Another session holds the per-period advisory lock during `Aborted` cleanup
    // (genuine lock contention while the handle is NOT yet destroyed). The caller MUST still
    // report `cleanup_failed: true` and `orphaned_handle: Some(...)`.
    let (pk1, pk2) = advisory_lock_key(
        AdvisoryNamespace::RotationLease,
        "umbel_keyring:period_item:main:212",
    );
    let held_lock = Arc::new((Mutex::new((false, false)), Condvar::new()));
    let held_lock_bg = held_lock.clone();
    let pool_bg = kr_pool.clone();
    let bg_holder = Arc::new(Mutex::new(None::<std::thread::JoinHandle<()>>));
    let bg_holder_hook = bg_holder.clone();
    pg_kr.inject_next_commit_fault(CommitFault::LostAckAfterAbort);
    pg_kr.set_next_before_abort_cleanup(move || {
        let hl = held_lock_bg.clone();
        let pb = pool_bg.clone();
        let jh = std::thread::spawn(move || {
            let inner = pb.inner().clone();
            pb.runtime()
                .block_on(async move {
                    let c = inner.get().await.expect("holder conn");
                    c.query_one("SELECT pg_catalog.pg_advisory_lock($1, $2)", &[&pk1, &pk2])
                        .await
                        .expect("acquire contender lock");
                    {
                        let (m, cv) = &*hl;
                        let mut st = m.lock().unwrap();
                        st.0 = true;
                        cv.notify_all();
                        while !st.1 {
                            st = cv.wait(st).unwrap();
                        }
                    }
                    let _ = c
                        .query_one(
                            "SELECT pg_catalog.pg_advisory_unlock($1, $2)",
                            &[&pk1, &pk2],
                        )
                        .await;
                    Ok(())
                })
                .expect("holder block_on");
        });
        let (m, cv) = &*held_lock_bg;
        let mut st = m.lock().unwrap();
        while !st.0 {
            st = cv.wait(st).unwrap();
        }
        *bg_holder_hook.lock().unwrap() = Some(jh);
    });
    let err_b = pg_kr
        .ensure_epoch_key_in_allocation_detailed(
            "main",
            schema.as_str(),
            22,
            PeriodAllocation::Exact(212),
        )
        .expect_err("LostAckAfterAbort under contention must return Err");
    // Release contender lock and join background thread before asserting.
    {
        let (m, cv) = &*held_lock;
        let mut st = m.lock().unwrap();
        st.1 = true;
        cv.notify_all();
    }
    if let Some(jh) = bg_holder.lock().unwrap().take() {
        jh.join().expect("join contender");
    }
    assert!(
        err_b.cleanup_failed && err_b.orphaned_handle.is_some(),
        "genuinely contended undestroyed handle must report cleanup_failed=true: {err_b:?}"
    );
    assert_eq!(
        pg_kr
            .resume_pending_destructions()
            .expect("recovery destroys contended handle"),
        1
    );
}

// =============================================================================
// Round 7 targeted regression tests
// =============================================================================

struct ObserveRootCreateKeyService {
    inner: Arc<TestKeyService>,
    on_root_create: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl KeyService for ObserveRootCreateKeyService {
    fn descriptor(&self) -> umbel_store_postgres::KeyServiceDescriptor {
        self.inner.descriptor()
    }
    fn create(&self, label: &str) -> Result<KeyHandle, umbel_store_postgres::KeyServiceError> {
        if label.starts_with("umbel-root-")
            && let Some(cb) = self.on_root_create.lock().unwrap().take()
        {
            cb();
        }
        self.inner.create(label)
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
fn round7_root_alloc_intent_invisible_to_base_null_query_and_recovered_on_crash() {
    let kr_cluster = PgCluster::start().expect("keyring cluster");
    let (kr_pool, kr_admin) = open_runtime_and_admin(&kr_cluster);
    migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("migrate keyring");

    let clock = Arc::new(TestClock::new(1_760_000_000_000));
    let inner_ks = Arc::new(TestKeyService::with_clock_and_delay(clock.clone(), 0));
    let obs_ks = Arc::new(ObserveRootCreateKeyService {
        inner: inner_ks.clone(),
        on_root_create: Mutex::new(None),
    });
    let pg_kr = Arc::new(PostgresKeyring::new(kr_pool.clone(), obs_ks.clone()).with_clock(clock));
    let _ = pg_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("bootstrap");

    // During `rotate_root_key`, while the `'root_alloc'` intent is committed and `ks.create` is
    // running, the base-version recovery query (`WHERE destroyed_at IS NULL`) MUST see 0 rows so
    // an older instance in a rolling upgrade can never destroy the in-flight root key.
    let observed_null_rows = Arc::new(Mutex::new(None::<i64>));
    let observed_ref = observed_null_rows.clone();
    let pool_obs = kr_pool.clone();
    *obs_ks.on_root_create.lock().unwrap() = Some(Box::new(move || {
        let inner = pool_obs.inner().clone();
        let cnt: i64 = pool_obs
            .runtime()
            .block_on(async move {
                let mut c = inner.get().await.expect("conn");
                let tx = begin_read_tx(&mut c, &TxAccess::Rotation, false).await?;
                let r = tx
                    .query_one(
                        "SELECT count(*) FROM umbel_keyring.pending_key_destructions \
                         WHERE destroyed_at IS NULL",
                        &[],
                    )
                    .await
                    .expect("query base null rows");
                tx.commit().await.expect("commit");
                Ok(r.get(0))
            })
            .expect("count");
        *observed_ref.lock().unwrap() = Some(cnt);
    }));

    let (old_root, new_root) = pg_kr.rotate_root_key(&kr_admin).expect("rotate root");
    assert_ne!(old_root, new_root);
    assert_eq!(
        *observed_null_rows.lock().unwrap(),
        Some(0),
        "in-flight root_alloc intent must NOT appear in `WHERE destroyed_at IS NULL` (base rolling-upgrade safety)"
    );

    // A crashed `'root_alloc'` row stamped with sentinel `destroyed_at = -1` MUST still be
    // destroyed by `resume_pending_destructions` and updated to a non-negative `destroyed_at`.
    let crashed_root = inner_ks
        .create("umbel-root-crashed07")
        .expect("create crashed root");
    kr_cluster
        .run_sql_socket(
            kr_cluster.superuser(),
            kr_cluster.database(),
            &format!(
                "INSERT INTO umbel_keyring.pending_key_destructions \
                 (key_handle, kind, created_at, destroyed_at) \
                 VALUES ('{}', 'root_alloc', 100, -1);",
                crashed_root.as_str()
            ),
        )
        .expect("seed crashed root_alloc");
    assert_eq!(
        pg_kr
            .resume_pending_destructions()
            .expect("resume crashed root_alloc"),
        1
    );
    assert_eq!(
        inner_ks.state(&crashed_root).expect("state"),
        KeyState::Destroyed
    );
    assert_eq!(
        pg_kr
            .resume_pending_destructions()
            .expect("idempotent second resume"),
        0
    );
}

#[test]
fn round7_retirement_timestamps_sampled_after_head_lock_and_commit() {
    let content = PgCluster::start().expect("content cluster");
    let (content_pool, content_admin) = open_runtime_and_admin(&content);
    migrate_meta(&content_admin, content.runtime().user()).expect("migrate meta");

    let kr_cluster = PgCluster::start().expect("keyring cluster");
    let (kr_pool, kr_admin) = open_runtime_and_admin(&kr_cluster);
    migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("migrate keyring");

    let t0 = 1_760_000_000_000i64;
    let clock = Arc::new(TestClock::new(t0));
    let ks = Arc::new(TestKeyService::with_clock_and_delay(clock.clone(), 0));
    let pg_kr = Arc::new(PostgresKeyring::new(kr_pool, ks).with_clock(clock.clone()));
    let _ = pg_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("bootstrap");
    let keyring = Arc::new(Keyring::new(pg_kr.clone() as Arc<dyn KeyringBackend>));

    let schema = test_schema("r7-post-lock-ts");
    migrate_space(&content_admin, &schema, content.runtime().user(), "st-r7-2").expect("migrate");
    let admin = Arc::new(
        PgKeyAdmin::new(
            content_pool.clone(),
            Arc::clone(&keyring),
            "main",
            "r7-post-lock-ts",
            schema.clone(),
            24,
        )
        .with_clock(clock.clone()),
    );
    admin.initialize_epoch().expect("init ep 1");
    // Switch to epoch 2 without retiring epoch 1 yet.
    let ep2 = admin.begin_epoch_now().expect("begin ep 2");
    assert_eq!(ep2, 2);

    // Hold `<schema>.head FOR UPDATE` on a separate connection so `rotate_step` blocks waiting on
    // the head lock; advance the clock by 10 minutes before releasing the lock.
    let lock_gate = Arc::new((Mutex::new((false, false)), Condvar::new()));
    let lg_bg = lock_gate.clone();
    let pool_bg = content_pool.clone();
    let s_bg = schema.as_str().to_owned();
    let holder = std::thread::spawn(move || {
        let inner = pool_bg.inner().clone();
        pool_bg
            .runtime()
            .block_on(async move {
                let mut c = inner.get().await.expect("holder conn");
                let tx = begin_write_tx(&mut c, TxMode::Rotation).await?;
                let _ = tx
                    .query_one(
                        &format!("SELECT id FROM {s_bg}.head WHERE id = 1 FOR UPDATE"),
                        &[],
                    )
                    .await
                    .expect("lock head");
                {
                    let (m, cv) = &*lg_bg;
                    let mut st = m.lock().unwrap();
                    st.0 = true;
                    cv.notify_all();
                    while !st.1 {
                        st = cv.wait(st).unwrap();
                    }
                }
                tx.commit().await.expect("release head");
                Ok(())
            })
            .expect("holder");
    });
    {
        let (m, cv) = &*lock_gate;
        let mut st = m.lock().unwrap();
        while !st.0 {
            st = cv.wait(st).unwrap();
        }
    }

    let admin_bg = admin.clone();
    let rot_thread = std::thread::spawn(move || admin_bg.rotate_step(16));

    // Wait deterministically via `pg_locks` until `rotate_step` is blocked on `<schema>.head`.
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    let mut blocked = false;
    while std::time::Instant::now() < deadline {
        let waiting: i64 = content_pool
            .runtime()
            .block_on({
                let inner = content_pool.inner().clone();
                async move {
                    let c = inner.get().await.expect("conn");
                    let r = c
                        .query_one(
                            "SELECT count(*) FROM pg_catalog.pg_locks WHERE NOT granted",
                            &[],
                        )
                        .await
                        .expect("pg_locks");
                    Ok(r.get(0))
                }
            })
            .expect("pg_locks");
        if waiting > 0 {
            blocked = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(blocked, "rotate_step must block on head FOR UPDATE");

    // Advance the clock by 10 minutes while `rotate_step` is blocked, then release head lock.
    let delta_ms = 10 * 60_000i64;
    clock.advance_ms(delta_ms);
    {
        let (m, cv) = &*lock_gate;
        let mut st = m.lock().unwrap();
        st.1 = true;
        cv.notify_all();
    }
    holder.join().expect("join holder");
    let step = rot_thread
        .join()
        .expect("join rot")
        .expect("rotate_step succeeds");
    assert!(step.completed);

    let meta_retired: Option<i64> = content_pool
        .runtime()
        .block_on({
            let inner = content_pool.inner().clone();
            let s = schema.as_str().to_owned();
            async move {
                let mut c = inner.get().await.expect("conn");
                let tx = begin_write_tx(&mut c, TxMode::Rotation).await?;
                let r = tx
                    .query_one(
                        "SELECT retired_at FROM umbel_meta.epochs \
                         WHERE schema_name = $1 AND epoch = 1",
                        &[&s],
                    )
                    .await
                    .expect("select retired_at");
                tx.commit().await.expect("commit");
                Ok(r.get(0))
            }
        })
        .expect("meta retired");
    let kr_retired = pg_kr
        .list_epochs("main", schema.as_str())
        .expect("list_epochs")
        .into_iter()
        .find(|e| e.epoch == 1)
        .expect("ep 1")
        .retired_at;
    assert!(
        meta_retired.is_some_and(|ts| ts >= t0 + delta_ms),
        "meta retired_at must be sampled after head lock & rewrap (>= {}), got {:?}",
        t0 + delta_ms,
        meta_retired
    );
    assert!(
        kr_retired.is_some_and(|ts| ts >= t0 + delta_ms),
        "keyring retired_at must be sampled after content commit (>= {}), got {:?}",
        t0 + delta_ms,
        kr_retired
    );
}

struct GateWrapKeyService {
    inner: Arc<TestKeyService>,
    create_gate: Arc<(Mutex<(bool, bool)>, Condvar)>,
    target_wrap_handle: Mutex<Option<String>>,
    on_wrap: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl KeyService for GateWrapKeyService {
    fn descriptor(&self) -> umbel_store_postgres::KeyServiceDescriptor {
        self.inner.descriptor()
    }
    fn create(&self, label: &str) -> Result<KeyHandle, umbel_store_postgres::KeyServiceError> {
        if label.starts_with("umbel-p-") {
            let (m, cv) = &*self.create_gate;
            let mut st = m.lock().unwrap();
            if !st.0 {
                st.0 = true;
                cv.notify_all();
                while !st.1 {
                    st = cv.wait(st).unwrap();
                }
            }
        }
        self.inner.create(label)
    }
    fn wrap(
        &self,
        key: &KeyHandle,
        secret: &[u8; 32],
        aad: &[u8],
    ) -> Result<Vec<u8>, umbel_store_postgres::KeyServiceError> {
        let should_fire = self
            .target_wrap_handle
            .lock()
            .unwrap()
            .as_deref()
            .is_some_and(|h| h == key.as_str());
        if should_fire && let Some(cb) = self.on_wrap.lock().unwrap().take() {
            cb();
        }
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
fn round7_concurrent_active_period_and_fresh_next_same_epoch_succeeds() {
    let kr_cluster = PgCluster::start().expect("keyring cluster");
    let (kr_pool, kr_admin) = open_runtime_and_admin(&kr_cluster);
    migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("migrate keyring");

    let clock = Arc::new(TestClock::new(1_760_000_000_000));
    let inner_ks = Arc::new(TestKeyService::with_clock_and_delay(clock.clone(), 0));
    let create_gate = Arc::new((Mutex::new((true, true)), Condvar::new()));
    let wrap_ks = Arc::new(GateWrapKeyService {
        inner: inner_ks,
        create_gate: create_gate.clone(),
        target_wrap_handle: Mutex::new(None),
        on_wrap: Mutex::new(None),
    });
    let pg_kr = Arc::new(PostgresKeyring::new(kr_pool.clone(), wrap_ks.clone()).with_clock(clock));
    let _ = pg_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("bootstrap");

    let schema = test_schema("r7-active-vs-fresh");
    // Pre-create active period 880 via epoch 80 (gate starts open).
    let _ = pg_kr
        .ensure_epoch_key("main", schema.as_str(), 80, 880)
        .expect("seed active period 880");
    let p880_handle: String = kr_pool
        .runtime()
        .block_on({
            let inner = kr_pool.inner().clone();
            async move {
                let mut c = inner.get().await.expect("conn");
                let tx = begin_read_tx(&mut c, &TxAccess::Admin, false).await?;
                let r = tx
                    .query_one(
                        "SELECT key_handle FROM umbel_keyring.period_keys \
                         WHERE backend_id = 'main' AND period_id = 880",
                        &[],
                    )
                    .await
                    .expect("select p880");
                tx.commit().await.expect("commit");
                Ok(r.get(0))
            }
        })
        .expect("p880 handle");

    // Arm `create_gate` so Caller A (`FreshNext`) completes Phase 1 (releasing the backend-wide
    // `period` lock) and pauses in Phase 2 (`ks.create`) on its new forced period.
    *create_gate.0.lock().unwrap() = (false, false);
    let fresh_done = Arc::new((Mutex::new(false), Condvar::new()));
    let fresh_done_a = fresh_done.clone();
    let kr_a = pg_kr.clone();
    let s_a = schema.as_str().to_owned();
    let t_a = std::thread::spawn(move || {
        let res =
            kr_a.ensure_epoch_key_in_allocation("main", &s_a, 88, PeriodAllocation::FreshNext);
        let (m, cv) = &*fresh_done_a;
        *m.lock().unwrap() = true;
        cv.notify_all();
        res
    });
    // Wait until Caller A is paused inside Phase 2 (`ks.create`).
    {
        let (m, cv) = &*create_gate;
        let mut st = m.lock().unwrap();
        while !st.0 {
            st = cv.wait(st).unwrap();
        }
    }

    // Arm `on_wrap` for active period 880: when Caller B (`Exact(880)`) finishes its epoch_keys
    // recheck and enters `ks.wrap` right before `insert_epoch_alloc_in_tx`, release Caller A and
    // wait until Caller A commits `epoch_keys(88, forced_period)`. Caller B then hits the exact
    // unique-key conflict on the active-period insert branch.
    let cg_cb = create_gate.clone();
    let fd_cb = fresh_done.clone();
    *wrap_ks.target_wrap_handle.lock().unwrap() = Some(p880_handle);
    *wrap_ks.on_wrap.lock().unwrap() = Some(Box::new(move || {
        {
            let (m, cv) = &*cg_cb;
            let mut st = m.lock().unwrap();
            st.1 = true;
            cv.notify_all();
        }
        let (m, cv) = &*fd_cb;
        let mut done = m.lock().unwrap();
        while !*done {
            done = cv.wait(done).unwrap();
        }
    }));

    let (key_b, pid_b) = pg_kr
        .ensure_epoch_key_in_allocation("main", schema.as_str(), 88, PeriodAllocation::Exact(880))
        .expect("active-period caller losing PK race to FreshNext must reload winner's epoch key");
    let (key_a, pid_a) = t_a
        .join()
        .expect("join A")
        .expect("FreshNext caller A must succeed");
    assert_eq!(key_a.as_bytes(), key_b.as_bytes());
    assert_eq!(pid_a, pid_b);
}

#[test]
fn round8_clock_skew_replay_refuses_before_persisting_and_recovers_once_clock_catches_up() {
    let content = PgCluster::start().expect("content cluster");
    let (content_pool, content_admin) = open_runtime_and_admin(&content);
    migrate_meta(&content_admin, content.runtime().user()).expect("migrate meta");

    let kr_cluster = PgCluster::start().expect("keyring cluster");
    let (kr_pool, kr_admin) = open_runtime_and_admin(&kr_cluster);
    migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("migrate keyring");

    let t0 = 1_760_000_000_000i64;
    let clock = Arc::new(TestClock::new(t0));
    let ks = Arc::new(TestKeyService::with_clock_and_delay(clock.clone(), 0));
    let pg_kr = Arc::new(PostgresKeyring::new(kr_pool, ks).with_clock(clock.clone()));
    let _ = pg_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("bootstrap");
    let keyring = Arc::new(Keyring::new(pg_kr.clone() as Arc<dyn KeyringBackend>));

    let schema = test_schema("r8-clock-skew-replay");
    migrate_space(&content_admin, &schema, content.runtime().user(), "st-r8-1").expect("migrate");
    let admin = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "r8-clock-skew-replay",
        schema.clone(),
        24,
    )
    .with_clock(clock.clone());
    admin.initialize_epoch().expect("init ep 1");

    // Seed an unretired epoch 11 (`Current` in keyring) whose content-side retirement committed on
    // a slightly faster instance at `t0 + 5_000`, while this replaying instance is still at `t0`.
    let _ = pg_kr
        .ensure_epoch_key("main", schema.as_str(), 11, 1100)
        .expect("seed ep 11");
    pg_kr
        .mark_epoch_current("main", schema.as_str(), 11)
        .expect("mark ep 11 current");
    let future_meta_ts = t0 + 5_000;
    content_pool
        .runtime()
        .block_on({
            let inner = content_pool.inner().clone();
            let s = schema.as_str().to_owned();
            async move {
                let mut c = inner.get().await.expect("conn");
                let tx = begin_write_tx(&mut c, TxMode::Rotation).await?;
                tx.execute(
                    "INSERT INTO umbel_meta.epochs \
                     (schema_name, epoch, state, created_at, retired_at) \
                     VALUES ($1, 11, 'retired', $2, $3)",
                    &[&s, &t0, &future_meta_ts],
                )
                .await
                .expect("seed meta ep 11");
                tx.commit().await.expect("commit");
                Ok(())
            }
        })
        .expect("seed meta");

    // 1. Replaying while `now < meta_retired_at` must fail BEFORE persisting `Retired` into the
    //    keyring so a transient clock difference cannot permanently wedge maintenance.
    let skew_err = admin
        .try_run_maintenance_cycle(30, 16, Duration::ZERO, None)
        .expect_err("replay with now < meta_retired_at must refuse before persisting");
    assert!(matches!(skew_err, StoreError::Corrupt(_)));
    let kr_ep11_before = pg_kr
        .list_epochs("main", schema.as_str())
        .expect("list_epochs")
        .into_iter()
        .find(|e| e.epoch == 11)
        .expect("ep 11");
    assert_eq!(
        kr_ep11_before.retired_at, None,
        "keyring must NOT persist an earlier retired_at during transient clock skew"
    );

    // 2. Once this instance's clock passes `future_meta_ts`, retry succeeds cleanly and destroys
    //    epoch 11 after the recovery window elapses.
    clock.advance_ms(6_000);
    let maint = admin
        .try_run_maintenance_cycle(30, 16, Duration::ZERO, None)
        .expect("retry after clock catches up must succeed");
    assert!(!maint.destroyed_epochs.contains(&11));
    let kr_ep11_after = pg_kr
        .list_epochs("main", schema.as_str())
        .expect("list_epochs")
        .into_iter()
        .find(|e| e.epoch == 11)
        .expect("ep 11");
    assert_eq!(kr_ep11_after.retired_at, Some(t0 + 6_000));

    clock.advance_ms(31 * 86_400_000);
    let maint_destroy = admin
        .try_run_maintenance_cycle(30, 16, Duration::ZERO, None)
        .expect("destroy ep 11 after recovery window");
    assert!(maint_destroy.destroyed_epochs.contains(&11));
}
