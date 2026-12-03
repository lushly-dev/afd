//! Regression tests for Phase 6 step 8 keyring operations blockers:
//! - Blocker 1: forced (`FreshNext`) vs scheduled (`ActiveOrNext`) period separation.
//! - Blocker 4: real PostgreSQL `pg_dump --inserts --rows-per-insert=2` & `--column-inserts --rows-per-insert=2`.
//! - Blocker 5: `files` keyring verification catches damaged 32-byte key material and mismatched `state.epochs` map keys.
//! - Blocker 6: conditional `record_backup_verified_if_current` refuses stale snapshots after root rotation or generation advance.
//! - Blocker 7: canonical `KEYRING_TABLES` requires `pending_key_destructions` and validates rows for both dumps and restored pools.
//! - Blocker 8: `rekey_on_demand` preserves committed `destroyed_epochs` and names `uncertain_destroyed_epochs` on mid-loop failure.

use std::fs;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use umbel_store::{DocumentStore, Expect, KeyAdmin, StoreError, conformance::samples};
use umbel_store_postgres::keyring::PeriodAllocation;
use umbel_store_postgres::{
    ATTEST_KEY, Destroyed, FilesKeyring, KeyHandle, KeyService, KeyServiceDescriptor,
    KeyServiceError, KeyState, Keyring, KeyringBackend, MS_PER_DAY, NAMING_KEY, PgClock,
    PgDocumentStore, PgKeyAdmin, PgSpaceContext, PostgresKeyring, RekeySpaceError,
    STATE_LOOKUP_KEY, SchemaName, TestClock, TestKeyService, host_key_name, migrate_keyring,
    migrate_meta, migrate_space, verify_files_keyring_copy, verify_pg_keyring_dump,
    verify_pg_keyring_pool,
};
use umbel_testkit_pg::PgCluster;
use zeroize::Zeroizing;

use crate::support::open_runtime_and_admin;

const T0_MS: i64 = 1_796_083_200_000;
const ROTATE_HOURS: u64 = 24;
const RECOVERY_DAYS: u64 = 30;

fn run_pg_dump_args(cluster: &PgCluster, extra_args: &[&str]) -> String {
    let pg_dump = cluster
        .binaries()
        .pg_dump()
        .expect("pg_dump binary must be installed alongside postgres");
    let su = cluster.superuser();
    let mut cmd = Command::new(pg_dump);
    cmd.args(["--format=plain", "--no-owner", "--no-privileges"]);
    for arg in extra_args {
        cmd.arg(arg);
    }
    cmd.arg("-h")
        .arg(cluster.socket_dir())
        .args([
            "-p",
            &cluster.port().to_string(),
            "-U",
            su.user(),
            "-d",
            cluster.database(),
        ])
        .env("PGPASSWORD", su.password())
        .env("PGSSLMODE", "disable")
        .env("PGCONNECT_TIMEOUT", "10");
    let output = cmd.output().expect("spawn pg_dump");
    assert!(
        output.status.success(),
        "pg_dump {extra_args:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).expect("pg_dump UTF-8")
}

fn restore_plain_dump(target: &PgCluster, sql: &str) {
    let psql = target.binaries().psql();
    let su = target.superuser();
    let mut child = Command::new(psql)
        .args(["-v", "ON_ERROR_STOP=1", "-h"])
        .arg(target.socket_dir())
        .args([
            "-p",
            &target.port().to_string(),
            "-U",
            su.user(),
            "-d",
            target.database(),
        ])
        .env("PGPASSWORD", su.password())
        .env("PGSSLMODE", "disable")
        .env("PGCONNECT_TIMEOUT", "10")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn psql restore");
    {
        use std::io::Write;
        child
            .stdin
            .as_mut()
            .expect("psql stdin")
            .write_all(sql.as_bytes())
            .expect("write dump to psql");
    }
    let output = child.wait_with_output().expect("wait psql restore");
    assert!(
        output.status.success(),
        "psql restore failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

fn copy_dir_recursive_0700(src: &Path, dst: &Path) {
    fs::create_dir_all(dst).expect("mkdir dst");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dst, fs::Permissions::from_mode(0o700)).expect("chmod 0700");
    }
    for entry in fs::read_dir(src).expect("read_dir src") {
        let entry = entry.expect("dir entry");
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str == "keyring.lock" || name_str.starts_with('.') {
            continue;
        }
        let src_path = entry.path();
        let dst_path = dst.join(&name);
        if src_path.is_dir() {
            copy_dir_recursive_0700(&src_path, &dst_path);
        } else {
            fs::copy(&src_path, &dst_path).expect("copy file");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&dst_path, fs::Permissions::from_mode(0o600))
                    .expect("chmod 0600");
            }
        }
    }
}

/// Delegating `KeyService` that fails on the `fail_on_destroy`th `destroy()` call (1-indexed)
/// with `KeyServiceError::Unavailable`, proving partial deletion progress and uncertain-epoch
/// reporting in `rekey_on_demand`.
pub(super) struct FailNthDestroyKeyService {
    pub(super) inner: Arc<TestKeyService>,
    pub(super) destroy_calls: AtomicUsize,
    pub(super) fail_on_destroy: usize,
}

