//! Targeted regression tests for PR 1 Round 9 fixes:
//! 1. Legacy base-written retirement pair (`kr_ts < meta_ts`) recovers conservatively once both
//!    timestamps pass the recovery window, without wedging maintenance or shortening the window.
//! 2. `destroy_epoch` / maintenance rechecks `head.frozen` under `head FOR UPDATE` so a concurrent
//!    `freeze()` cannot be bypassed.
//! 3. `FilesKeyring::get_or_create_long_lived` preserves read access to an existing base-written v1
//!    key even when backfilling `long_lived_keys` would cross the 16 MiB `state.json` write cap.
//! 4. Forced rekey (`rekey_on_demand(true, ...)`) on a file-less `FilesKeyring` `PendingCreate`
//!    upgrades that epoch directly onto a fresh forced period without materializing an extra
//!    untracked key file.

use std::collections::HashSet;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use umbel_store::{DocumentStore, Expect, FreezeMark, KeyAdmin, StoreAdmin, StoreError};
use umbel_store_postgres::keyring::{
    DestroyEpochError, EpochAllocError, EpochAllocOutcome, PeriodAllocation,
};
use umbel_store_postgres::{
    AdvisoryNamespace, CommitFault, EpochEntryMeta, EpochKey, FilesKeyring, KeyHandle, KeyService,
    KeyServiceError, KeyState, Keyring, KeyringBackend, KeyringKind, NAMING_KEY, PgDocumentStore,
    PgKeyAdmin, PgSpaceAdmin, PgSpaceContext, PostgresKeyring, RootKeyInfo, TestClock,
    TestKeyService, TxAccess, TxMode, advisory_lock_key, begin_read_tx, begin_write_tx, encode_hex,
    host_key_name, migrate_keyring, migrate_meta, migrate_space,
};
use umbel_testkit_pg::PgCluster;
use zeroize::Zeroizing;

use crate::support::{open_runtime_and_admin, test_schema};

#[test]
fn round9_legacy_kr_preceding_meta_retired_at_retains_in_window_then_destroys() {
    let content = Arc::new(PgCluster::start().expect("content cluster"));
    let (content_pool, content_admin) = open_runtime_and_admin(&content);
    migrate_meta(&content_admin, content.runtime().user()).expect("migrate meta");

    let kr_cluster = PgCluster::start().expect("keyring cluster");
    let (kr_pool, kr_admin) = open_runtime_and_admin(&kr_cluster);
    migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("migrate keyring");

    let t0 = 1_760_000_000_000i64;
    let clock = Arc::new(TestClock::new(t0));
    let ks = Arc::new(TestKeyService::with_clock_and_delay(clock.clone(), 0));
    let pg_kr = Arc::new(PostgresKeyring::new(kr_pool.clone(), ks).with_clock(clock.clone()));
    let _ = pg_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("bootstrap");
    let keyring = Arc::new(Keyring::new(pg_kr.clone() as Arc<dyn KeyringBackend>));

    let schema = test_schema("r9-legacy-skew");
    migrate_space(&content_admin, &schema, content.runtime().user(), "st-r9-1").expect("migrate");
    let admin = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "r9-legacy-skew",
        schema.clone(),
        24,
    )
    .with_clock(clock.clone());
    admin.initialize_epoch().expect("init ep 1");
    let _ = admin
        .rekey_on_demand(true, 30, None)
        .expect("rotate to ep 2");

    // Simulate a legacy base-written crash replay where keyring `retired_at` is 5s earlier than
    // `umbel_meta.epochs.retired_at` (e.g. slower replaying clock on `main`).
    let skewed_kr_ts = t0 - 5_000;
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
                    &[&skewed_kr_ts, &s],
                )
                .await
                .expect("seed skewed kr retired_at");
                tx.commit().await.expect("commit");
                Ok(())
            }
        })
        .expect("seed skewed kr");

    // Inside recovery window (even when `kr_ts <= cutoff` at `t0 + 30d - 2s`, `meta_ts` is still
    // inside window!): must succeed cleanly WITHOUT returning `Corrupt` and WITHOUT destroying ep 1.
    clock.advance_ms(30 * 86_400_000 - 2_000);
    let maint_in_window = admin
        .try_run_maintenance_cycle(30, 16, Duration::ZERO, None)
        .expect("legacy kr_ts < meta_ts must NOT wedge maintenance with Corrupt");
    assert!(
        !maint_in_window.destroyed_epochs.contains(&1),
        "epoch 1 must be retained while meta_ts is still inside recovery window"
    );

    // Once BOTH `kr_ts <= cutoff` AND `meta_ts <= cutoff`, maintenance destroys epoch 1 cleanly.
    clock.advance_ms(10_000);
    let maint_after = admin
        .try_run_maintenance_cycle(30, 16, Duration::ZERO, None)
        .expect("maintenance destroys legacy skewed epoch once both timestamps pass cutoff");
    assert!(
        maint_after.destroyed_epochs.contains(&1),
        "epoch 1 must be destroyed once both timestamps age past cutoff: {maint_after:?}"
    );
}

fn start_pg_keyring_and_content(
    t0: i64,
) -> (
    Arc<PgCluster>,
    umbel_store_postgres::PgPool,
    umbel_store_postgres::PgAdminConnection,
    PgCluster,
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
    let pg_kr = Arc::new(PostgresKeyring::new(kr_pool, ks).with_clock(clock.clone()));
    let _ = pg_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("bootstrap");
    (
        content,
        content_pool,
        content_admin,
        kr_cluster,
        clock,
        pg_kr,
    )
}

#[test]
fn round9_destroy_epoch_refuses_frozen_space_under_head_lock() {
    let (content, content_pool, content_admin, _kr, clock, pg_kr) =
        start_pg_keyring_and_content(1_760_000_000_000);
    let keyring = Arc::new(Keyring::new(pg_kr.clone() as Arc<dyn KeyringBackend>));

    let schema = test_schema("r9-freeze-destroy");
    migrate_space(&content_admin, &schema, content.runtime().user(), "st-r9-2").expect("migrate");
    let key_admin = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "r9-freeze-destroy",
        schema.clone(),
        24,
    )
    .with_clock(clock);
    key_admin.initialize_epoch().expect("init ep 1");
    let _ = key_admin
        .rekey_on_demand(true, 30, None)
        .expect("rotate to ep 2");

    // Freeze the space via `StoreAdmin::freeze`.
    let space_ctx = PgSpaceContext::new(
        content_pool,
        Arc::clone(&keyring),
        "main",
        "r9-freeze-destroy",
        schema.clone(),
        24,
    );
    let store_admin = PgSpaceAdmin::new(space_ctx);
    store_admin
        .freeze(FreezeMark {
            move_id: "mv-r9-1".to_owned(),
            target_backend: "dest".to_owned(),
            frozen_at: "2026-12-03T00:00:00.000Z".to_owned(),
        })
        .expect("freeze space");

    // `destroy_epoch` MUST fail closed with `StoreError::Frozen` under `head FOR UPDATE` and leave
    // epoch 1's key intact in the keyring.
    let err = key_admin
        .destroy_epoch(1)
        .expect_err("destroy_epoch on frozen space must fail closed with Frozen");
    assert!(
        matches!(err, StoreError::Frozen),
        "expected StoreError::Frozen, got {err:?}"
    );
    assert!(
        pg_kr.load_epoch_key("main", schema.as_str(), 1).is_ok(),
        "frozen space epoch 1 key must NOT be destroyed"
    );
}

#[test]
fn round9_existing_v1_long_lived_key_readable_at_exact_16mib_state_json() {
    let tmp = tempfile::tempdir().expect("files tempdir");
    let clock = Arc::new(TestClock::new(1_760_000_000_000));
    let fk = FilesKeyring::open_with_clock(tmp.path(), clock).expect("open files");

    let expected_naming = fk
        .get_or_create_long_lived(NAMING_KEY)
        .expect("create naming key");

    // Simulate a legacy base-written v1 `state.json` (no `longLivedKeys` entry for `naming`)
    // sitting right below the 16 MiB write cap, so backfilling `long_lived_keys` crosses 16 MiB.
    let state_path = tmp.path().join("state.json");
    let mut st: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&state_path).expect("read")).expect("parse");
    st.as_object_mut().expect("obj").remove("longLivedKeys");

    let pad_schema = "us_r9_v1_16mib_padding_schema";
    let mut pad_idx = 10_000u64;
    let max_bytes = 16 * 1024 * 1024usize;
    loop {
        let cur_len = serde_json::to_vec_pretty(&st).expect("ser").len();
        if cur_len + 500 >= max_bytes {
            break;
        }
        let batch = ((max_bytes - cur_len - 500) / 400).clamp(1, 500) as u64;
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
    let base_s = "us_v1";
    st["epochs"].as_object_mut().expect("epochs").insert(
        format!("pad/{base_s}/{pad_idx}"),
        serde_json::json!({
            "backendId": "pad", "schemaName": base_s, "epoch": pad_idx, "periodId": 1,
            "state": "retired", "createdAt": 100, "switchedAt": 100, "retiredAt": 100
        }),
    );
    let pre_len = serde_json::to_vec_pretty(&st).expect("ser pre").len();
    let rem = max_bytes.saturating_sub(pre_len);
    let tune_s = format!("{base_s}{}", "x".repeat(rem / 2));
    st["epochs"]
        .as_object_mut()
        .expect("epochs")
        .remove(&format!("pad/{base_s}/{pad_idx}"));
    st["epochs"].as_object_mut().expect("epochs").insert(
        format!("pad/{tune_s}/{pad_idx}"),
        serde_json::json!({
            "backendId": "pad", "schemaName": tune_s, "epoch": pad_idx, "periodId": 1,
            "state": "retired", "createdAt": 100, "switchedAt": 100, "retiredAt": 100
        }),
    );
    let raw = serde_json::to_vec_pretty(&st).expect("ser exact");
    assert!(raw.len() <= max_bytes && raw.len() + 4 >= max_bytes);
    std::fs::write(&state_path, &raw).expect("write v1 state");
    #[cfg(unix)]
    std::fs::set_permissions(&state_path, std::fs::Permissions::from_mode(0o600)).expect("chmod");

    // Idempotent `store-init` calls `get_or_create_long_lived(NAMING_KEY)`: must return the
    // existing key bytes instead of failing with `StoreError::TooLarge`.
    let got = fk
        .get_or_create_long_lived(NAMING_KEY)
        .expect("existing v1 naming key must stay readable even when backfill exceeds 16 MiB");
    assert_eq!(*got, *expected_naming);
}

#[test]
fn round9_forced_rekey_fileless_pending_create_reports_only_written_epoch_on_head_fault() {
    let content = Arc::new(PgCluster::start().expect("content cluster"));
    let (content_pool, content_admin) = open_runtime_and_admin(&content);
    migrate_meta(&content_admin, content.runtime().user()).expect("migrate meta");

    let kr_dir = tempfile::tempdir().expect("files dir");
    let clock = Arc::new(TestClock::new(1_760_000_000_000));
    let fk = Arc::new(FilesKeyring::open_with_clock(kr_dir.path(), clock.clone()).expect("open"));
    let keyring = Arc::new(Keyring::new(fk.clone() as Arc<dyn KeyringBackend>));

    let schema = test_schema("r9-fileless-pending");
    migrate_space(&content_admin, &schema, content.runtime().user(), "st-r9-4").expect("migrate");
    let admin = PgKeyAdmin::new(
        content_pool,
        Arc::clone(&keyring),
        "main",
        "r9-fileless-pending",
        schema.clone(),
        24,
    )
    .with_clock(clock);
    assert_eq!(admin.initialize_epoch().expect("init ep 1"), 1);

    // Seed a `PendingCreate` entry for epoch 2 in `state.json` WITHOUT any `epoch-2.key` file on
    // disk (crash between Phase 1 `PendingCreate` save and Phase 2 key-file creation).
    let state_path = kr_dir.path().join("state.json");
    let mut st: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&state_path).expect("read")).expect("parse");
    st["epochs"][format!("main/{}/2", schema.as_str())] = serde_json::json!({
        "backendId": "main",
        "schemaName": schema.as_str(),
        "epoch": 2,
        "periodId": 42,
        "state": "pending_create",
        "createdAt": 1000,
        "switchedAt": null,
        "retiredAt": null
    });
    std::fs::write(&state_path, serde_json::to_vec_pretty(&st).expect("ser")).expect("write");
    #[cfg(unix)]
    std::fs::set_permissions(&state_path, std::fs::Permissions::from_mode(0o600)).expect("chmod");

    let ep2_path = kr_dir
        .path()
        .join(format!("epochs/main/{}/epoch-2.key", schema.as_str()));
    let ep3_path = kr_dir
        .path()
        .join(format!("epochs/main/{}/epoch-3.key", schema.as_str()));
    assert!(!ep2_path.exists());

    // Fail the content head-switch COMMIT so `rekey_on_demand` returns partial error.
    admin.inject_next_commit_fault(CommitFault::LostAckAfterAbort);
    let err = admin
        .rekey_on_demand(true, 30, None)
        .expect_err("head switch fault must return RekeySpaceError");

    // Only epoch 2 should have been written (upgraded onto a fresh forced period), NOT both
    // epoch 2 AND epoch 3, and `partial.allocated_epoch` MUST name epoch 2 accurately!
    assert_eq!(
        err.partial.allocated_epoch,
        Some(2),
        "forced rekey on file-less PendingCreate must upgrade epoch 2 directly instead of writing \
         both epoch 2 and epoch 3: {:?}",
        err.partial
    );
    assert!(ep2_path.exists(), "epoch 2 key file should exist");
    assert!(
        !ep3_path.exists(),
        "epoch 3 key file must NOT have been materialized alongside epoch 2"
    );
    let ep2_meta = fk
        .list_epochs("main", schema.as_str())
        .expect("list epochs")
        .into_iter()
        .find(|e| e.epoch == 2)
        .expect("ep 2");
    assert!(
        ep2_meta.period_id >= (1u64 << 60),
        "upgraded epoch 2 must carry a fresh forced period >= 2^60, got {}",
        ep2_meta.period_id
    );
}