impl KeyService for FailNthDestroyKeyService {
    fn descriptor(&self) -> KeyServiceDescriptor {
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
    fn destroy(&self, key: &KeyHandle) -> Result<Destroyed, KeyServiceError> {
        let n = self.destroy_calls.fetch_add(1, Ordering::SeqCst) + 1;
        if n == self.fail_on_destroy {
            return Err(KeyServiceError::Unavailable(
                "injected key-service failure on destroy".to_owned(),
            ));
        }
        self.inner.destroy(key)
    }
    fn state(&self, key: &KeyHandle) -> Result<KeyState, KeyServiceError> {
        self.inner.state(key)
    }
}

/// Blocker 1: forced rotation (`FreshNext`) must NEVER claim tomorrow's scheduled period bucket
/// and later be reused by a scheduled rotation (`ActiveOrNext`).
#[test]
fn forced_rotation_never_shares_next_scheduled_period() {
    let content = PgCluster::start().expect("start content cluster");
    let keyring_pg = PgCluster::start().expect("start keyring cluster");
    let clock = Arc::new(TestClock::new(T0_MS));
    let clock_dyn: Arc<dyn PgClock> = clock.clone();

    let (kr_pool, kr_admin) = open_runtime_and_admin(&keyring_pg);
    migrate_keyring(&kr_admin, keyring_pg.runtime().user()).expect("migrate keyring");

    let test_ks = Arc::new(TestKeyService::with_clock_and_delay(
        Arc::clone(&clock_dyn),
        0,
    ));
    let ks_dyn: Arc<dyn KeyService> = test_ks.clone();
    let pg_kr = Arc::new(
        PostgresKeyring::new(kr_pool, Arc::clone(&ks_dyn)).with_clock(Arc::clone(&clock_dyn)),
    );
    let naming = pg_kr.get_or_create_long_lived(NAMING_KEY).expect("naming");
    let _ = pg_kr.get_or_create_long_lived(ATTEST_KEY).expect("attest");
    let _ = pg_kr
        .get_or_create_long_lived(STATE_LOOKUP_KEY)
        .expect("state_lookup");
    let keyring = Arc::new(Keyring::with_reload_interval(
        pg_kr.clone() as Arc<dyn KeyringBackend>,
        Duration::from_millis(10),
    ));

    let (content_pool, content_admin) = open_runtime_and_admin(&content);
    migrate_meta(&content_admin, content.runtime().user()).expect("migrate meta");
    let schema = SchemaName::for_space(&naming, "alpha");
    migrate_space(
        &content_admin,
        &schema,
        content.runtime().user(),
        "st-alpha",
    )
    .expect("migrate space");

    let key_admin = PgKeyAdmin::new(
        content_pool,
        Arc::clone(&keyring),
        "main",
        "alpha",
        schema.clone(),
        ROTATE_HOURS,
    )
    .with_clock(Arc::clone(&clock_dyn));
    assert_eq!(key_admin.initialize_epoch().expect("epoch 1"), 1);

    // Forced rotation on day 0 (`FreshNext`): must allocate a forced period disjoint from tomorrow.
    let forced = key_admin
        .rekey_on_demand(true, RECOVERY_DAYS, None)
        .expect("forced rekey");
    assert_eq!(forced.started_epoch, Some(2));

    // Advance 24h to day 1 and trigger scheduled rotation (`ActiveOrNext`).
    clock.advance_hours(ROTATE_HOURS);
    let scheduled = key_admin
        .try_run_maintenance_cycle(RECOVERY_DAYS, 16, Duration::ZERO, None)
        .expect("scheduled maintenance");
    assert_eq!(scheduled.started_epoch, Some(3));

    let epochs = pg_kr
        .list_epochs("main", schema.as_str())
        .expect("list epochs");
    let ep1 = epochs.iter().find(|e| e.epoch == 1).expect("epoch 1");
    let ep2 = epochs.iter().find(|e| e.epoch == 2).expect("epoch 2");
    let ep3 = epochs.iter().find(|e| e.epoch == 3).expect("epoch 3");
    assert_ne!(
        ep2.period_id, ep3.period_id,
        "forced epoch 2 and scheduled epoch 3 MUST use disjoint periods so epoch 2's period destroys on time"
    );
    assert_ne!(ep1.period_id, ep2.period_id);
    assert_ne!(ep1.period_id, ep3.period_id);

    let (forced_handle, _) = pg_kr
        .period_key_handle("main", ep2.period_id)
        .expect("forced period lookup")
        .expect("forced period row");

    // Advance `recovery_days` (30d): epoch 2 (forced) retires past window while epoch 3 is still
    // current. Destroying epoch 2 must destroy `forced_handle` immediately!
    clock.advance_days(RECOVERY_DAYS);
    let destroy = key_admin
        .try_run_maintenance_cycle(RECOVERY_DAYS, 16, Duration::ZERO, None)
        .expect("post-window destruction");
    assert!(
        destroy.destroyed_epochs.contains(&2),
        "forced epoch 2 must be destroyed: {destroy:?}"
    );
    assert_eq!(
        test_ks.state(&forced_handle).expect("forced handle state"),
        KeyState::Destroyed,
        "forced period key must be destroyed immediately without waiting for epoch 3"
    );
    let (_, ep3_state) = pg_kr
        .period_key_handle("main", ep3.period_id)
        .expect("scheduled period lookup")
        .expect("scheduled period row");
    assert_eq!(ep3_state, "active");
}

/// Blockers 4, 6, 7: real PostgreSQL `--rows-per-insert=2` dumps, `pending_key_destructions`
/// validation on both dumps and restored pools, and conditional `record_backup_verified_if_current`
/// racing root rotation.
#[test]
fn pg_dump_rows_per_insert_pending_destructions_and_conditional_backup_timestamp() {
    let content = PgCluster::start().expect("start content cluster");
    let keyring_pg = PgCluster::start().expect("start keyring cluster");
    let clock = Arc::new(TestClock::new(T0_MS));
    let clock_dyn: Arc<dyn PgClock> = clock.clone();

    let (kr_pool, kr_admin) = open_runtime_and_admin(&keyring_pg);
    migrate_keyring(&kr_admin, keyring_pg.runtime().user()).expect("migrate keyring");

    let test_ks = Arc::new(TestKeyService::with_clock_and_delay(
        Arc::clone(&clock_dyn),
        0,
    ));
    let ks_dyn: Arc<dyn KeyService> = test_ks.clone();
    let pg_kr = Arc::new(
        PostgresKeyring::new(kr_pool, Arc::clone(&ks_dyn)).with_clock(Arc::clone(&clock_dyn)),
    );
    let naming = pg_kr.get_or_create_long_lived(NAMING_KEY).expect("naming");
    let _ = pg_kr.get_or_create_long_lived(ATTEST_KEY).expect("attest");
    let _ = pg_kr
        .get_or_create_long_lived(STATE_LOOKUP_KEY)
        .expect("state_lookup");
    let keyring = Arc::new(Keyring::with_reload_interval(
        pg_kr.clone() as Arc<dyn KeyringBackend>,
        Duration::from_millis(10),
    ));

    let (content_pool, content_admin) = open_runtime_and_admin(&content);
    migrate_meta(&content_admin, content.runtime().user()).expect("migrate meta");
    let schema = SchemaName::for_space(&naming, "alpha");
    migrate_space(
        &content_admin,
        &schema,
        content.runtime().user(),
        "st-alpha",
    )
    .expect("migrate space");

    let key_admin = PgKeyAdmin::new(
        content_pool,
        Arc::clone(&keyring),
        "main",
        "alpha",
        schema.clone(),
        ROTATE_HOURS,
    )
    .with_clock(Arc::clone(&clock_dyn));
    assert_eq!(key_admin.initialize_epoch().expect("epoch 1"), 1);

    let expected_epochs = vec![("main".to_owned(), schema.as_str().to_owned(), 1)];

    // Blocker 4: real `pg_dump --inserts --rows-per-insert=2` AND `--column-inserts --rows-per-insert=2`.
    let tmp_dir = tempfile::tempdir().expect("tempdir");
    let rpi_pos_sql = run_pg_dump_args(
        &keyring_pg,
        &["--schema=umbel_keyring", "--inserts", "--rows-per-insert=2"],
    );
    assert!(
        rpi_pos_sql.contains("VALUES\n") || rpi_pos_sql.contains("VALUES\r\n"),
        "expected PostgreSQL multi-line VALUES from --rows-per-insert=2"
    );
    let rpi_pos_path = tmp_dir.path().join("rpi-positional.sql");
    fs::write(&rpi_pos_path, &rpi_pos_sql).expect("write rpi pos");
    let retired_roots = pg_kr.live_verify_context().expect("live verify context");
    let report_r1 = verify_pg_keyring_dump(
        &rpi_pos_path,
        ks_dyn.as_ref(),
        &naming,
        &expected_epochs,
        &retired_roots,
    )
    .expect("verify real pg_dump --inserts --rows-per-insert=2");
    assert_eq!(report_r1.long_lived_verified, 3);
    assert_eq!(report_r1.epoch_keys_verified, 1);

    let rpi_col_sql = run_pg_dump_args(
        &keyring_pg,
        &[
            "--schema=umbel_keyring",
            "--column-inserts",
            "--rows-per-insert=2",
        ],
    );
    let rpi_col_path = tmp_dir.path().join("rpi-column.sql");
    fs::write(&rpi_col_path, &rpi_col_sql).expect("write rpi col");
    let report_col = verify_pg_keyring_dump(
        &rpi_col_path,
        ks_dyn.as_ref(),
        &naming,
        &expected_epochs,
        &retired_roots,
    )
    .expect("verify real pg_dump --column-inserts --rows-per-insert=2");
    assert_eq!(report_col.long_lived_verified, 3);

    // Blocker 7 (dump): stripping `pending_key_destructions` table section must fail closed,
    // and renaming it to an unknown `umbel_keyring.*` table must also fail closed.
    let copy_sql = run_pg_dump_args(&keyring_pg, &["--schema=umbel_keyring"]);
    let missing_pd_sql = copy_sql.replace(
        "umbel_keyring.pending_key_destructions",
        "public.removed_table",
    );
    let missing_pd_path = tmp_dir.path().join("missing-pd.sql");
    fs::write(&missing_pd_path, &missing_pd_sql).expect("write missing pd");
    let missing_pd_err = verify_pg_keyring_dump(
        &missing_pd_path,
        ks_dyn.as_ref(),
        &naming,
        &expected_epochs,
        &retired_roots,
    )
    .expect_err("dump missing pending_key_destructions must fail");
    assert!(
        matches!(missing_pd_err, StoreError::Corrupt(ref m) if m.contains("pending_key_destructions")),
        "expected Corrupt naming pending_key_destructions, got {missing_pd_err:?}"
    );
    let unknown_kr_table_sql = copy_sql.replace("pending_key_destructions", "removed_table");
    let unknown_kr_table_path = tmp_dir.path().join("unknown-kr-table.sql");
    fs::write(&unknown_kr_table_path, &unknown_kr_table_sql).expect("write unknown kr table");
    assert!(
        matches!(
            verify_pg_keyring_dump(
                &unknown_kr_table_path,
                ks_dyn.as_ref(),
                &naming,
                &expected_epochs,
                &retired_roots,
            ),
            Err(StoreError::Corrupt(_))
        ),
        "dump declaring unknown umbel_keyring.* table must fail"
    );

    // Blocker 7 (dump + restored pool): invalid pending_key_destructions row referencing the
    // active root handle must be rejected by BOTH dump and pool verifiers.
    let active_root = report_r1
        .root_key_handle
        .as_deref()
        .expect("root handle in report");
    let bad_pd_sql = format!(
        "{rpi_pos_sql}\nINSERT INTO umbel_keyring.pending_key_destructions VALUES ('{active_root}', 'root', {T0_MS}, NULL);\n"
    );
    let bad_pd_path = tmp_dir.path().join("bad-pd.sql");
    fs::write(&bad_pd_path, &bad_pd_sql).expect("write bad pd");
    assert!(
        matches!(
            verify_pg_keyring_dump(
                &bad_pd_path,
                ks_dyn.as_ref(),
                &naming,
                &expected_epochs,
                &retired_roots,
            ),
            Err(StoreError::Corrupt(_))
        ),
        "dump with pending_key_destructions referencing active root must fail"
    );

    let restored_kr = PgCluster::start().expect("start restored keyring cluster");
    restore_plain_dump(&restored_kr, &copy_sql);
    let rt_user = restored_kr.runtime().user();
    restored_kr
        .run_sql_socket(
            restored_kr.superuser(),
            restored_kr.database(),
            &format!(
                "GRANT USAGE ON SCHEMA umbel_keyring TO \"{rt_user}\"; \
                 GRANT SELECT ON ALL TABLES IN SCHEMA umbel_keyring TO \"{rt_user}\";"
            ),
        )
        .expect("grant runtime read access on restored keyring");
    let (restored_pool, _restored_admin) = open_runtime_and_admin(&restored_kr);
    verify_pg_keyring_pool(
        &restored_pool,
        ks_dyn.as_ref(),
        &naming,
        &expected_epochs,
        &retired_roots,
    )
    .expect("clean restored pool verifies");
    restored_kr
        .run_sql_socket(
            restored_kr.superuser(),
            restored_kr.database(),
            &format!(
                "INSERT INTO umbel_keyring.pending_key_destructions \
                 (key_handle, kind, created_at, destroyed_at) VALUES ('{active_root}', 'root', {T0_MS}, NULL);"
            ),
        )
        .expect("insert bad pending_key_destructions row");
    assert!(
        matches!(
            verify_pg_keyring_pool(
                &restored_pool,
                ks_dyn.as_ref(),
                &naming,
                &expected_epochs,
                &retired_roots,
            ),
            Err(StoreError::Corrupt(_))
        ),
        "restored pool with invalid pending_key_destructions row must fail"
    );

    // Blocker 6: racing a root rotation must NOT allow a verification under R1 to overwrite
    // `last_verified_at` after rotation to R2 cleared it to NULL!
    let _rotated = pg_kr
        .rotate_root_key_detailed(&kr_admin)
        .expect("rotate root R1 -> R2");
    assert_eq!(
        pg_kr.root_key_info().expect("info").last_verified_at_ms,
        None,
        "root rotation clears last_verified_at"
    );
    let race_err = pg_kr
        .record_backup_verified_if_current(clock.now_ms(), &report_r1.snapshot())
        .expect_err("stale R1 verification snapshot must NOT commit timestamp after R2 rotation");
    assert!(
        matches!(race_err, StoreError::Conflict { .. }),
        "expected Conflict on stale root snapshot, got {race_err:?}"
    );
    assert_eq!(
        pg_kr
            .root_key_info()
            .expect("info after conflict")
            .last_verified_at_ms,
        None,
        "last_verified_at must remain NULL after rejected stale verification"
    );
}

/// Blocker 5 & Blocker 6 (files): `verify_files_keyring_copy` must detect 1-bit corruption in
/// 32-byte epoch & long-lived key files, detect mismatched `state.epochs` map keys, and refuse
/// stale generation snapshots on `record_backup_verified_if_current`.
#[test]
fn files_keyring_verify_catches_damaged_bytes_bad_map_key_and_stale_generation() {
    let dir = tempfile::tempdir().expect("tempdir");
    let live_dir = dir.path().join("live");
    let copy_dir = dir.path().join("copy");
    let clock = Arc::new(TestClock::new(T0_MS));
    let clock_dyn: Arc<dyn PgClock> = clock.clone();

    let files_kr = FilesKeyring::open_with_clock(&live_dir, Arc::clone(&clock_dyn))
        .expect("open live files keyring");
    let naming = files_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("naming");
    let _ = files_kr
        .get_or_create_long_lived(ATTEST_KEY)
        .expect("attest");
    let _ = files_kr
        .get_or_create_long_lived(STATE_LOOKUP_KEY)
        .expect("state_lookup");
    let _ = files_kr
        .get_or_create_long_lived(&host_key_name("approval"))
        .expect("host:approval");
    let schema = SchemaName::for_space(&naming, "alpha");
    let _ = files_kr
        .ensure_epoch_key("main", schema.as_str(), 1, 1)
        .expect("epoch 1");
    files_kr
        .mark_epoch_current("main", schema.as_str(), 1)
        .expect("mark current");

    copy_dir_recursive_0700(&live_dir, &copy_dir);
    let expected = vec![("main".to_owned(), schema.as_str().to_owned(), 1)];
    let ok_report = verify_files_keyring_copy(&copy_dir, &live_dir, &files_kr, &naming, &expected)
        .expect("clean files backup copy verifies");
    assert_eq!(ok_report.epoch_keys_verified, 1);

    // 1. Corrupt 1 bit of epoch-1.key (same 32-byte length!) -> MUST fail with Corrupt.
    let ep1_path = copy_dir
        .join("epochs")
        .join("main")
        .join(schema.as_str())
        .join("epoch-1.key");
    let orig_ep1 = fs::read(&ep1_path).expect("read epoch-1.key");
    let mut damaged_ep1 = orig_ep1.clone();
    damaged_ep1[0] ^= 0x01;
    fs::write(&ep1_path, &damaged_ep1).expect("write damaged epoch-1.key");
    assert!(
        matches!(
            verify_files_keyring_copy(&copy_dir, &live_dir, &files_kr, &naming, &expected),
            Err(StoreError::Corrupt(_))
        ),
        "1-bit corruption in 32-byte epoch-1.key must fail verification"
    );
    fs::write(&ep1_path, &orig_ep1).expect("restore epoch-1.key");

    // 2. Corrupt 1 bit of `attest` long-lived key (same 32-byte length!) -> MUST fail with Corrupt.
    let attest_hex: String = ATTEST_KEY
        .as_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let attest_path = copy_dir
        .join("long_lived")
        .join(format!("{attest_hex}.key"));
    let orig_attest = fs::read(&attest_path).expect("read attest key");
    let mut damaged_attest = orig_attest.clone();
    damaged_attest[31] ^= 0x80;
    fs::write(&attest_path, &damaged_attest).expect("write damaged attest");
    assert!(
        matches!(
            verify_files_keyring_copy(&copy_dir, &live_dir, &files_kr, &naming, &expected),
            Err(StoreError::Corrupt(_))
        ),
        "1-bit corruption in 32-byte attest key must fail verification"
    );
    fs::write(&attest_path, &orig_attest).expect("restore attest");

    // 3. Mismatch `state.epochs` map key in state.json -> MUST fail with Corrupt.
    let state_path = copy_dir.join("state.json");
    let orig_state = fs::read_to_string(&state_path).expect("read state.json");
    let good_key = format!("main/{}/1", schema.as_str());
    let bad_key = format!("wrong/{}/1", schema.as_str());
    assert!(orig_state.contains(&good_key));
    fs::write(&state_path, orig_state.replace(&good_key, &bad_key)).expect("write bad map key");
    assert!(
        matches!(
            verify_files_keyring_copy(&copy_dir, &live_dir, &files_kr, &naming, &expected),
            Err(StoreError::Corrupt(_))
        ),
        "mismatched state.epochs map key must fail verification"
    );
    fs::write(&state_path, &orig_state).expect("restore state.json");

    // 4. Blocker 6 (files): rotating a host key advances `generation`; committing the earlier
    // snapshot must fail with `StoreError::Conflict` and leave `last_verified_at_ms == None`.
    let rotated = files_kr.rotate_host_keys().expect("rotate host keys");
    assert_eq!(rotated, vec!["host:approval".to_owned()]);
    let conflict = files_kr
        .record_backup_verified_if_current(T0_MS + 5_000, &ok_report.snapshot())
        .expect_err("stale files backup snapshot must fail Conflict after generation advance");
    assert!(matches!(conflict, StoreError::Conflict { .. }));
    assert_eq!(
        files_kr.root_key_info().expect("info").last_verified_at_ms,
        None
    );
}

/// Blocker 8: when `rekey_on_demand` commits epoch 1's destruction and then fails on epoch 2,
/// `RekeySpaceError` preserves `partial.destroyed_epochs == [1]` and names epoch 2 in
/// `partial.uncertain_destroyed_epochs`.
#[test]
fn rekey_on_demand_preserves_committed_deletions_and_names_uncertain_epoch_on_error() {
    let content = PgCluster::start().expect("start content cluster");
    let keyring_pg = PgCluster::start().expect("start keyring cluster");
    let clock = Arc::new(TestClock::new(T0_MS));
    let clock_dyn: Arc<dyn PgClock> = clock.clone();

    let (kr_pool, kr_admin) = open_runtime_and_admin(&keyring_pg);
    migrate_keyring(&kr_admin, keyring_pg.runtime().user()).expect("migrate keyring");

    let inner_ks = Arc::new(TestKeyService::with_clock_and_delay(
        Arc::clone(&clock_dyn),
        0,
    ));
    let fault_ks = Arc::new(FailNthDestroyKeyService {
        inner: Arc::clone(&inner_ks),
        destroy_calls: AtomicUsize::new(0),
        fail_on_destroy: 2,
    });
    let ks_dyn: Arc<dyn KeyService> = fault_ks.clone();
    let pg_kr = Arc::new(
        PostgresKeyring::new(kr_pool, Arc::clone(&ks_dyn)).with_clock(Arc::clone(&clock_dyn)),
    );
    let naming = pg_kr.get_or_create_long_lived(NAMING_KEY).expect("naming");
    let _ = pg_kr.get_or_create_long_lived(ATTEST_KEY).expect("attest");
    let _ = pg_kr
        .get_or_create_long_lived(STATE_LOOKUP_KEY)
        .expect("state_lookup");
    let keyring = Arc::new(Keyring::with_reload_interval(
        pg_kr.clone() as Arc<dyn KeyringBackend>,
        Duration::from_millis(10),
    ));

    let (content_pool, content_admin) = open_runtime_and_admin(&content);
    migrate_meta(&content_admin, content.runtime().user()).expect("migrate meta");
    let schema = SchemaName::for_space(&naming, "alpha");
    migrate_space(
        &content_admin,
        &schema,
        content.runtime().user(),
        "st-alpha",
    )
    .expect("migrate space");

    let key_admin = PgKeyAdmin::new(
        content_pool,
        Arc::clone(&keyring),
        "main",
        "alpha",
        schema.clone(),
        ROTATE_HOURS,
    )
    .with_clock(Arc::clone(&clock_dyn));
    assert_eq!(key_admin.initialize_epoch().expect("epoch 1"), 1);

    // Two forced rotations create epochs 2 and 3 in distinct periods, retiring epochs 1 and 2.
    clock.advance_ms(60_000);
    key_admin
        .rekey_on_demand(true, RECOVERY_DAYS, None)
        .expect("rotate to epoch 2");
    clock.advance_ms(60_000);
    key_admin
        .rekey_on_demand(true, RECOVERY_DAYS, None)
        .expect("rotate to epoch 3");

    // Explicit cutoff covers retired epochs 1 and 2: epoch 1's period destruction succeeds (call #1),
    // epoch 2's period destruction fails with Unavailable (call #2).
    let cutoff = clock.now_ms();
    let err: RekeySpaceError = key_admin
        .rekey_on_demand(false, RECOVERY_DAYS, Some(cutoff))
        .expect_err("expected failure on 2nd epoch destruction");
    assert_eq!(
        err.partial.destroyed_epochs,
        vec![1],
        "committed destruction of epoch 1 must be preserved in partial outcome"
    );
    assert_eq!(
        err.partial.uncertain_destroyed_epochs,
        vec![2],
        "epoch 2 whose destruction failed must be named in uncertain_destroyed_epochs"
    );
    assert!(
        !err.partial.completed,
        "pre-pass destruction failed before rotation ran; completed must stay false"
    );
    assert!(
        !err.partial.destruction_completed,
        "destruction_completed must stay false when an epoch destruction fails"
    );
    assert!(matches!(err.error, StoreError::Unavailable { .. }));
}

/// Blocker 2, Blocker 3 & Blocker 11: PG conditional verification must reject host-key rotation
/// drift (same root, bumped version & generation) and concurrent epoch creation (bumped
/// generation), and `pending_key_destructions` verification must reject non-root rows (`period`)
/// and completed rows whose key service state is still `Destroying`.
#[test]
fn pg_verify_rejects_host_key_drift_epoch_race_and_invalid_pending_destructions() {
    let content = PgCluster::start().expect("start content cluster");
    let keyring_pg = PgCluster::start().expect("start keyring cluster");
    let restored_kr = PgCluster::start().expect("start restored keyring cluster");
    let clock = Arc::new(TestClock::new(T0_MS));
    let clock_dyn: Arc<dyn PgClock> = clock.clone();

    let (kr_pool, kr_admin) = open_runtime_and_admin(&keyring_pg);
    migrate_keyring(&kr_admin, keyring_pg.runtime().user()).expect("migrate keyring");
    let ks = Arc::new(TestKeyService::with_clock_and_delay(
        Arc::clone(&clock_dyn),
        7,
    ));
    let ks_dyn: Arc<dyn KeyService> = ks.clone();
    let pg_kr = Arc::new(
        PostgresKeyring::new(kr_pool, Arc::clone(&ks_dyn)).with_clock(Arc::clone(&clock_dyn)),
    );
    let naming = pg_kr.get_or_create_long_lived(NAMING_KEY).expect("naming");
    let _ = pg_kr.get_or_create_long_lived(ATTEST_KEY).expect("attest");
    let _ = pg_kr
        .get_or_create_long_lived(STATE_LOOKUP_KEY)
        .expect("state_lookup");
    let _ = pg_kr
        .get_or_create_long_lived(&host_key_name("approval"))
        .expect("host:approval");

    let (content_pool, content_admin) = open_runtime_and_admin(&content);
    migrate_meta(&content_admin, content.runtime().user()).expect("migrate meta");
    let schema = SchemaName::for_space(&naming, "alpha");
    migrate_space(
        &content_admin,
        &schema,
        content.runtime().user(),
        "st-alpha",
    )
    .expect("migrate space");
    let keyring = Arc::new(Keyring::with_reload_interval(
        pg_kr.clone() as Arc<dyn KeyringBackend>,
        Duration::from_millis(10),
    ));
    let key_admin = PgKeyAdmin::new(
        content_pool,
        Arc::clone(&keyring),
        "main",
        "alpha",
        schema.clone(),
        ROTATE_HOURS,
    )
    .with_clock(Arc::clone(&clock_dyn));
    assert_eq!(key_admin.initialize_epoch().expect("epoch 1"), 1);

    let expected_epochs = vec![("main".to_owned(), schema.as_str().to_owned(), 1)];
    let tmp = tempfile::tempdir().expect("tempdir");

    // 1. Blocker 2: verify backup BEFORE `rotate_host_keys`, then rotate host keys (same root,
    //    bumped `version` and `state.generation`). Committing the stale snapshot MUST Conflict!
    let retired_roots = pg_kr.live_verify_context().expect("live verify context");
    let pre_host_dump = run_pg_dump_args(&keyring_pg, &[]);
    let pre_host_path = tmp.path().join("pre-host.sql");
    fs::write(&pre_host_path, &pre_host_dump).expect("write pre-host dump");
    let pre_host_report = verify_pg_keyring_dump(
        &pre_host_path,
        ks_dyn.as_ref(),
        &naming,
        &expected_epochs,
        &retired_roots,
    )
    .expect("pre-host dump verifies");
    let rotated_hosts = pg_kr.rotate_host_keys(&kr_admin).expect("rotate host keys");
    assert_eq!(rotated_hosts, vec![host_key_name("approval")]);
    let drift_err = pg_kr
        .record_backup_verified_if_current(clock.now_ms(), &pre_host_report.snapshot())
        .expect_err("stale backup taken before host-key rotation must fail with Conflict");
    assert!(
        matches!(drift_err, StoreError::Conflict { .. }),
        "expected Conflict after host-key rotation, got {drift_err:?}"
    );
    assert_eq!(
        pg_kr.root_key_info().expect("info").last_verified_at_ms,
        None,
        "last_verified_at must stay NULL after host-key drift rejection"
    );

    // 2. Blocker 3: take fresh backup, then create a new epoch (epoch 2). Even though `ensure_epoch_key`
    //    used a per-backend advisory lock, it bumps `umbel_keyring.state.generation` so committing
    //    the pre-epoch snapshot MUST fail with Conflict!
    let pre_ep2_dump = run_pg_dump_args(&keyring_pg, &[]);
    let pre_ep2_path = tmp.path().join("pre-ep2.sql");
    fs::write(&pre_ep2_path, &pre_ep2_dump).expect("write pre-ep2 dump");
    let retired_roots = pg_kr
        .live_verify_context()
        .expect("refresh live verify context after host-key rotation");
    let pre_ep2_report = verify_pg_keyring_dump(
        &pre_ep2_path,
        ks_dyn.as_ref(),
        &naming,
        &expected_epochs,
        &retired_roots,
    )
    .expect("pre-ep2 dump verifies");
    let _ = pg_kr
        .ensure_epoch_key_in_allocation("main", schema.as_str(), 2, PeriodAllocation::FreshNext)
        .expect("create epoch 2");
    let ep_race_err = pg_kr
        .record_backup_verified_if_current(clock.now_ms(), &pre_ep2_report.snapshot())
        .expect_err("backup snapshot taken before epoch 2 creation must fail with Conflict");
    assert!(
        matches!(ep_race_err, StoreError::Conflict { .. }),
        "expected Conflict after concurrent epoch creation, got {ep_race_err:?}"
    );

    // 3. Blocker 11: restore a fresh dump and prove `verify_pg_keyring_pool` rejects (a) a
    //    `kind = 'period'` row in `pending_key_destructions`, (b) a `kind = 'root'` row with
    //    `destroyed_at IS NOT NULL` while the key service still reports `KeyState::Destroying`,
    //    and (c) an unfinished `kind = 'root'` row pointing at a foreign active root not in the
    //    live deployment's retirement records (both dump and pool).
    let fresh_dump = run_pg_dump_args(&keyring_pg, &[]);
    let (restored_pool, _restored_admin) = open_runtime_and_admin(&restored_kr);
    restore_plain_dump(&restored_kr, &fresh_dump);
    restored_kr
        .run_sql_socket(
            restored_kr.superuser(),
            restored_kr.database(),
            &format!(
                "GRANT USAGE ON SCHEMA umbel_keyring TO \"{0}\"; \
                 GRANT SELECT ON ALL TABLES IN SCHEMA umbel_keyring TO \"{0}\";",
                restored_kr.runtime().user()
            ),
        )
        .expect("grant read on restored keyring");
    let expected_two = vec![
        ("main".to_owned(), schema.as_str().to_owned(), 1),
        ("main".to_owned(), schema.as_str().to_owned(), 2),
    ];
    verify_pg_keyring_pool(
        &restored_pool,
        ks_dyn.as_ref(),
        &naming,
        &expected_two,
        &retired_roots,
    )
    .expect("clean restored pool verifies");

    restored_kr
        .run_sql_socket(
            restored_kr.superuser(),
            restored_kr.database(),
            &format!(
                "INSERT INTO umbel_keyring.pending_key_destructions \
                 (key_handle, kind, created_at, destroyed_at) \
                 VALUES ('umbel-p-legacy-999', 'period', {T0_MS}, NULL);"
            ),
        )
        .expect("insert period pending destruction");
    assert!(
        matches!(
            verify_pg_keyring_pool(
                &restored_pool,
                ks_dyn.as_ref(),
                &naming,
                &expected_two,
                &retired_roots,
            ),
            Err(StoreError::Corrupt(_))
        ),
        "pending_key_destructions with kind='period' must be rejected"
    );

    let retiring_root = ks
        .create("umbel-root-retiring-test")
        .expect("create retiring root");
    let destroyed = ks.destroy(&retiring_root).expect("schedule destruction");
    assert_eq!(destroyed.state, umbel_store_postgres::KeyState::Destroying);
    restored_kr
        .run_sql_socket(
            restored_kr.superuser(),
            restored_kr.database(),
            &format!(
                "DELETE FROM umbel_keyring.pending_key_destructions; \
                 INSERT INTO umbel_keyring.pending_key_destructions \
                 (key_handle, kind, created_at, destroyed_at) \
                 VALUES ('{}', 'root', {T0_MS}, {T0_MS});",
                retiring_root.as_str()
            ),
        )
        .expect("insert falsely-completed Destroying root row");
    assert!(
        matches!(
            verify_pg_keyring_pool(
                &restored_pool,
                ks_dyn.as_ref(),
                &naming,
                &expected_two,
                &retired_roots,
            ),
            Err(StoreError::Corrupt(_))
        ),
        "pending_key_destructions marked destroyed while KeyService reports Destroying must fail"
    );

    // Unfinished row targeting a foreign active root not in live `pending_key_destructions` must
    // be rejected by BOTH dump and pool verifiers.
    let foreign_root = ks
        .create("umbel-root-foreign-active")
        .expect("create foreign active root");
    let foreign_dump_sql = format!(
        "{fresh_dump}\nINSERT INTO umbel_keyring.pending_key_destructions \
         (key_handle, kind, created_at, destroyed_at) VALUES ('{}', 'root', {T0_MS}, NULL);\n",
        foreign_root.as_str()
    );
    let foreign_dump_path = tmp.path().join("foreign-pd.sql");
    fs::write(&foreign_dump_path, &foreign_dump_sql).expect("write foreign pd dump");
    assert!(matches!(
        verify_pg_keyring_dump(
            &foreign_dump_path,
            ks_dyn.as_ref(),
            &naming,
            &expected_two,
            &retired_roots,
        ),
        Err(StoreError::Corrupt(_))
    ));
    restored_kr
        .run_sql_socket(
            restored_kr.superuser(),
            restored_kr.database(),
            &format!(
                "DELETE FROM umbel_keyring.pending_key_destructions; \
                 INSERT INTO umbel_keyring.pending_key_destructions \
                 (key_handle, kind, created_at, destroyed_at) VALUES ('{}', 'root', {T0_MS}, NULL);",
                foreign_root.as_str()
            ),
        )
        .expect("insert foreign unfinished pending_key_destructions row");
    assert!(matches!(
        verify_pg_keyring_pool(
            &restored_pool,
            ks_dyn.as_ref(),
            &naming,
            &expected_two,
            &retired_roots,
        ),
        Err(StoreError::Corrupt(_))
    ));
}

/// Blocker 6 & Blocker 12 (`files`): partial host-key rotation persists the bumped generation and
/// returns every committed key name on error, and `verify_files_keyring_copy` refuses FIFOs
/// without stalling and oversized key files without unbounded reads.
#[test]
fn files_host_rotate_partial_error_and_verify_nonblock_bounded_reads() {
    let dir = tempfile::tempdir().expect("tempdir");
    let live_dir = dir.path().join("live");
    let copy_dir = dir.path().join("copy");
    let clock = Arc::new(TestClock::new(T0_MS));
    let clock_dyn: Arc<dyn PgClock> = clock.clone();

    let files_kr = FilesKeyring::open_with_clock(&live_dir, Arc::clone(&clock_dyn))
        .expect("open live files keyring");
    let naming = files_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("naming");
    let _ = files_kr
        .get_or_create_long_lived(ATTEST_KEY)
        .expect("attest");
    let _ = files_kr
        .get_or_create_long_lived(STATE_LOOKUP_KEY)
        .expect("state_lookup");
    let _ = files_kr
        .get_or_create_long_lived(&host_key_name("alpha"))
        .expect("host:alpha");
    let _ = files_kr
        .get_or_create_long_lived(&host_key_name("beta"))
        .expect("host:beta");
    let schema = SchemaName::for_space(&naming, "alpha");
    let _ = files_kr
        .ensure_epoch_key("main", schema.as_str(), 1, 1)
        .expect("epoch 1");
    files_kr
        .mark_epoch_current("main", schema.as_str(), 1)
        .expect("mark current");

    // 1. Blocker 12: FIFO and oversized key file in a backup copy must fail immediately.
    copy_dir_recursive_0700(&live_dir, &copy_dir);
    let expected = vec![("main".to_owned(), schema.as_str().to_owned(), 1)];
    let ep1_path = copy_dir
        .join("epochs")
        .join("main")
        .join(schema.as_str())
        .join("epoch-1.key");
    let orig_ep1 = fs::read(&ep1_path).expect("read epoch-1.key");

    // Oversized 1 MiB key file must be rejected as Corrupt before buffering.
    fs::write(&ep1_path, vec![0xABu8; 1024 * 1024]).expect("write oversized key file");
    assert!(
        matches!(
            verify_files_keyring_copy(&copy_dir, &live_dir, &files_kr, &naming, &expected),
            Err(StoreError::Corrupt(_))
        ),
        "oversized key file must be rejected"
    );

    #[cfg(unix)]
    {
        fs::remove_file(&ep1_path).expect("remove oversized key file");
        let status = std::process::Command::new("mkfifo")
            .arg(&ep1_path)
            .status()
            .expect("run mkfifo");
        assert!(status.success(), "mkfifo failed");
        let started = std::time::Instant::now();
        let fifo_res =
            verify_files_keyring_copy(&copy_dir, &live_dir, &files_kr, &naming, &expected);
        assert!(fifo_res.is_err(), "FIFO at key path must be rejected");
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "FIFO key verification must not block"
        );
        fs::remove_file(&ep1_path).expect("remove fifo");
    }
    fs::write(&ep1_path, &orig_ep1).expect("restore epoch-1.key");

    // 2. Replace `host:beta`'s file with a non-empty directory before rotation. Because
    //    `rotate_host_keys_detailed` validates every existing logical `host:*` key BEFORE mutating
    //    `state.json` or publishing any replacement key file, rotation must fail closed with zero
    //    partial mutations (`rotated == []`, `state_mutated == false`, unchanged `generation` and
    //    `host:alpha` bytes).
    let alpha_before = files_kr
        .load_long_lived(&host_key_name("alpha"))
        .expect("load alpha before")
        .expect("alpha present");
    let gen_before = files_kr.generation().expect("generation before");
    let verified_before = files_kr
        .root_key_info()
        .expect("info before rejected host rotate")
        .last_verified_at_ms;
    let beta_name = host_key_name("beta");
    let beta_hex: String = beta_name
        .as_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let beta_path = live_dir.join("long_lived").join(format!("{beta_hex}.key"));
    fs::remove_file(&beta_path).expect("remove beta key file");
    fs::create_dir(&beta_path).expect("create blocking directory at beta key path");
    fs::write(beta_path.join("blocker"), b"x").expect("populate blocking dir");

    let err = files_kr
        .rotate_host_keys_detailed()
        .expect_err("files host rotation must fail closed when beta is a directory");
    assert!(err.rotated.is_empty());
    assert!(!err.state_mutated && err.generation_saved);
    assert_eq!(files_kr.generation().expect("generation after"), gen_before);
    let alpha_after = files_kr
        .load_long_lived(&host_key_name("alpha"))
        .expect("alpha")
        .expect("present");
    assert_eq!(alpha_after.as_slice(), alpha_before.as_slice());
    assert_eq!(
        files_kr
            .root_key_info()
            .expect("info after")
            .last_verified_at_ms,
        verified_before
    );