// =============================================================================
// Round 10 targeted regression tests
// =============================================================================

fn pad_files_state_to_exact_16mib(state_path: &std::path::Path) {
    let mut st: serde_json::Value =
        serde_json::from_slice(&std::fs::read(state_path).expect("read")).expect("parse");
    let pad_schema = "us_r10_16mib_padding_schema";
    let mut pad_idx = 20_000u64;
    let max_bytes = 16 * 1024 * 1024usize;
    loop {
        let cur_len = serde_json::to_vec_pretty(&st).expect("ser").len();
        if cur_len + 500 >= max_bytes {
            break;
        }
        let batch = ((max_bytes - cur_len - 500) / 400).clamp(1, 500) as u64;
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
    let base_s = "us_r10";
    st["epochs"].as_object_mut().expect("epochs").insert(
        format!("pad/{base_s}/{pad_idx}"),
        serde_json::json!({
            "backendId": "pad", "schemaName": base_s, "epoch": pad_idx, "periodId": 1,
            "state": "retired", "createdAt": 100, "switchedAt": 100, "retiredAt": 100
        }),
    );
    let pre_len = serde_json::to_vec_pretty(&st).expect("ser pre").len();
    let rem = max_bytes.saturating_sub(pre_len);
    let tune_s = format!("{base_s}{}", "x".repeat(rem / 2));
    st["epochs"]
        .as_object_mut()
        .expect("epochs")
        .remove(&format!("pad/{base_s}/{pad_idx}"));
    st["epochs"].as_object_mut().expect("epochs").insert(
        format!("pad/{tune_s}/{pad_idx}"),
        serde_json::json!({
            "backendId": "pad", "schemaName": tune_s, "epoch": pad_idx, "periodId": 1,
            "state": "retired", "createdAt": 100, "switchedAt": 100, "retiredAt": 100
        }),
    );
    let raw = serde_json::to_vec_pretty(&st).expect("ser exact");
    assert!(raw.len() <= max_bytes && raw.len() + 4 >= max_bytes);
    std::fs::write(state_path, &raw).expect("write padded state");
    #[cfg(unix)]
    std::fs::set_permissions(state_path, std::fs::Permissions::from_mode(0o600)).expect("chmod");
}

#[test]
fn round10_files_mark_current_and_retired_succeed_at_exact_16mib_state_json() {
    let tmp = tempfile::tempdir().expect("files tempdir");
    let clock = Arc::new(TestClock::new(1_760_000_000_000));
    let fk = FilesKeyring::open_with_clock(tmp.path(), clock).expect("open files");

    let schema = test_schema("r10-16mib-marks");
    let _ = fk
        .ensure_epoch_key("main", schema.as_str(), 1, 1)
        .expect("seed ep 1");
    pad_files_state_to_exact_16mib(&tmp.path().join("state.json"));

    fk.mark_epoch_current("main", schema.as_str(), 1)
        .expect("mark_epoch_current must succeed at exact 16 MiB state.json");
    fk.mark_epoch_retired("main", schema.as_str(), 1)
        .expect("mark_epoch_retired must succeed at exact 16 MiB state.json");
}

#[test]
fn round10_copy_epoch_keys_too_large_writes_no_orphan_destination_file() {
    let tmp = tempfile::tempdir().expect("files tempdir");
    let clock = Arc::new(TestClock::new(1_760_000_000_000));
    let fk = FilesKeyring::open_with_clock(tmp.path(), clock).expect("open files");

    let src = test_schema("r10-copy-src");
    let dst = test_schema("r10-copy-dst");
    let _ = fk
        .ensure_epoch_key("main", src.as_str(), 1, 1)
        .expect("seed src ep 1");
    pad_files_state_to_exact_16mib(&tmp.path().join("state.json"));

    let err = fk
        .copy_epoch_keys("main", src.as_str(), dst.as_str(), &[1])
        .expect_err("copy_epoch_keys crossing 16 MiB must return TooLarge");
    assert!(
        matches!(err, StoreError::TooLarge(_)),
        "expected TooLarge, got {err:?}"
    );
    let dst_file = tmp
        .path()
        .join(format!("epochs/main/{}/epoch-1.key", dst.as_str()));
    assert!(
        !dst_file.exists(),
        "copy_epoch_keys must check MAX_STATE_JSON_BYTES before writing destination key file"
    );
}

type OnceHook = Box<dyn FnOnce() + Send>;
type MarkRetiredHook = Box<dyn FnOnce() -> Result<(), StoreError> + Send>;

struct HookKeyringBackend {
    inner: Arc<dyn KeyringBackend>,
    on_list_epochs: Mutex<Option<(usize, OnceHook)>>,
    list_calls: Mutex<usize>,
    on_mark_current: Mutex<Option<OnceHook>>,
    on_mark_retired: Mutex<Option<MarkRetiredHook>>,
}

impl HookKeyringBackend {
    fn new(inner: Arc<dyn KeyringBackend>) -> Arc<Self> {
        Arc::new(Self {
            inner,
            on_list_epochs: Mutex::new(None),
            list_calls: Mutex::new(0),
            on_mark_current: Mutex::new(None),
            on_mark_retired: Mutex::new(None),
        })
    }
}

impl KeyringBackend for HookKeyringBackend {
    fn kind(&self) -> KeyringKind {
        self.inner.kind()
    }
    fn import_long_lived(&self, name: &str, key: &[u8; 32]) -> Result<(), StoreError> {
        self.inner.import_long_lived(name, key)
    }
    fn import_extended_long_lived(
        &self,
        base: &str,
        bytes: &[u8],
        rm: Option<(
            &str,
            &str,
            Option<&umbel_store_postgres::StateAuthorityProof>,
        )>,
    ) -> Result<(), StoreError> {
        self.inner.import_extended_long_lived(base, bytes, rm)
    }
    fn get_or_create_extended_long_lived(
        &self,
        base: &str,
    ) -> Result<zeroize::Zeroizing<Vec<u8>>, StoreError> {
        self.inner.get_or_create_extended_long_lived(base)
    }
    fn load_extended_long_lived(
        &self,
        base: &str,
    ) -> Result<Option<zeroize::Zeroizing<Vec<u8>>>, StoreError> {
        self.inner.load_extended_long_lived(base)
    }
    fn generation(&self) -> Result<u64, StoreError> {
        self.inner.generation()
    }
    fn root_key_info(&self) -> Result<RootKeyInfo, StoreError> {
        self.inner.root_key_info()
    }
    fn load_epoch_key(&self, b: &str, s: &str, e: u64) -> Result<EpochKey, StoreError> {
        self.inner.load_epoch_key(b, s, e)
    }
    fn ensure_epoch_key(&self, b: &str, s: &str, e: u64, p: u64) -> Result<EpochKey, StoreError> {
        self.inner.ensure_epoch_key(b, s, e, p)
    }
    fn mark_epoch_current(&self, b: &str, s: &str, e: u64) -> Result<(), StoreError> {
        let res = self.inner.mark_epoch_current(b, s, e);
        if res.is_ok()
            && let Some(cb) = self.on_mark_current.lock().unwrap().take()
        {
            cb();
        }
        res
    }
    fn mark_epoch_retired(&self, b: &str, s: &str, e: u64) -> Result<(), StoreError> {
        self.inner.mark_epoch_retired(b, s, e)
    }
    fn mark_epoch_retired_at(&self, b: &str, s: &str, e: u64, ts: i64) -> Result<(), StoreError> {
        let res = self.inner.mark_epoch_retired_at(b, s, e, ts);
        if res.is_ok()
            && let Some(cb) = self.on_mark_retired.lock().unwrap().take()
        {
            cb()?;
        }
        res
    }
    fn destroy_epoch_key(&self, b: &str, s: &str, e: u64) -> Result<u64, StoreError> {
        self.inner.destroy_epoch_key(b, s, e)
    }
    fn destroy_epoch_key_detailed(
        &self,
        b: &str,
        s: &str,
        e: u64,
    ) -> Result<u64, DestroyEpochError> {
        self.inner.destroy_epoch_key_detailed(b, s, e)
    }
    fn resume_pending_destructions(&self) -> Result<usize, StoreError> {
        self.inner.resume_pending_destructions()
    }
    fn list_epochs(
        &self,
        backend_id: &str,
        schema_name: &str,
    ) -> Result<Vec<EpochEntryMeta>, StoreError> {
        let res = self.inner.list_epochs(backend_id, schema_name);
        let call_num = {
            let mut n = self.list_calls.lock().unwrap();
            *n += 1;
            *n
        };
        let mut slot = self.on_list_epochs.lock().unwrap();
        if let Some((target, _)) = slot.as_ref()
            && *target == call_num
            && let Some((_, cb)) = slot.take()
        {
            drop(slot);
            cb();
        }
        res
    }
    fn max_period_id(&self, backend_id: &str) -> Result<u64, StoreError> {
        self.inner.max_period_id(backend_id)
    }
    fn key_service_delay_days(&self) -> Option<u64> {
        self.inner.key_service_delay_days()
    }
    fn ensure_epoch_key_in_allocation(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        allocation: PeriodAllocation,
    ) -> Result<(EpochKey, u64), StoreError> {
        self.inner
            .ensure_epoch_key_in_allocation(backend_id, schema_name, epoch, allocation)
    }
    fn ensure_epoch_key_in_allocation_detailed(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        allocation: PeriodAllocation,
    ) -> Result<EpochAllocOutcome, EpochAllocError> {
        self.inner.ensure_epoch_key_in_allocation_detailed(
            backend_id,
            schema_name,
            epoch,
            allocation,
        )
    }
    fn list_all_live_epoch_keys(&self) -> Result<HashSet<(String, String, u64)>, StoreError> {
        self.inner.list_all_live_epoch_keys()
    }
    fn get_or_create_long_lived(&self, name: &str) -> Result<Zeroizing<[u8; 32]>, StoreError> {
        self.inner.get_or_create_long_lived(name)
    }
    fn load_long_lived(&self, name: &str) -> Result<Option<Zeroizing<[u8; 32]>>, StoreError> {
        self.inner.load_long_lived(name)
    }
    fn record_backup_verified(&self, verified_at_ms: i64) -> Result<(), StoreError> {
        self.inner.record_backup_verified(verified_at_ms)
    }
    fn copy_epoch_keys(
        &self,
        backend_id: &str,
        src_schema: &str,
        dst_schema: &str,
        epochs: &[u64],
    ) -> Result<(), StoreError> {
        self.inner
            .copy_epoch_keys(backend_id, src_schema, dst_schema, epochs)
    }
}

#[test]
fn round10_rekey_on_demand_freeze_refusal_during_destroy_not_uncertain() {
    let (content, content_pool, content_admin, _kr, clock, pg_kr) =
        start_pg_keyring_and_content(1_760_000_000_000);
    let hook_kr = HookKeyringBackend::new(pg_kr.clone() as Arc<dyn KeyringBackend>);
    let keyring = Arc::new(Keyring::new(hook_kr.clone() as Arc<dyn KeyringBackend>));

    let schema = test_schema("r10-freeze-uncertain");
    migrate_space(
        &content_admin,
        &schema,
        content.runtime().user(),
        "st-r10-3",
    )
    .expect("migrate");
    let key_admin = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "r10-freeze-uncertain",
        schema.clone(),
        24,
    )
    .with_clock(clock.clone());
    key_admin.initialize_epoch().expect("init ep 1");
    let _ = key_admin
        .rekey_on_demand(true, 30, None)
        .expect("rotate to ep 2");

    // Advance past 30-day recovery window so epoch 1 is due in pre-rotation destruction.
    clock.advance_ms(31 * 86_400_000);
    let space_admin = Arc::new(PgSpaceAdmin::new(PgSpaceContext::new(
        content_pool,
        Arc::clone(&keyring),
        "main",
        "r10-freeze-uncertain",
        schema.clone(),
        24,
    )));
    // Reset counter and freeze on the 3rd `list_epochs` call inside `rekey_on_demand`
    // (1: reconcile, 2: verified_due_retired_epochs_on, 3: reconcile inside destroy_epoch_locked,
    //  4: existence check inside destroy_epoch_locked right before lock_head).
    *hook_kr.list_calls.lock().unwrap() = 0;
    let sa_cb = space_admin.clone();
    *hook_kr.on_list_epochs.lock().unwrap() = Some((
        4,
        Box::new(move || {
            sa_cb
                .freeze(FreezeMark {
                    move_id: "mv-r10-freeze".to_owned(),
                    target_backend: "dest".to_owned(),
                    frozen_at: "2026-12-03T00:00:00.000Z".to_owned(),
                })
                .expect("freeze right before destroy lock_head");
        }),
    ));

    let err = key_admin
        .rekey_on_demand(false, 30, None)
        .expect_err("rekey_on_demand must fail with Frozen");
    assert!(
        matches!(err.error, StoreError::Frozen),
        "expected StoreError::Frozen, got {:?}",
        err.error
    );
    assert!(
        err.partial.uncertain_destroyed_epochs.is_empty(),
        "Frozen refusal before destruction intent must NOT populate uncertain_destroyed_epochs: {:?}",
        err.partial
    );
    assert!(pg_kr.load_epoch_key("main", schema.as_str(), 1).is_ok());
}

#[test]
fn round10_rekey_on_demand_refreshes_live_epochs_when_second_batch_fails_before_commit() {
    let (content, content_pool, content_admin, _kr, clock, pg_kr) =
        start_pg_keyring_and_content(1_760_000_000_000);
    let hook_kr = HookKeyringBackend::new(pg_kr.clone() as Arc<dyn KeyringBackend>);
    let keyring = Arc::new(Keyring::new(hook_kr.clone() as Arc<dyn KeyringBackend>));

    let schema = test_schema("r10-stale-live");
    migrate_space(
        &content_admin,
        &schema,
        content.runtime().user(),
        "st-r10-4",
    )
    .expect("migrate");
    let ctx = PgSpaceContext::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "r10-stale-live",
        schema.clone(),
        24,
    );
    let key_admin = PgKeyAdmin::new(
        content_pool,
        Arc::clone(&keyring),
        "main",
        "r10-stale-live",
        schema,
        24,
    )
    .with_clock(clock);
    let docs = PgDocumentStore::new(ctx.clone());
    let space_admin = Arc::new(PgSpaceAdmin::new(ctx));

    // Epoch 1 has 0 rows; switch to epoch 2 and insert 270 docs (> MAX_ROTATE_BATCH=256); switch
    // to epoch 3 so `head.live_epochs == [1, 2, 3]`.
    key_admin.initialize_epoch().expect("init ep 1");
    assert_eq!(key_admin.begin_epoch_now().expect("begin ep 2"), 2);
    for i in 0..270 {
        let mut d = umbel_store::conformance::samples::document(
            &format!("doc/{i}"),
            &["space"],
            "payload",
            &format!("tr-{i}"),
        );
        d.space = "r10-stale-live".to_owned();
        d.envelope.space = "r10-stale-live".to_owned();
        docs.put_document(d, Expect::Any).expect("put doc on ep 2");
    }
    assert_eq!(key_admin.begin_epoch_now().expect("begin ep 3"), 3);

    // Batch 1 rewraps 256 rows of ep 2 and retires empty ep 1 -> `mark_epoch_retired_at(ep 1)`
    // runs AFTER batch 1 commits and BEFORE batch 2 starts. Freeze the space right there so batch 2
    // fails BEFORE commit with `StoreError::Frozen`.
    let sa_cb = space_admin.clone();
    *hook_kr.on_mark_retired.lock().unwrap() = Some(Box::new(move || {
        sa_cb
            .freeze(FreezeMark {
                move_id: "mv-r10-batch2".to_owned(),
                target_backend: "dest".to_owned(),
                frozen_at: "2026-12-03T00:00:00.000Z".to_owned(),
            })
            .expect("freeze between batch 1 and batch 2");
        Ok(())
    }));

    let err = key_admin
        .rekey_on_demand(false, 30, None)
        .expect_err("batch 2 must fail with Frozen");
    assert!(
        matches!(err.error, StoreError::Frozen),
        "expected Frozen, got {:?}",
        err.error
    );
    assert_eq!(err.partial.batches_run, 1);
    assert_eq!(
        err.partial.live_epochs,
        vec![2, 3],
        "partial.live_epochs must reflect epoch 1 retired in batch 1, not stale [1, 2, 3]: {:?}",
        err.partial
    );
}