    // 3. Blocker 8: first-use long-lived key publication in `FilesKeyring` atomically advances
    //    `state.generation`, so a backup snapshot taken beforehand cannot stamp itself current.
    let gen_before_ll = files_kr.generation().expect("gen before new ll");
    let _ = files_kr
        .get_or_create_long_lived(&host_key_name("gamma"))
        .expect("create host:gamma");
    assert_eq!(
        files_kr.generation().expect("gen after new ll"),
        gen_before_ll + 1,
        "first-use long-lived key creation must bump state.generation"
    );
}

/// Blocker 8: after upgrading from the base revision where forced periods lived at
/// `max(period_id) + 1`, a scheduled rotation whose wall-clock bucket lands on a pre-upgrade
/// early-created period MUST allocate a fresh forced period instead of reusing the legacy period.
#[test]
fn scheduled_rotation_never_reuses_legacy_early_forced_period() {
    let content = PgCluster::start().expect("start content cluster");
    let keyring_pg = PgCluster::start().expect("start keyring cluster");
    let clock = Arc::new(TestClock::new(T0_MS));
    let clock_dyn: Arc<dyn PgClock> = clock.clone();

    let (kr_pool, kr_admin) = open_runtime_and_admin(&keyring_pg);
    migrate_keyring(&kr_admin, keyring_pg.runtime().user()).expect("migrate keyring");
    let ks = Arc::new(TestKeyService::with_clock_and_delay(
        Arc::clone(&clock_dyn),
        0,
    ));
    let ks_dyn: Arc<dyn KeyService> = ks.clone();
    let pg_kr = Arc::new(
        PostgresKeyring::new(kr_pool, Arc::clone(&ks_dyn)).with_clock(Arc::clone(&clock_dyn)),
    );
    let naming = pg_kr.get_or_create_long_lived(NAMING_KEY).expect("naming");
    let _ = pg_kr.get_or_create_long_lived(ATTEST_KEY).expect("attest");
    let _ = pg_kr
        .get_or_create_long_lived(STATE_LOOKUP_KEY)
        .expect("state_lookup");
    let keyring = Arc::new(Keyring::with_reload_interval(
        pg_kr.clone() as Arc<dyn KeyringBackend>,
        Duration::from_millis(10),
    ));

    let (content_pool, content_admin) = open_runtime_and_admin(&content);
    migrate_meta(&content_admin, content.runtime().user()).expect("migrate meta");
    let schema = SchemaName::for_space(&naming, "alpha");
    migrate_space(
        &content_admin,
        &schema,
        content.runtime().user(),
        "st-alpha",
    )
    .expect("migrate space");
    let key_admin = PgKeyAdmin::new(
        content_pool,
        Arc::clone(&keyring),
        "main",
        "alpha",
        schema.clone(),
        ROTATE_HOURS,
    )
    .with_clock(Arc::clone(&clock_dyn));
    assert_eq!(key_admin.initialize_epoch().expect("epoch 1"), 1);

    // Simulate pre-upgrade forced rotation at day 0 that occupied day 1's numeric bucket
    // (`p_day1 = (T0_MS + MS_PER_DAY) / interval_ms`) with `created_at = T0_MS < p_day1 * interval`.
    let interval_ms = ROTATE_HOURS * 3_600_000;
    let p_day1 = u64::try_from(T0_MS + MS_PER_DAY).expect("non-neg") / interval_ms;
    assert_eq!(
        key_admin
            .begin_epoch_in_period(p_day1)
            .expect("legacy forced epoch 2 in p_day1"),
        2
    );
    key_admin.rotate_step(256).expect("drain epoch 1");

    // Advance 24h so day 1's scheduled bucket IS `p_day1`, and run a scheduled rotation.
    clock.advance_ms(MS_PER_DAY);
    let out = key_admin
        .rekey_on_demand(false, RECOVERY_DAYS, None)
        .expect("scheduled rotation on day 1");
    assert_eq!(out.started_epoch, Some(3));

    let epochs = pg_kr
        .list_epochs("main", schema.as_str())
        .expect("list epochs");
    let p2 = epochs
        .iter()
        .find(|e| e.epoch == 2)
        .expect("ep 2")
        .period_id;
    let p3 = epochs
        .iter()
        .find(|e| e.epoch == 3)
        .expect("ep 3")
        .period_id;
    assert_eq!(p2, p_day1);
    assert_ne!(
        p3, p_day1,
        "scheduled rotation must NOT reuse pre-upgrade early-created period {p_day1}"
    );
    assert!(
        p3 >= (1u64 << 60),
        "fallback period {p3} must come from the disjoint forced range"
    );
}