// =============================================================================
// Round 11 targeted regression tests
// =============================================================================

#[test]
fn round11_oversized_v1_pending_create_promotion_succeeds() {
    let tmp = tempfile::tempdir().expect("files tempdir");
    let clock = Arc::new(TestClock::new(1_760_000_000_000));
    let fk = FilesKeyring::open_with_clock(tmp.path(), clock).expect("open files");

    let schema = test_schema("r11-oversized-pending");
    let _ = fk
        .ensure_epoch_key("main", schema.as_str(), 1, 1)
        .expect("seed ep 1");

    // Pre-publish epoch-2.key and record a `pending_create` entry in an oversized (>16 MiB)
    // base-written v1 `state.json`.
    let pre_bytes = [0x42u8; 32];
    let ep2_path = tmp
        .path()
        .join(format!("epochs/main/{}/epoch-2.key", schema.as_str()));
    std::fs::write(&ep2_path, pre_bytes).expect("write ep 2");
    #[cfg(unix)]
    std::fs::set_permissions(&ep2_path, std::fs::Permissions::from_mode(0o600)).expect("chmod");

    let state_path = tmp.path().join("state.json");
    pad_files_state_to_exact_16mib(&state_path);
    // Append the `pending_create` entry + extra padding so `state.json` is strictly > 16 MiB.
    let mut st: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&state_path).expect("read")).expect("parse");
    st["epochs"][format!("main/{}/2", schema.as_str())] = serde_json::json!({
        "backendId": "main",
        "schemaName": schema.as_str(),
        "epoch": 2,
        "periodId": 2,
        "state": "pending_create",
        "createdAt": 1000,
        "switchedAt": null,
        "retiredAt": null
    });
    for extra in 90_000u64..90_010u64 {
        st["epochs"][format!("pad/us_r11_over/{extra}")] = serde_json::json!({
            "backendId": "pad", "schemaName": "us_r11_over", "epoch": extra, "periodId": 1,
            "state": "retired", "createdAt": 100, "switchedAt": 100, "retiredAt": 100
        });
    }
    let raw = serde_json::to_vec_pretty(&st).expect("ser");
    assert!(raw.len() > 16 * 1024 * 1024);
    std::fs::write(&state_path, &raw).expect("write oversized state");
    #[cfg(unix)]
    std::fs::set_permissions(&state_path, std::fs::Permissions::from_mode(0o600)).expect("chmod");

    let key = fk.ensure_epoch_key("main", schema.as_str(), 2, 2).expect(
        "promoting already-published PendingCreate on oversized v1 state.json must succeed",
    );
    assert_eq!(key.as_bytes(), &pre_bytes);
}

#[test]
fn round11_new_long_lived_key_too_large_writes_no_file_and_existing_v1_bumps_generation() {
    let tmp = tempfile::tempdir().expect("files tempdir");
    let clock = Arc::new(TestClock::new(1_760_000_000_000));
    let fk = FilesKeyring::open_with_clock(tmp.path(), clock).expect("open files");

    let expected_naming = fk
        .get_or_create_long_lived(NAMING_KEY)
        .expect("create naming");

    // Simulate legacy base-written v1 state.json at exact 16 MiB without `longLivedKeys`.
    let state_path = tmp.path().join("state.json");
    let mut st: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&state_path).expect("read")).expect("parse");
    st.as_object_mut().expect("obj").remove("longLivedKeys");
    std::fs::write(&state_path, serde_json::to_vec_pretty(&st).expect("ser")).expect("write");
    #[cfg(unix)]
    std::fs::set_permissions(&state_path, std::fs::Permissions::from_mode(0o600)).expect("chmod");
    pad_files_state_to_exact_16mib(&state_path);

    // Part A: brand-new long-lived key crossing 16 MiB must fail with TooLarge BEFORE creating
    // any key file in `long_lived/`.
    let new_host = host_key_name("r11overcap");
    let new_leaf = format!("{}.key", encode_hex(new_host.as_bytes()));
    let new_path = tmp.path().join("long_lived").join(&new_leaf);
    let err = fk
        .get_or_create_long_lived(&new_host)
        .expect_err("brand-new long-lived key exceeding 16 MiB must fail with TooLarge");
    assert!(
        matches!(err, StoreError::TooLarge(_)),
        "expected TooLarge, got {err:?}"
    );
    assert!(
        !new_path.exists(),
        "brand-new long-lived key file must NOT be written when state.json would exceed 16 MiB"
    );

    // Part B: existing base-written v1 key (`naming`) must remain readable AND durably bump
    // `generation` when backfilled into `longLivedKeys`.
    let gen_before = fk.generation().expect("gen before");
    let got = fk
        .get_or_create_long_lived(NAMING_KEY)
        .expect("existing v1 naming key must succeed");
    assert_eq!(*got, *expected_naming);
    let gen_after = fk.generation().expect("gen after");
    assert!(
        gen_after > gen_before,
        "backfilling existing v1 key must durably bump generation ({gen_before} -> {gen_after})"
    );
}

struct FailOldRootPostCommitKeyService {
    inner: Arc<TestKeyService>,
    fail_handle: Mutex<Option<String>>,
}

impl KeyService for FailOldRootPostCommitKeyService {
    fn descriptor(&self) -> umbel_store_postgres::KeyServiceDescriptor {
        self.inner.descriptor()
    }
    fn create(&self, label: &str) -> Result<KeyHandle, KeyServiceError> {
        self.inner.create(label)
    }
    fn wrap(
        &self,
        key: &KeyHandle,
        secret: &[u8; 32],
        aad: &[u8],
    ) -> Result<Vec<u8>, KeyServiceError> {
        self.inner.wrap(key, secret, aad)
    }
    fn unwrap(
        &self,
        key: &KeyHandle,
        wrapped: &[u8],
        aad: &[u8],
    ) -> Result<Zeroizing<[u8; 32]>, KeyServiceError> {
        self.inner.unwrap(key, wrapped, aad)
    }
    fn destroy(&self, key: &KeyHandle) -> Result<umbel_store_postgres::Destroyed, KeyServiceError> {
        if self
            .fail_handle
            .lock()
            .unwrap()
            .as_deref()
            .is_some_and(|h| h == key.as_str())
        {
            return Err(KeyServiceError::Unavailable("hsm offline".to_owned()));
        }
        self.inner.destroy(key)
    }
    fn state(&self, key: &KeyHandle) -> Result<KeyState, KeyServiceError> {
        if self
            .fail_handle
            .lock()
            .unwrap()
            .as_deref()
            .is_some_and(|h| h == key.as_str())
        {
            return Err(KeyServiceError::Unavailable("hsm offline".to_owned()));
        }
        self.inner.state(key)
    }
}

#[test]
fn round11_root_rotate_post_commit_unobservable_old_root_reports_unknown_state() {
    let kr_cluster = PgCluster::start().expect("keyring cluster");
    let (kr_pool, kr_admin) = open_runtime_and_admin(&kr_cluster);
    migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("migrate keyring");

    let clock = Arc::new(TestClock::new(1_760_000_000_000));
    let inner_ks = Arc::new(TestKeyService::with_clock_and_delay(clock.clone(), 0));
    let fail_ks = Arc::new(FailOldRootPostCommitKeyService {
        inner: inner_ks.clone(),
        fail_handle: Mutex::new(None),
    });
    let pg_kr = Arc::new(PostgresKeyring::new(kr_pool, fail_ks.clone()).with_clock(clock));
    let _ = pg_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("bootstrap");

    let old_root = pg_kr
        .root_key_info()
        .expect("root info")
        .handle
        .expect("root handle");

    // 1. Post-commit `ks.destroy` AND `ks.state` fail for `old_root`: must preserve the confirmed
    //    DB commit and report `previous_state: None` (unknown), NEVER `Some(KeyState::Active)`.
    *fail_ks.fail_handle.lock().unwrap() = Some(old_root.as_str().to_owned());
    let err = pg_kr
        .rotate_root_key_with_partial(&kr_admin)
        .expect_err("post-commit destroy outage must return RootRotatePartialError");
    let report = err
        .committed
        .expect("PostgreSQL root-rotation commit must be preserved");
    assert_eq!(report.previous_handle, old_root);
    assert_eq!(
        report.previous_state, None,
        "unobservable old root post-commit must report None (unknown), not Some(Active)"
    );

    // 2. Restore HSM access, resume pending destruction, and verify normal root rotation reports
    //    `Some(KeyState::Destroyed)`.
    *fail_ks.fail_handle.lock().unwrap() = None;
    assert_eq!(
        pg_kr
            .resume_pending_destructions()
            .expect("resume pending old root"),
        1
    );
    let ok_report = pg_kr
        .rotate_root_key_with_partial(&kr_admin)
        .expect("subsequent root rotation succeeds");
    assert_eq!(ok_report.previous_state, Some(KeyState::Destroyed));
}

// =============================================================================
// Round 12 targeted regression tests
// =============================================================================

#[test]
fn round12_crashed_creating_period_reservation_can_be_retried_for_exact_period() {
    let kr_cluster = PgCluster::start().expect("keyring cluster");
    let (kr_pool, kr_admin) = open_runtime_and_admin(&kr_cluster);
    migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("migrate keyring");

    let clock = Arc::new(TestClock::new(1_760_000_000_000));
    let ks = Arc::new(TestKeyService::with_clock_and_delay(clock.clone(), 0));
    let pg_kr = Arc::new(PostgresKeyring::new(kr_pool, ks).with_clock(clock));
    let _ = pg_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("bootstrap");

    let schema = test_schema("r12-retry-creating");
    // Simulate a crash right after committing the `'creating'` reservation for period 555 and
    // BEFORE `ks.create` ran (handle absent in HSM).
    kr_cluster
        .run_sql_socket(
            kr_cluster.superuser(),
            kr_cluster.database(),
            "INSERT INTO umbel_keyring.period_keys \
             (backend_id, period_id, key_handle, state, created_at) \
             VALUES ('main', 555, 'umbel-p-main-555-deadbeef00000001', 'creating', 100);",
        )
        .expect("seed crashed creating reservation");

    assert_eq!(
        pg_kr
            .resume_pending_destructions()
            .expect("resume crashed creating reservation"),
        1
    );
    // Retrying exact period 555 MUST succeed because period 555 was never activated.
    let key = pg_kr
        .ensure_epoch_key("main", schema.as_str(), 55, 555)
        .expect("exact period 555 must be retryable after recovering never-activated creating row");
    let loaded = pg_kr
        .load_epoch_key("main", schema.as_str(), 55)
        .expect("load epoch 55");
    assert_eq!(key.as_bytes(), loaded.as_bytes());
}

#[test]
fn round12_aborted_commit_delayed_destroying_not_reported_as_cleanup_failed() {
    let kr_cluster = PgCluster::start().expect("keyring cluster");
    let (kr_pool, kr_admin) = open_runtime_and_admin(&kr_cluster);
    migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("migrate keyring");

    let clock = Arc::new(TestClock::new(1_760_000_000_000));
    // 7-day delayed destruction: `ks.destroy` accepts deletion and returns `KeyState::Destroying`.
    let ks = Arc::new(TestKeyService::with_clock_and_delay(clock.clone(), 7));
    let pg_kr = Arc::new(PostgresKeyring::new(kr_pool, ks).with_clock(clock.clone()));
    let _ = pg_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("bootstrap");

    let schema = test_schema("r12-delayed-abort");
    pg_kr.inject_next_commit_fault(CommitFault::LostAckAfterAbort);
    let err = pg_kr
        .ensure_epoch_key_in_allocation_detailed(
            "main",
            schema.as_str(),
            66,
            PeriodAllocation::Exact(666),
        )
        .expect_err("LostAckAfterAbort must return Err");
    assert!(
        !err.cleanup_failed && err.orphaned_handle.is_none(),
        "accepted DelayedDestroying on Aborted commit must NOT set cleanup_failed/orphaned_handle: {err:?}"
    );

    // Once the 7-day delay elapses, `resume_pending_destructions` completes deletion and removes
    // the never-activated reservation so period 666 can be allocated cleanly.
    clock.advance_ms(8 * 86_400_000);
    assert_eq!(
        pg_kr
            .resume_pending_destructions()
            .expect("finish delayed creating destruction"),
        1
    );
    let _ = pg_kr
        .ensure_epoch_key("main", schema.as_str(), 66, 666)
        .expect("exact period 666 succeeds after delayed creating cleanup finishes");
}