struct FailOnMarkKeyring {
    inner: Arc<PostgresKeyring>,
    fail_mark_current: std::sync::atomic::AtomicBool,
    fail_mark_retired: std::sync::atomic::AtomicBool,
}

impl KeyringBackend for FailOnMarkKeyring {
    fn kind(&self) -> umbel_store_postgres::KeyringKind {
        self.inner.kind()
    }
    fn key_service_delay_days(&self) -> Option<u64> {
        self.inner.key_service_delay_days()
    }
    fn generation(&self) -> Result<u64, StoreError> {
        self.inner.generation()
    }
    fn root_key_info(&self) -> Result<umbel_store_postgres::RootKeyInfo, StoreError> {
        self.inner.root_key_info()
    }
    fn ensure_epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        period_id: u64,
    ) -> Result<umbel_store_postgres::EpochKey, StoreError> {
        self.inner
            .ensure_epoch_key(backend_id, schema_name, epoch, period_id)
    }
    fn ensure_epoch_key_in_allocation(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        allocation: PeriodAllocation,
    ) -> Result<(umbel_store_postgres::EpochKey, u64), StoreError> {
        self.inner
            .ensure_epoch_key_in_allocation(backend_id, schema_name, epoch, allocation)
    }
    fn ensure_epoch_key_in_allocation_detailed(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        allocation: PeriodAllocation,
    ) -> Result<umbel_store_postgres::EpochAllocOutcome, umbel_store_postgres::EpochAllocError>
    {
        self.inner.ensure_epoch_key_in_allocation_detailed(
            backend_id,
            schema_name,
            epoch,
            allocation,
        )
    }
    fn load_epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<umbel_store_postgres::EpochKey, StoreError> {
        self.inner.load_epoch_key(backend_id, schema_name, epoch)
    }
    fn mark_epoch_current(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<(), StoreError> {
        if self.fail_mark_current.swap(false, Ordering::SeqCst) {
            return Err(StoreError::Unavailable { retryable: true });
        }
        self.inner
            .mark_epoch_current(backend_id, schema_name, epoch)
    }
    fn mark_epoch_retired(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<(), StoreError> {
        if self.fail_mark_retired.swap(false, Ordering::SeqCst) {
            return Err(StoreError::Unavailable { retryable: true });
        }
        self.inner
            .mark_epoch_retired(backend_id, schema_name, epoch)
    }
    fn mark_epoch_retired_at(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        retired_at_ms: i64,
    ) -> Result<(), StoreError> {
        if self.fail_mark_retired.swap(false, Ordering::SeqCst) {
            return Err(StoreError::Unavailable { retryable: true });
        }
        self.inner
            .mark_epoch_retired_at(backend_id, schema_name, epoch, retired_at_ms)
    }
    fn destroy_epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<u64, StoreError> {
        self.inner.destroy_epoch_key(backend_id, schema_name, epoch)
    }
    fn resume_pending_destructions(&self) -> Result<usize, StoreError> {
        self.inner.resume_pending_destructions()
    }
    fn list_epochs(
        &self,
        backend_id: &str,
        schema_name: &str,
    ) -> Result<Vec<umbel_store_postgres::EpochEntryMeta>, StoreError> {
        self.inner.list_epochs(backend_id, schema_name)
    }
    fn list_all_live_epoch_keys(
        &self,
    ) -> Result<std::collections::HashSet<(String, String, u64)>, StoreError> {
        self.inner.list_all_live_epoch_keys()
    }
    fn max_period_id(&self, backend_id: &str) -> Result<u64, StoreError> {
        self.inner.max_period_id(backend_id)
    }
    fn get_or_create_long_lived(
        &self,
        name: &str,
    ) -> Result<zeroize::Zeroizing<[u8; 32]>, StoreError> {
        self.inner.get_or_create_long_lived(name)
    }
    fn load_long_lived(
        &self,
        name: &str,
    ) -> Result<Option<zeroize::Zeroizing<[u8; 32]>>, StoreError> {
        self.inner.load_long_lived(name)
    }
    fn import_long_lived(&self, name: &str, key: &[u8; 32]) -> Result<(), StoreError> {
        self.inner.import_long_lived(name, key)
    }
    fn import_extended_long_lived(
        &self,
        name: &str,
        key: &[u8],
        required_move: Option<(
            &str,
            &str,
            Option<&umbel_store_postgres::StateAuthorityProof>,
        )>,
    ) -> Result<(), StoreError> {
        self.inner
            .import_extended_long_lived(name, key, required_move)
    }
    fn get_or_create_extended_long_lived(
        &self,
        name: &str,
    ) -> Result<zeroize::Zeroizing<Vec<u8>>, StoreError> {
        self.inner.get_or_create_extended_long_lived(name)
    }
    fn load_extended_long_lived(
        &self,
        name: &str,
    ) -> Result<Option<zeroize::Zeroizing<Vec<u8>>>, StoreError> {
        self.inner.load_extended_long_lived(name)
    }
    fn record_backup_verified(&self, verified_at_ms: i64) -> Result<(), StoreError> {
        self.inner.record_backup_verified(verified_at_ms)
    }
    fn record_backup_verified_if_current(
        &self,
        verified_at_ms: i64,
        snapshot: &umbel_store_postgres::VerifiedBackupSnapshot,
    ) -> Result<(), StoreError> {
        self.inner
            .record_backup_verified_if_current(verified_at_ms, snapshot)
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

/// Blocker 7: `rekey_on_demand` must preserve committed space-head advance when `mark_epoch_current`
/// fails AND preserve committed batch counts / rotated rows when `mark_epoch_retired` fails.
#[test]
fn rekey_on_demand_preserves_progress_when_mark_current_or_mark_retired_fails() {
    let content = PgCluster::start().expect("start content cluster");
    let keyring_pg = PgCluster::start().expect("start keyring cluster");
    let clock = Arc::new(TestClock::new(T0_MS));
    let clock_dyn: Arc<dyn PgClock> = clock.clone();

    let (kr_pool, kr_admin) = open_runtime_and_admin(&keyring_pg);
    migrate_keyring(&kr_admin, keyring_pg.runtime().user()).expect("migrate keyring");
    let ks = Arc::new(TestKeyService::with_clock_and_delay(
        Arc::clone(&clock_dyn),
        0,
    ));
    let ks_dyn: Arc<dyn KeyService> = ks.clone();
    let pg_kr = Arc::new(
        PostgresKeyring::new(kr_pool, Arc::clone(&ks_dyn)).with_clock(Arc::clone(&clock_dyn)),
    );
    let naming = pg_kr.get_or_create_long_lived(NAMING_KEY).expect("naming");
    let _ = pg_kr.get_or_create_long_lived(ATTEST_KEY).expect("attest");
    let _ = pg_kr
        .get_or_create_long_lived(STATE_LOOKUP_KEY)
        .expect("state_lookup");
    let fault_kr = Arc::new(FailOnMarkKeyring {
        inner: Arc::clone(&pg_kr),
        fail_mark_current: std::sync::atomic::AtomicBool::new(false),
        fail_mark_retired: std::sync::atomic::AtomicBool::new(false),
    });
    let keyring = Arc::new(Keyring::with_reload_interval(
        fault_kr.clone() as Arc<dyn KeyringBackend>,
        Duration::from_millis(10),
    ));

    let (content_pool, content_admin) = open_runtime_and_admin(&content);
    migrate_meta(&content_admin, content.runtime().user()).expect("migrate meta");
    let schema = SchemaName::for_space(&naming, "alpha");
    migrate_space(
        &content_admin,
        &schema,
        content.runtime().user(),
        "st-alpha",
    )
    .expect("migrate space");
    let key_admin = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "alpha",
        schema.clone(),
        ROTATE_HOURS,
    )
    .with_clock(Arc::clone(&clock_dyn));
    assert_eq!(key_admin.initialize_epoch().expect("epoch 1"), 1);

    // Seed a document on epoch 1 so rewrapping rotates >= 1 row before retiring epoch 1.
    let ctx = PgSpaceContext::new(
        content_pool,
        Arc::clone(&keyring),
        "main",
        "alpha",
        schema,
        ROTATE_HOURS,
    );
    let docs = PgDocumentStore::new(ctx);
    let mut doc = samples::document(
        "notes/doc-1",
        &["space"],
        "hello epoch 1",
        "trace-mark-fail",
    );
    doc.space = "alpha".to_owned();
    doc.envelope.space = "alpha".to_owned();
    docs.put_document(doc, Expect::Any)
        .expect("put doc on epoch 1");

    // 1. Fail `mark_epoch_current` AFTER space head committed epoch 2.
    fault_kr.fail_mark_current.store(true, Ordering::SeqCst);
    let err_cur = key_admin
        .rekey_on_demand(true, RECOVERY_DAYS, None)
        .expect_err("mark_epoch_current failure must error");
    assert_eq!(
        err_cur.partial.started_epoch,
        Some(2),
        "committed started_epoch=2 must be preserved on post-commit mark_epoch_current failure"
    );
    assert_eq!(
        err_cur.partial.current_epoch, 2,
        "committed current_epoch=2 must be preserved on post-commit mark_epoch_current failure"
    );

    // 2. Now resume draining epoch 1 -> epoch 2, failing `mark_epoch_retired` AFTER batch commit.
    fault_kr.fail_mark_retired.store(true, Ordering::SeqCst);
    let err_ret = key_admin
        .rekey_on_demand(false, RECOVERY_DAYS, None)
        .expect_err("mark_epoch_retired failure must error");
    assert_eq!(
        err_ret.partial.batches_run, 1,
        "committed batch count must be preserved on post-commit mark_epoch_retired failure"
    );
    assert!(
        err_ret.partial.rotated_rows >= 1,
        "committed rotated_rows must be preserved on post-commit mark_epoch_retired failure"
    );
    assert_eq!(err_ret.partial.remaining_rows, Some(0));
}