#[test]
fn round12_rekey_on_demand_final_batch_committed_with_dead_lease_reports_updated_live_epochs() {
    let content = Arc::new(PgCluster::start().expect("content cluster"));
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
    let hook_kr = HookKeyringBackend::new(pg_kr.clone() as Arc<dyn KeyringBackend>);
    let keyring = Arc::new(Keyring::new(hook_kr.clone() as Arc<dyn KeyringBackend>));

    let schema = test_schema("r12-dead-lease-live");
    migrate_space(
        &content_admin,
        &schema,
        content.runtime().user(),
        "st-r12-3",
    )
    .expect("migrate");
    let key_admin = PgKeyAdmin::new(
        content_pool,
        Arc::clone(&keyring),
        "main",
        "r12-dead-lease-live",
        schema,
        24,
    )
    .with_clock(clock);
    key_admin.initialize_epoch().expect("init ep 1");
    assert_eq!(key_admin.begin_epoch_now().expect("begin ep 2"), 2);

    // After the final batch commits (`live_epochs` updated from `[1, 2]` to `[2]`), kill the
    // content lease connection and fail `mark_epoch_retired_at` so `read_head_on(lease.conn())`
    // fails on the error path.
    let content_killer = Arc::clone(&content);
    *hook_kr.on_mark_retired.lock().unwrap() = Some(Box::new(move || {
        content_killer
            .run_sql_socket(
                content_killer.superuser(),
                content_killer.database(),
                "SELECT pg_catalog.pg_terminate_backend(pid) \
                 FROM pg_catalog.pg_locks \
                 WHERE locktype = 'advisory' AND granted AND pid <> pg_catalog.pg_backend_pid();",
            )
            .expect("terminate lease connection");
        Err(StoreError::Unavailable { retryable: true })
    }));

    let err = key_admin
        .rekey_on_demand(false, 30, None)
        .expect_err("post-commit keyring error must return RekeySpaceError");
    assert!(
        err.partial.completed,
        "final batch committed completed=true"
    );
    assert_eq!(
        err.partial.live_epochs,
        vec![2],
        "committed final batch with dead lease connection must report updated live_epochs [2], not stale [1, 2]: {:?}",
        err.partial
    );
}

// =============================================================================
// Round 13 targeted regression tests
// =============================================================================

#[test]
fn round13_rekey_on_demand_successful_final_batch_then_dead_lease_reports_updated_live_epochs() {
    let (content, content_pool, content_admin, _kr, clock, pg_kr) =
        start_pg_keyring_and_content(1_760_000_000_000);
    let hook_kr = HookKeyringBackend::new(pg_kr.clone() as Arc<dyn KeyringBackend>);
    let keyring = Arc::new(Keyring::new(hook_kr.clone() as Arc<dyn KeyringBackend>));

    let schema = test_schema("r13-ok-dead-lease");
    migrate_space(
        &content_admin,
        &schema,
        content.runtime().user(),
        "st-r13-1",
    )
    .expect("migrate");
    let key_admin = PgKeyAdmin::new(
        content_pool,
        Arc::clone(&keyring),
        "main",
        "r13-ok-dead-lease",
        schema,
        24,
    )
    .with_clock(clock);
    key_admin.initialize_epoch().expect("init ep 1");
    assert_eq!(key_admin.begin_epoch_now().expect("begin ep 2"), 2);

    // Final batch AND keyring retirement both succeed, but the content lease drops right before
    // `read_head_on(lease.conn())` after the batch loop.
    let content_killer = Arc::clone(&content);
    *hook_kr.on_mark_retired.lock().unwrap() = Some(Box::new(move || {
        content_killer
            .run_sql_socket(
                content_killer.superuser(),
                content_killer.database(),
                "SELECT pg_catalog.pg_terminate_backend(pid) \
                 FROM pg_catalog.pg_locks \
                 WHERE locktype = 'advisory' AND granted AND pid <> pg_catalog.pg_backend_pid();",
            )
            .expect("terminate lease connection");
        Ok(())
    }));

    let err = key_admin
        .rekey_on_demand(false, 30, None)
        .expect_err("dead lease after successful final batch must fail on post-loop read_head");
    assert!(err.partial.completed);
    assert_eq!(
        err.partial.live_epochs,
        vec![2],
        "successful final batch followed by dead lease must report updated live_epochs [2], not stale [1, 2]: {:?}",
        err.partial
    );
}

#[test]
fn round13_aborted_commit_contended_after_hsm_destroy_not_reported_as_cleanup_failed() {
    use std::sync::Condvar;

    let kr_cluster = PgCluster::start().expect("keyring cluster");
    let (kr_pool, kr_admin) = open_runtime_and_admin(&kr_cluster);
    migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("migrate keyring");

    let clock = Arc::new(TestClock::new(1_760_000_000_000));
    let ks = Arc::new(TestKeyService::with_clock_and_delay(clock.clone(), 0));
    let pg_kr = Arc::new(PostgresKeyring::new(kr_pool.clone(), ks.clone()).with_clock(clock));
    let _ = pg_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("bootstrap");

    let schema = test_schema("r13-contended-destroyed");
    let (pk1, pk2) = advisory_lock_key(
        AdvisoryNamespace::RotationLease,
        "umbel_keyring:period_item:main:213",
    );
    let held_lock = Arc::new((Mutex::new((false, false)), Condvar::new()));
    let held_bg = held_lock.clone();
    let pool_bg = kr_pool.clone();
    let ks_cb = ks.clone();
    let bg_holder = Arc::new(Mutex::new(None::<std::thread::JoinHandle<()>>));
    let bg_holder_cb = bg_holder.clone();

    pg_kr.inject_next_commit_fault(CommitFault::LostAckAfterAbort);
    pg_kr.set_next_before_abort_cleanup(move || {
        // Simulate another instance that already destroyed the HSM handle and still holds
        // `period_item(213)` while finalizing the DB row deletion.
        let handle_raw: String = pool_bg
            .runtime()
            .block_on({
                let inner = pool_bg.inner().clone();
                async move {
                    let mut c = inner.get().await.expect("conn");
                    let tx = begin_read_tx(&mut c, &TxAccess::Admin, false).await?;
                    let r = tx
                        .query_one(
                            "SELECT key_handle FROM umbel_keyring.period_keys \
                             WHERE backend_id = 'main' AND period_id = 213",
                            &[],
                        )
                        .await
                        .expect("select p213");
                    tx.commit().await.expect("commit");
                    Ok(r.get(0))
                }
            })
            .expect("handle 213");
        ks_cb
            .destroy(&KeyHandle::parse(&handle_raw).expect("parse h"))
            .expect("peer destroys HSM handle");

        let hl = held_bg.clone();
        let pb = pool_bg.clone();
        let jh = std::thread::spawn(move || {
            let inner = pb.inner().clone();
            pb.runtime()
                .block_on(async move {
                    let c = inner.get().await.expect("holder conn");
                    c.query_one("SELECT pg_catalog.pg_advisory_lock($1, $2)", &[&pk1, &pk2])
                        .await
                        .expect("acquire peer lock");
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
                .expect("holder");
        });
        let (m, cv) = &*held_bg;
        let mut st = m.lock().unwrap();
        while !st.0 {
            st = cv.wait(st).unwrap();
        }
        *bg_holder_cb.lock().unwrap() = Some(jh);
    });

    let err = pg_kr
        .ensure_epoch_key_in_allocation_detailed(
            "main",
            schema.as_str(),
            23,
            PeriodAllocation::Exact(213),
        )
        .expect_err("LostAckAfterAbort must return Err");
    {
        let (m, cv) = &*held_lock;
        let mut st = m.lock().unwrap();
        st.1 = true;
        cv.notify_all();
    }
    if let Some(jh) = bg_holder.lock().unwrap().take() {
        jh.join().expect("join holder");
    }
    assert!(
        !err.cleanup_failed && err.orphaned_handle.is_none(),
        "contended aborted handle already Destroyed in HSM must NOT report cleanup_failed: {err:?}"
    );
}

// =============================================================================
// Round 14 targeted regression tests
// =============================================================================

#[test]
fn round14_maintenance_reconciles_lost_commit_on_keyring_epoch_delete() {
    let (content, content_pool, content_admin, _kr, clock, pg_kr) =
        start_pg_keyring_and_content(1_760_000_000_000);
    let keyring = Arc::new(Keyring::new(pg_kr.clone() as Arc<dyn KeyringBackend>));

    let schema = test_schema("r14-destroy-lost-ack");
    migrate_space(
        &content_admin,
        &schema,
        content.runtime().user(),
        "st-r14-1",
    )
    .expect("migrate");
    let admin = PgKeyAdmin::new(
        content_pool,
        Arc::clone(&keyring),
        "main",
        "r14-destroy-lost-ack",
        schema.clone(),
        24,
    )
    .with_clock(clock.clone());
    admin.initialize_epoch().expect("init ep 1");
    let _ = admin
        .rekey_on_demand(true, 30, None)
        .expect("rotate to ep 2");

    // Share epoch 1's period with another space so deleting epoch 1 is the sole keyring mutation.
    let ep1_period = pg_kr
        .list_epochs("main", schema.as_str())
        .expect("list")
        .into_iter()
        .find(|e| e.epoch == 1)
        .expect("ep 1")
        .period_id;
    let sibling = test_schema("r14-sibling");
    let _ = pg_kr
        .ensure_epoch_key("main", sibling.as_str(), 1, ep1_period)
        .expect("share period");

    clock.advance_ms(31 * 86_400_000);
    // Case A: LostAckAfterCommit on keyring `destroy_epoch_key` -> reconciled as Ok + destroyed!
    pg_kr.inject_next_commit_fault(CommitFault::LostAckAfterCommit);
    let maint = admin
        .try_run_maintenance_cycle_with_allocation(30, 16, Duration::ZERO, None, false)
        .expect("LostAckAfterCommit on keyring epoch delete must reconcile as Ok");
    assert!(maint.started_epoch.is_none());
    assert!(
        maint.destroyed_epochs.contains(&1),
        "committed epoch 1 deletion must appear in destroyed_epochs: {maint:?}"
    );
    assert!(!maint.commit_unknown);

    // Case B: LostAckUnknown on keyring `destroy_epoch_key` -> commit_unknown == true!
    let _ = admin
        .rekey_on_demand(true, 30, None)
        .expect("rotate to ep 3");
    clock.advance_ms(31 * 86_400_000);
    pg_kr.inject_next_commit_fault(CommitFault::LostAckUnknown);
    let err = admin
        .try_run_maintenance_cycle_with_allocation(30, 16, Duration::ZERO, None, false)
        .expect_err("LostAckUnknown on keyring epoch delete must return Err");
    assert!(
        err.partial.commit_unknown,
        "LostAckUnknown on keyring epoch delete must set partial.commit_unknown = true: {:?}",
        err.partial
    );
}

#[test]
fn round14_maintenance_shutdown_after_epoch_switch_reports_unmeasured_remaining_rows() {
    let content = PgCluster::start().expect("content cluster");
    let (content_pool, content_admin) = open_runtime_and_admin(&content);
    migrate_meta(&content_admin, content.runtime().user()).expect("migrate meta");

    let tmp = tempfile::tempdir().expect("files tempdir");
    let clock = Arc::new(TestClock::new(1_760_000_000_000));
    let fk = Arc::new(FilesKeyring::open_with_clock(tmp.path(), clock.clone()).expect("files"));
    let _ = fk.get_or_create_long_lived(NAMING_KEY).expect("naming");
    let hook_kr = HookKeyringBackend::new(fk as Arc<dyn KeyringBackend>);
    let keyring = Arc::new(Keyring::new(hook_kr.clone() as Arc<dyn KeyringBackend>));

    let schema = test_schema("r14-stop-unmeasured");
    migrate_space(
        &content_admin,
        &schema,
        content.runtime().user(),
        "st-r14-2",
    )
    .expect("migrate");
    let admin = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "r14-stop-unmeasured",
        schema.clone(),
        24,
    )
    .with_clock(clock.clone());
    admin.initialize_epoch().expect("init ep 1");

    // Seed a document on epoch 1 so epoch 1 genuinely has rows remaining after switching to 2.
    let doc_store = PgDocumentStore::new(PgSpaceContext::new(
        content_pool,
        Arc::clone(&keyring),
        "main",
        "r14-stop-unmeasured",
        schema,
        24,
    ));
    let mut doc =
        umbel_store::conformance::samples::document("notes/r14.md", &["space"], "body", "tr-r14");
    doc.space = "r14-stop-unmeasured".to_owned();
    doc.envelope.space = "r14-stop-unmeasured".to_owned();
    doc_store
        .put_document(doc, Expect::Any)
        .expect("put doc on ep 1");

    clock.advance_ms(25 * 3_600_000);
    let stop = Arc::new((Mutex::new(false), Condvar::new()));
    let stop_cb = Arc::clone(&stop);
    *hook_kr.on_mark_current.lock().unwrap() = Some(Box::new(move || {
        *stop_cb.0.lock().unwrap() = true;
        stop_cb.1.notify_all();
    }));

    let maint = admin
        .try_run_maintenance_cycle_detailed(30, 16, Duration::ZERO, Some(&stop))
        .expect("shutdown after switch must return Ok");
    assert_eq!(maint.started_epoch, Some(2));
    assert!(maint.stopped_early);
    assert_eq!(maint.batches_run, 0);
    assert_eq!(
        maint.remaining_rows, None,
        "unmeasured remaining_rows after stop before batch 0 must be None, not Some(0): {maint:?}"
    );
}
