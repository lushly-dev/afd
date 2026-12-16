//! Recovery and partial-failure integration tests for Phase 6 step 8 keyring operations
//! (replayed metadata destructions, `files` pending `Destroying` epoch recovery reporting, and
//! `rotate_root_key_with_partial` committed-report preservation).

use std::fs;
use std::sync::Arc;
use std::sync::atomic::AtomicUsize;
use std::time::Duration;

use umbel_store::StoreError;
use umbel_store_postgres::{
    ATTEST_KEY, FilesKeyring, KeyService, KeyState, Keyring, KeyringBackend, NAMING_KEY, PgClock,
    PgKeyAdmin, PostgresKeyring, STATE_LOOKUP_KEY, SchemaName, TestClock, TestKeyService,
    host_key_name, migrate_keyring, migrate_meta, migrate_space, verify_pg_keyring_dump,
    verify_pg_keyring_pool,
};
use umbel_testkit_pg::PgCluster;

use crate::erasure_horizon_ops::FailNthDestroyKeyService;
use crate::support::{KEYRING_RELOAD, open_runtime_and_admin};

const T0_MS: i64 = 1_770_000_000_000;
const ROTATE_HOURS: u64 = 24;
const RECOVERY_DAYS: u64 = 30;

/// Move the keyring's own `retired_at` for `epochs` past the recovery window, leaving the
/// content side's timestamps (and so the rekey pre-pass's view of other epochs) untouched.
fn age_keyring_retirement(keyring_pg: &PgCluster, schema: &SchemaName, epochs: &[u64]) {
    let aged = T0_MS - i64::try_from(RECOVERY_DAYS + 1).unwrap() * 86_400_000;
    let list = epochs
        .iter()
        .map(u64::to_string)
        .collect::<Vec<_>>()
        .join(", ");
    keyring_pg
        .run_sql_socket(
            keyring_pg.superuser(),
            keyring_pg.database(),
            &format!(
                "UPDATE umbel_keyring.epoch_keys SET retired_at = {aged} \
                 WHERE schema_name = '{}' AND epoch IN ({list}) AND state = 'retired';",
                schema.as_str()
            ),
        )
        .expect("age keyring retirement");
}

/// `rekey_on_demand` reports replayed pending destructions from `umbel_meta.epochs` (including
/// partial progress before a later replay failure), and `rotate_root_key_with_partial` preserves
/// the committed `RootRotateReport` when post-commit old-root destruction fails.
#[test]
fn rekey_reports_replayed_destructions_and_root_rotate_preserves_committed_report() {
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
        fail_on_destroy: 3,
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
        KEYRING_RELOAD,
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
    key_admin
        .rekey_on_demand(true, RECOVERY_DAYS, None)
        .expect("epoch 2");
    key_admin
        .rekey_on_demand(true, RECOVERY_DAYS, None)
        .expect("epoch 3");
    key_admin
        .rekey_on_demand(true, RECOVERY_DAYS, None)
        .expect("epoch 4");

    // 1. Healthy replay: mark epoch 1 `'destroyed'` in `umbel_meta.epochs` while still present in
    // `umbel_keyring.epoch_keys`. Inside the recovery window (the keyring retired it at `T0_MS`)
    // `rekey_on_demand` must skip it (#3939); once the keyring's own `retired_at` is past the
    // window it must replay it and report `[1]`.
    content
        .run_sql_socket(
            content.superuser(),
            content.database(),
            &format!(
                "UPDATE umbel_meta.epochs SET state = 'destroyed', destroyed_at = {T0_MS} \
                 WHERE schema_name = '{}' AND epoch = 1;",
                schema.as_str()
            ),
        )
        .expect("mark epoch 1 destroyed in meta");
    let inside = key_admin
        .rekey_on_demand(false, RECOVERY_DAYS, None)
        .expect("replay inside the window is skipped, not failed");
    assert!(
        inside.destroyed_epochs.is_empty(),
        "a replayed destroy must wait out the recovery window: {inside:?}"
    );
    assert!(
        pg_kr.load_epoch_key("main", schema.as_str(), 1).is_ok(),
        "epoch 1 key must survive inside the recovery window"
    );
    age_keyring_retirement(&keyring_pg, &schema, &[1]);
    let replay_ok = key_admin
        .rekey_on_demand(false, RECOVERY_DAYS, None)
        .expect("healthy replay of epoch 1");
    assert_eq!(
        replay_ok.destroyed_epochs,
        vec![1],
        "replayed pending destruction must be reported in destroyed_epochs"
    );

    // 2. Partial failure during replay: mark epochs 2 and 3 `'destroyed'` in `umbel_meta.epochs`
    // while both still exist in `umbel_keyring.epoch_keys`. Replay destroys epoch 2 (destroy #2 ->
    // Ok) and fails on epoch 3's period key destruction (destroy #3 -> Err).
    content
        .run_sql_socket(
            content.superuser(),
            content.database(),
            &format!(
                "UPDATE umbel_meta.epochs SET state = 'destroyed', destroyed_at = {T0_MS} \
                 WHERE schema_name = '{}' AND epoch IN (2, 3);",
                schema.as_str()
            ),
        )
        .expect("mark epochs 2 & 3 destroyed in meta");
    age_keyring_retirement(&keyring_pg, &schema, &[2, 3]);
    let replay_err = key_admin
        .rekey_on_demand(false, RECOVERY_DAYS, None)
        .expect_err("3rd replay destroy fails");
    assert_eq!(
        replay_err.partial.destroyed_epochs,
        vec![2],
        "replayed destruction of epoch 2 must be preserved on later replay failure"
    );
    assert_eq!(
        replay_err.partial.uncertain_destroyed_epochs,
        vec![3],
        "epoch 3 whose replay failed must be named in uncertain_destroyed_epochs"
    );

    // Next retry finishes the pending period-key destruction from epoch 3 (destroy #4 -> Ok).
    key_admin
        .rekey_on_demand(false, RECOVERY_DAYS, None)
        .expect("retry completes pending period-key destruction");
    let pending_left = keyring_pg
        .run_sql_socket(
            keyring_pg.superuser(),
            keyring_pg.database(),
            "SELECT count(*) FROM umbel_keyring.period_keys WHERE state = 'destroying';",
        )
        .expect("count destroying period keys");
    assert_eq!(pending_left.trim(), "0");

    // 3. Fail `destroy` on post-commit old root destruction -> `rotate_root_key_with_partial`
    // MUST return the committed `RootRotateReport` with `commit_unknown == false`.
    let prev_root = pg_kr
        .root_key_info()
        .expect("info before root rotate")
        .handle
        .expect("root handle");
    let root_ks = Arc::new(FailNthDestroyKeyService {
        inner: Arc::clone(&inner_ks),
        destroy_calls: AtomicUsize::new(0),
        fail_on_destroy: 1,
    });
    let root_pg_kr = PostgresKeyring::new(pg_kr.pool().clone(), root_ks as Arc<dyn KeyService>)
        .with_clock(Arc::clone(&clock_dyn));
    let root_err = root_pg_kr
        .rotate_root_key_with_partial(&kr_admin)
        .expect_err("post-commit old root destroy fails");
    assert!(!root_err.commit_unknown);
    let committed = root_err
        .committed
        .expect("committed RootRotateReport must be preserved on post-commit destroy failure");
    assert_eq!(committed.previous_handle, prev_root);
    assert_ne!(committed.new_handle, prev_root);
    assert_eq!(committed.previous_state, Some(KeyState::Active));
    assert!(committed.rewrapped_count >= 3);
    assert_eq!(
        pg_kr.root_key_info().expect("info after").handle,
        Some(committed.new_handle)
    );
}

/// On the `files` backend, if a prior run crashed leaving an epoch in `destroying` state,
/// `rekey_on_demand` resumes wiping it and MUST report that epoch in `destroyed_epochs` rather
/// than silently dropping its identity.
#[test]
fn files_rekey_reports_resumed_destroying_epoch_in_destroyed_epochs() {
    let content = PgCluster::start().expect("start content cluster");
    let files_dir = tempfile::tempdir().expect("files keyring dir");
    let clock = Arc::new(TestClock::new(T0_MS));
    let clock_dyn: Arc<dyn PgClock> = clock.clone();

    let files_kr = Arc::new(
        FilesKeyring::open_with_clock(files_dir.path(), Arc::clone(&clock_dyn))
            .expect("open files"),
    );
    let naming = files_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("naming");
    let _ = files_kr
        .get_or_create_long_lived(ATTEST_KEY)
        .expect("attest");
    let _ = files_kr
        .get_or_create_long_lived(STATE_LOOKUP_KEY)
        .expect("state_lookup");
    let keyring = Arc::new(Keyring::with_reload_interval(
        files_kr.clone() as Arc<dyn KeyringBackend>,
        KEYRING_RELOAD,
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
    key_admin
        .rekey_on_demand(true, RECOVERY_DAYS, None)
        .expect("epoch 2");

    // Simulate a crash mid-destruction of epoch 1 in `files` keyring (`state = "destroying"` in
    // `state.json`, while the epoch 1 key file still exists on disk).
    let state_path = files_dir.path().join("state.json");
    let raw = fs::read_to_string(&state_path).expect("read state.json");
    let patched = raw.replacen("\"state\": \"retired\"", "\"state\": \"destroying\"", 1);
    assert_ne!(raw, patched, "expected retired epoch 1 entry in state.json");
    fs::write(&state_path, patched).expect("write destroying state.json");

    let outcome = key_admin
        .rekey_on_demand(false, RECOVERY_DAYS, None)
        .expect("rekey resumes destroying files epoch");
    assert_eq!(
        outcome.destroyed_epochs,
        vec![1],
        "resumed `Destroying` files epoch must be reported in destroyed_epochs"
    );
    assert!(
        files_kr
            .list_epochs("main", schema.as_str())
            .expect("list")
            .iter()
            .all(|e| e.epoch != 1),
        "epoch 1 must be wiped and removed from files keyring"
    );
}

/// Deterministic COMMIT-time failure tests (`DEFERRABLE INITIALLY DEFERRED` constraint trigger)
/// proving `pg_xact_status` reconciles aborted COMMIT cleanly for both `rotate_root_key_with_partial`
/// and `rotate_host_keys_with_partial`, plus backup verification rejection of forged `destroying`
/// periods, missing unfinished root destructions, and `retired` current epochs.
#[test]
fn deferred_commit_abort_reconciles_cleanly_and_pg_verify_checks_periods_roots_and_states() {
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
    let _ = pg_kr
        .get_or_create_long_lived(&host_key_name("approval"))
        .expect("host:approval");
    let schema = SchemaName::for_space(&naming, "alpha");
    let _ = pg_kr
        .ensure_epoch_key("main", schema.as_str(), 1, 1)
        .expect("epoch 1");
    pg_kr
        .mark_epoch_current("main", schema.as_str(), 1)
        .expect("epoch 1 current");

    // 1. Install a DEFERRABLE INITIALLY DEFERRED constraint trigger on `umbel_keyring.state` that
    //    raises an exception when deferred constraints are flushed (`SET CONSTRAINTS ALL IMMEDIATE`
    //    before `COMMIT`). Both rotations must roll back cleanly and destroy the unused handle.
    keyring_pg
        .run_sql_socket(
            keyring_pg.superuser(),
            keyring_pg.database(),
            "CREATE OR REPLACE FUNCTION umbel_keyring.fail_on_commit() RETURNS trigger AS $$ \
             BEGIN RAISE EXCEPTION 'injected deferred constraint abort'; END; \
             $$ LANGUAGE plpgsql; \
             CREATE CONSTRAINT TRIGGER trig_fail_commit AFTER UPDATE ON umbel_keyring.state \
             DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION umbel_keyring.fail_on_commit();",
        )
        .expect("install deferred constraint trigger");

    let root_before = pg_kr
        .root_key_info()
        .expect("root before")
        .handle
        .expect("root handle");
    let root_err = pg_kr
        .rotate_root_key_with_partial(&kr_admin)
        .expect_err("deferred constraint abort must fail root rotation");
    assert!(
        root_err.committed.is_none() && !root_err.commit_unknown,
        "pre-commit deferred constraint rollback must classify cleanly: {root_err:?}"
    );
    assert!(
        root_err.attempted_new_handle.is_none(),
        "cleanly destroyed unused root handle should not be reported as orphaned"
    );
    assert_eq!(
        pg_kr.root_key_info().expect("root after").handle,
        Some(root_before.clone()),
        "live root handle must remain unchanged after deferred constraint rollback"
    );

    let host_err = pg_kr
        .rotate_host_keys_with_partial(&kr_admin)
        .expect_err("deferred constraint abort must fail host rotation");
    assert!(
        !host_err.committed && !host_err.commit_unknown && host_err.affected_keys.is_empty(),
        "pre-commit deferred constraint rollback must classify host rotation cleanly: {host_err:?}"
    );

    // Drop the deferred trigger so normal operations resume.
    keyring_pg
        .run_sql_socket(
            keyring_pg.superuser(),
            keyring_pg.database(),
            "DROP TRIGGER trig_fail_commit ON umbel_keyring.state; \
             DROP FUNCTION umbel_keyring.fail_on_commit();",
        )
        .expect("drop trigger");

    // 2. Verify PG backup checks for:
    //    (a) forged `destroying` period handle not in live retired periods,
    //    (b) live `current` epoch marked `retired` in backup copy,
    //    (c) missing unfinished live `pending_key_destructions` root row.
    let tmp = tempfile::tempdir().expect("tempdir");
    let su = keyring_pg.superuser();
    let pg_dump = keyring_pg
        .binaries()
        .pg_dump()
        .expect("pg_dump binary must be installed alongside postgres");
    let dump_out = std::process::Command::new(pg_dump)
        .args([
            "-h",
            keyring_pg.socket_dir().to_str().expect("utf8"),
            "-p",
            &keyring_pg.port().to_string(),
            "-U",
            su.user(),
            "--schema=umbel_keyring",
            "--inserts",
            keyring_pg.database(),
        ])
        .env("PGPASSWORD", su.password())
        .env("PGSSLMODE", "disable")
        .output()
        .expect("pg_dump");
    assert!(dump_out.status.success());
    let base_sql = String::from_utf8(dump_out.stdout).expect("utf8 dump");
    let expected = vec![("main".to_owned(), schema.as_str().to_owned(), 1)];
    let live_ctx = pg_kr.live_verify_context().expect("live ctx");

    // (a) Forged `destroying` period row pointing at an active foreign period handle.
    let foreign_period = ks.create("umbel-p-foreign-active").expect("foreign period");
    let forged_p_sql = format!(
        "{base_sql}\nINSERT INTO umbel_keyring.period_keys VALUES ('main', 999, '{}', 'destroying', {T0_MS}, NULL);\n",
        foreign_period.as_str()
    );
    let forged_p_path = tmp.path().join("forged-period.sql");
    fs::write(&forged_p_path, &forged_p_sql).unwrap();
    assert!(
        matches!(
            verify_pg_keyring_dump(
                &forged_p_path,
                ks_dyn.as_ref(),
                &naming,
                &expected,
                &live_ctx
            ),
            Err(StoreError::Corrupt(_))
        ),
        "forged destroying period handle not in live retired periods must be rejected"
    );

    // (b) Live `current` epoch 1 marked `retired` in backup copy.
    // Mutate only the `INSERT INTO umbel_keyring.epoch_keys` row (avoiding `'current'` inside
    // `CREATE FUNCTION umbel_keyring.epoch_mark_current` DDL).
    let mut replaced_epoch_row = false;
    let retired_cur_sql: String = base_sql
        .split_inclusive('\n')
        .map(|line| {
            if !replaced_epoch_row
                && line.starts_with("INSERT INTO umbel_keyring.epoch_keys ")
                && line.contains("'current'")
            {
                replaced_epoch_row = true;
                line.replacen("'current'", "'retired'", 1)
            } else {
                line.to_owned()
            }
        })
        .collect();
    assert!(
        replaced_epoch_row,
        "expected INSERT INTO umbel_keyring.epoch_keys with 'current'"
    );
    assert_ne!(retired_cur_sql, base_sql);
    let retired_cur_path = tmp.path().join("retired-current.sql");
    fs::write(&retired_cur_path, &retired_cur_sql).unwrap();
    assert!(
        matches!(
            verify_pg_keyring_dump(
                &retired_cur_path,
                ks_dyn.as_ref(),
                &naming,
                &expected,
                &live_ctx
            ),
            Err(StoreError::Corrupt(_))
        ),
        "backup marking live current epoch as retired must be rejected"
    );

    // (c) Simulate an unfinished live root destruction and prove a backup omitting it fails BOTH
    //     `verify_pg_keyring_dump` AND `record_backup_verified_if_current`.
    let clean_path = tmp.path().join("clean.sql");
    fs::write(&clean_path, &base_sql).unwrap();
    let clean_rep =
        verify_pg_keyring_dump(&clean_path, ks_dyn.as_ref(), &naming, &expected, &live_ctx)
            .expect("clean dump verifies before unfinished root");
    let retiring_root = ks
        .create("umbel-root-unfinished-live")
        .expect("create retiring root");
    keyring_pg
        .run_sql_socket(
            keyring_pg.superuser(),
            keyring_pg.database(),
            &format!(
                "INSERT INTO umbel_keyring.pending_key_destructions \
                 (key_handle, kind, created_at, destroyed_at) VALUES ('{}', 'root', {T0_MS}, NULL);",
                retiring_root.as_str()
            ),
        )
        .expect("insert unfinished live root destruction");
    let ctx_with_unfinished = pg_kr.live_verify_context().expect("ctx with unfinished");
    assert!(
        matches!(
            verify_pg_keyring_dump(
                &clean_path,
                ks_dyn.as_ref(),
                &naming,
                &expected,
                &ctx_with_unfinished,
            ),
            Err(StoreError::Corrupt(_))
        ),
        "backup missing unfinished live pending_key_destructions row must be rejected"
    );
    let commit_err = pg_kr.record_backup_verified_if_current(T0_MS + 1000, &clean_rep.snapshot());
    assert!(
        matches!(commit_err, Err(StoreError::Conflict { .. })),
        "record_backup_verified_if_current must reject snapshot missing unfinished live root: {commit_err:?}"
    );
}

/// On a shared `FilesKeyring`, space A's leased `rekey_on_demand` and maintenance scheduler cycle
/// MUST scope pending `destroying` epoch recovery strictly to space A without wiping space B's
/// pending epoch or swallowing space B's destruction receipt.
#[test]
fn files_two_space_scoped_recovery_preserves_sibling_space_receipt() {
    let content = PgCluster::start().expect("start content cluster");
    let files_dir = tempfile::tempdir().expect("files keyring dir");
    let clock = Arc::new(TestClock::new(T0_MS));
    let clock_dyn: Arc<dyn PgClock> = clock.clone();

    let files_kr = Arc::new(
        FilesKeyring::open_with_clock(files_dir.path(), Arc::clone(&clock_dyn))
            .expect("open files"),
    );
    let naming = files_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("naming");
    let _ = files_kr
        .get_or_create_long_lived(ATTEST_KEY)
        .expect("attest");
    let _ = files_kr
        .get_or_create_long_lived(STATE_LOOKUP_KEY)
        .expect("state_lookup");
    let keyring = Arc::new(Keyring::with_reload_interval(
        files_kr.clone() as Arc<dyn KeyringBackend>,
        KEYRING_RELOAD,
    ));

    let (content_pool, content_admin) = open_runtime_and_admin(&content);
    migrate_meta(&content_admin, content.runtime().user()).expect("migrate meta");
    let schema_a = SchemaName::for_space(&naming, "alpha");
    let schema_b = SchemaName::for_space(&naming, "beta");
    migrate_space(
        &content_admin,
        &schema_a,
        content.runtime().user(),
        "st-alpha",
    )
    .expect("migrate alpha");
    migrate_space(
        &content_admin,
        &schema_b,
        content.runtime().user(),
        "st-beta",
    )
    .expect("migrate beta");

    let admin_a = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "alpha",
        schema_a.clone(),
        ROTATE_HOURS,
    )
    .with_clock(Arc::clone(&clock_dyn));
    let admin_b = PgKeyAdmin::new(
        content_pool,
        Arc::clone(&keyring),
        "main",
        "beta",
        schema_b.clone(),
        ROTATE_HOURS,
    )
    .with_clock(Arc::clone(&clock_dyn));

    assert_eq!(admin_a.initialize_epoch().expect("a ep1"), 1);
    assert_eq!(admin_b.initialize_epoch().expect("b ep1"), 1);
    admin_a
        .rekey_on_demand(true, RECOVERY_DAYS, None)
        .expect("a ep2");
    admin_b
        .rekey_on_demand(true, RECOVERY_DAYS, None)
        .expect("b ep2");

    // Mark ONLY beta's epoch 1 as `"destroying"` in `state.json`.
    let state_path = files_dir.path().join("state.json");
    let mut state_val: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&state_path).expect("read state")).unwrap();
    let beta_key = format!("main/{}/1", schema_b.as_str());
    state_val["epochs"][&beta_key]["state"] = serde_json::json!("destroying");
    fs::write(&state_path, serde_json::to_vec_pretty(&state_val).unwrap()).expect("write state");

    // Run BOTH forced `rekey_on_demand` and a maintenance cycle on space A (`alpha`).
    let a_rekey = admin_a
        .rekey_on_demand(true, RECOVERY_DAYS, None)
        .expect("alpha forced rekey");
    assert!(
        a_rekey.destroyed_epochs.is_empty(),
        "alpha must not report or destroy beta's pending epoch: {a_rekey:?}"
    );
    let a_maint = admin_a
        .try_run_maintenance_cycle(RECOVERY_DAYS, 4, Duration::from_millis(1), None)
        .expect("alpha maintenance cycle");
    assert!(
        a_maint.destroyed_epochs.is_empty(),
        "alpha scheduler cycle must not touch beta's pending epoch: {a_maint:?}"
    );

    // Beta's epoch 1 must STILL be pending `"destroying"` on disk until beta itself runs!
    let mid_state: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&state_path).expect("read mid state")).unwrap();
    assert_eq!(
        mid_state["epochs"][&beta_key]["state"].as_str(),
        Some("destroying"),
        "alpha must leave beta's pending destroying epoch intact"
    );

    // Now beta runs its own `rekey_on_demand` and receives its own destruction receipt `[1]`.
    let b_rekey = admin_b
        .rekey_on_demand(false, RECOVERY_DAYS, None)
        .expect("beta resumes its own pending destruction");
    assert_eq!(
        b_rekey.destroyed_epochs,
        vec![1],
        "beta must receive its own destruction receipt"
    );
}

/// Verify PostgreSQL backup checks for:
/// 1. `destroyed` period rows whose key is still `Active` in `KeyService` (must fail closed),
/// 2. omitted unfinished live `destroying` period rows (both dump verify AND conditional commit),
/// 3. retired epochs with missing or backdated `retired_at`,
/// 4. duplicate primary-key rows on a restored PostgreSQL keyring pool without PK constraints.
#[test]
fn pg_verify_checks_destroyed_periods_retired_at_and_restored_pool_duplicates() {
    let keyring_pg = PgCluster::start().expect("start keyring cluster");
    let copy_pg = PgCluster::start().expect("start restored copy cluster");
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
    let schema = SchemaName::for_space(&naming, "alpha");
    let _ = pg_kr
        .ensure_epoch_key("main", schema.as_str(), 1, 1)
        .expect("ep 1");
    pg_kr
        .mark_epoch_current("main", schema.as_str(), 1)
        .expect("cur 1");
    let _ = pg_kr
        .ensure_epoch_key("main", schema.as_str(), 2, 2)
        .expect("ep 2");
    pg_kr
        .mark_epoch_current("main", schema.as_str(), 2)
        .expect("cur 2");
    clock.advance_ms(5_000);
    pg_kr
        .mark_epoch_retired("main", schema.as_str(), 1)
        .expect("ret 1");

    let expected = vec![
        ("main".to_owned(), schema.as_str().to_owned(), 1),
        ("main".to_owned(), schema.as_str().to_owned(), 2),
    ];

    let dump_sql = || {
        let su = keyring_pg.superuser();
        let pg_dump = keyring_pg
            .binaries()
            .pg_dump()
            .expect("pg_dump binary must be installed alongside postgres");
        let out = std::process::Command::new(pg_dump)
            .args([
                "-h",
                keyring_pg.socket_dir().to_str().expect("utf8"),
                "-p",
                &keyring_pg.port().to_string(),
                "-U",
                su.user(),
                "--schema=umbel_keyring",
                "--inserts",
                keyring_pg.database(),
            ])
            .env("PGPASSWORD", su.password())
            .env("PGSSLMODE", "disable")
            .output()
            .expect("pg_dump");
        assert!(out.status.success());
        String::from_utf8(out.stdout).expect("utf8")
    };

    let tmp = tempfile::tempdir().expect("tempdir");
    let base_sql = dump_sql();
    let clean_path = tmp.path().join("clean.sql");
    fs::write(&clean_path, &base_sql).unwrap();
    let base_ctx = pg_kr.live_verify_context().expect("base ctx");
    let base_report =
        verify_pg_keyring_dump(&clean_path, ks_dyn.as_ref(), &naming, &expected, &base_ctx)
            .expect("clean dump verifies");

    // 1. Tamper retired epoch 1's `retired_at` to NULL and to a backdated timestamp.
    let retired_ts = T0_MS + 5_000;
    let null_retired_sql = base_sql.replacen(&format!("{retired_ts});"), "NULL);", 1);
    assert_ne!(null_retired_sql, base_sql);
    let null_path = tmp.path().join("null-retired.sql");
    fs::write(&null_path, &null_retired_sql).unwrap();
    assert!(
        matches!(
            verify_pg_keyring_dump(&null_path, ks_dyn.as_ref(), &naming, &expected, &base_ctx),
            Err(StoreError::Corrupt(_))
        ),
        "retired epoch with NULL retired_at must be rejected"
    );

    let early_retired_sql = base_sql.replacen(
        &format!("{retired_ts});"),
        &format!("{});", retired_ts - 86_400_000),
        1,
    );
    let early_path = tmp.path().join("early-retired.sql");
    fs::write(&early_path, &early_retired_sql).unwrap();
    assert!(
        matches!(
            verify_pg_keyring_dump(&early_path, ks_dyn.as_ref(), &naming, &expected, &base_ctx),
            Err(StoreError::Corrupt(_))
        ),
        "retired epoch with backdated retired_at must be rejected"
    );

    // 2. Insert an unfinished live `destroying` period whose key is still `Active` in `ks`.
    let pending_period_h = ks.create("umbel-p-unfinished").expect("create period");
    keyring_pg
        .run_sql_socket(
            keyring_pg.superuser(),
            keyring_pg.database(),
            &format!(
                "INSERT INTO umbel_keyring.period_keys \
                 (backend_id, period_id, key_handle, state, created_at, destroyed_at) \
                 VALUES ('main', 77, '{}', 'destroying', {T0_MS}, NULL);",
                pending_period_h.as_str()
            ),
        )
        .expect("insert live destroying period");
    let ctx_with_period = pg_kr.live_verify_context().expect("ctx with period");

    // (a) Backup omitting the unfinished live `destroying` period must fail BOTH verify AND commit.
    assert!(
        matches!(
            verify_pg_keyring_dump(
                &clean_path,
                ks_dyn.as_ref(),
                &naming,
                &expected,
                &ctx_with_period
            ),
            Err(StoreError::Corrupt(_))
        ),
        "backup omitting unfinished live destroying period must be rejected"
    );
    assert!(
        matches!(
            pg_kr.record_backup_verified_if_current(T0_MS + 10_000, &base_report.snapshot()),
            Err(StoreError::Conflict { .. })
        ),
        "record_backup_verified_if_current must reject snapshot omitting live destroying period"
    );

    // (b) Backup marking that still-Active period as `'destroyed'` must fail closed via KeyService.
    let fake_destroyed_sql = format!(
        "{base_sql}\nINSERT INTO umbel_keyring.period_keys VALUES ('main', 77, '{}', 'destroyed', {T0_MS}, {retired_ts});\n",
        pending_period_h.as_str()
    );
    let fake_destroyed_path = tmp.path().join("fake-destroyed-period.sql");
    fs::write(&fake_destroyed_path, &fake_destroyed_sql).unwrap();
    assert!(
        matches!(
            verify_pg_keyring_dump(
                &fake_destroyed_path,
                ks_dyn.as_ref(),
                &naming,
                &expected,
                &ctx_with_period
            ),
            Err(StoreError::Corrupt(_))
        ),
        "copy marking still-active period key as `destroyed` must fail KeyService check"
    );

    // (c) Completed `destroyed` period with no epoch rows must also be covered by both dump and
    //     restored-pool verifiers AND by `record_backup_verified_if_current` (omitting it would
    //     allow period-ID reuse after restore).
    let with_77_sql = dump_sql();
    let with_77_path = tmp.path().join("with-77-only.sql");
    fs::write(&with_77_path, &with_77_sql).unwrap();
    let report_with_77 = verify_pg_keyring_dump(
        &with_77_path,
        ks_dyn.as_ref(),
        &naming,
        &expected,
        &ctx_with_period,
    )
    .expect("dump including live destroying period 77 verifies before period 78 is added");

    let done_period_h = ks.create("umbel-p-destroyed").expect("create period 78");
    assert_eq!(
        ks.destroy(&done_period_h).expect("destroy period 78").state,
        umbel_store_postgres::KeyState::Destroyed
    );
    keyring_pg
        .run_sql_socket(
            keyring_pg.superuser(),
            keyring_pg.database(),
            &format!(
                "INSERT INTO umbel_keyring.period_keys \
                 (backend_id, period_id, key_handle, state, created_at, destroyed_at) \
                 VALUES ('main', 78, '{}', 'destroyed', {T0_MS}, {retired_ts});",
                done_period_h.as_str()
            ),
        )
        .expect("insert completed destroyed period");
    let ctx_with_period = pg_kr
        .live_verify_context()
        .expect("ctx with destroyed period");
    assert!(
        matches!(
            pg_kr.record_backup_verified_if_current(T0_MS + 10_000, &report_with_77.snapshot()),
            Err(StoreError::Conflict { .. })
        ),
        "record_backup_verified_if_current must reject snapshot omitting completed destroyed period 78"
    );

    // 3. Full dump containing both `destroying` (77) and `destroyed` (78) periods verifies; a dump
    //    omitting ONLY the completed `destroyed` period row fails closed.
    let full_sql = dump_sql();
    let full_dump_path = tmp.path().join("full.sql");
    fs::write(&full_dump_path, &full_sql).unwrap();
    verify_pg_keyring_dump(
        &full_dump_path,
        ks_dyn.as_ref(),
        &naming,
        &expected,
        &ctx_with_period,
    )
    .expect("full dump with destroying and destroyed periods verifies");

    let missing_done_sql: String = full_sql
        .lines()
        .filter(|l| !l.contains(done_period_h.as_str()))
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";
    let missing_done_path = tmp.path().join("missing-destroyed-period.sql");
    fs::write(&missing_done_path, &missing_done_sql).unwrap();
    let missing_done_err = verify_pg_keyring_dump(
        &missing_done_path,
        ks_dyn.as_ref(),
        &naming,
        &expected,
        &ctx_with_period,
    )
    .expect_err("dump omitting completed destroyed period must be rejected");
    assert!(
        matches!(
            missing_done_err,
            StoreError::Corrupt(ref m) if m.contains("retired/destroyed live period_keys")
        ),
        "expected Corrupt citing retired/destroyed period_keys, got {missing_done_err:?}"
    );
    let copy_su = copy_pg.superuser();
    let restore_out = std::process::Command::new(copy_pg.binaries().psql())
        .args([
            "-v",
            "ON_ERROR_STOP=1",
            "-h",
            copy_pg.socket_dir().to_str().expect("utf8"),
            "-p",
            &copy_pg.port().to_string(),
            "-U",
            copy_su.user(),
            "-d",
            copy_pg.database(),
            "-f",
            full_dump_path.to_str().expect("utf8"),
        ])
        .env("PGPASSWORD", copy_su.password())
        .env("PGSSLMODE", "disable")
        .output()
        .expect("run psql restore");
    assert!(
        restore_out.status.success(),
        "psql restore failed: {}",
        String::from_utf8_lossy(&restore_out.stderr)
    );
    copy_pg
        .run_sql_socket(
            copy_pg.superuser(),
            copy_pg.database(),
            &format!(
                "GRANT USAGE ON SCHEMA umbel_keyring TO \"{rt}\"; \
                 GRANT SELECT ON ALL TABLES IN SCHEMA umbel_keyring TO \"{rt}\";",
                rt = copy_pg.runtime().user()
            ),
        )
        .expect("grant read on restored copy");
    let (copy_pool, _) = open_runtime_and_admin(&copy_pg);
    verify_pg_keyring_pool(
        &copy_pool,
        ks_dyn.as_ref(),
        &naming,
        &expected,
        &ctx_with_period,
    )
    .expect("clean restored pool verifies");

    // 4. Isolated restored-database schema/RLS/ACL/persistence/constraint/index tampering suite.
    super::erasure_horizon::assert_restored_pool_rejects_schema_tampering(
        &copy_pg,
        &copy_pool,
        &full_dump_path,
        ks_dyn.as_ref(),
        &naming,
        &expected,
        &ctx_with_period,
    );

    // 5. Independently rotated epoch key (valid ciphertext wrapping DIFFERENT 32-byte key under
    //    the same live period key & AAD) MUST be rejected by fingerprint comparison!
    let p1_handle_str = keyring_pg
        .run_sql_socket(
            keyring_pg.superuser(),
            keyring_pg.database(),
            "SELECT key_handle FROM umbel_keyring.period_keys WHERE backend_id = 'main' AND period_id = 1;",
        )
        .expect("query period 1 handle");
    let p1_h = umbel_store_postgres::KeyHandle::parse(p1_handle_str.trim()).expect("parse p1");
    let orig_ep1_hex = keyring_pg
        .run_sql_socket(
            keyring_pg.superuser(),
            keyring_pg.database(),
            &format!(
                "SELECT encode(wrapped_key, 'hex') FROM umbel_keyring.epoch_keys \
                 WHERE backend_id = 'main' AND schema_name = '{}' AND epoch = 1;",
                schema.as_str()
            ),
        )
        .expect("query ep1 wrapped hex");
    let orig_ep1_hex = orig_ep1_hex.trim();
    let ep1_aad = umbel_store::canonical_json(&serde_json::json!([
        "umbel-keyring-epoch/1",
        "main",
        schema.as_str(),
        1,
        1
    ]))
    .into_bytes();
    let alt_wrapped = ks
        .wrap(&p1_h, &[0xEEu8; 32], &ep1_aad)
        .expect("wrap alternate epoch key");
    let alt_hex: String = alt_wrapped.iter().map(|b| format!("{b:02x}")).collect();
    assert!(base_sql.contains(orig_ep1_hex));
    let swapped_key_sql = base_sql.replacen(orig_ep1_hex, &alt_hex, 1);
    let swapped_key_path = tmp.path().join("swapped-ep-key.sql");
    fs::write(&swapped_key_path, &swapped_key_sql).unwrap();
    assert!(
        matches!(
            verify_pg_keyring_dump(
                &swapped_key_path,
                ks_dyn.as_ref(),
                &naming,
                &expected,
                &base_ctx
            ),
            Err(StoreError::Corrupt(_))
        ),
        "backup wrapping different epoch key material under same period/AAD must be rejected"
    );
}

/// Regression test for PR 5 review Blockers 1 & 3:
/// 1. `rotate_root_key_with_options(&kr_admin, true)` rotates `state_lookup` -> `state_lookup_prev`
///    atomically inside the root-rewrap transaction, so even when post-commit old-root destruction
///    fails, `state_lookup_rotated == true`, both keys are wrapped under `new_handle`, and
///    `last_verified_at` is cleared. Standalone `rotate_state_lookup_key` also clears
///    `last_verified_at`.
/// 2. Root-rotation preflight replays ONLY `'root'` / `'root_alloc'` destructions and NEVER
///    destroys unscoped `period_keys` in `state = 'destroying'` (leaving period recovery to the
///    scoped, authority-fenced path).
#[test]
fn root_rotate_atomically_rotates_state_lookup_and_never_replays_unscoped_periods() {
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
    let pg_kr = PostgresKeyring::new(kr_pool.clone(), Arc::clone(&ks_dyn))
        .with_clock(Arc::clone(&clock_dyn));
    let _ = pg_kr.get_or_create_long_lived(NAMING_KEY).expect("naming");
    let _ = pg_kr.get_or_create_long_lived(ATTEST_KEY).expect("attest");
    let sl_v1 = pg_kr
        .get_or_create_long_lived(STATE_LOOKUP_KEY)
        .expect("state_lookup v1");

    // Seed a `period_keys` row in `destroying` state whose HSM handle is still Active.
    let destroying_period_h = ks
        .create("umbel-p-fenced-77")
        .expect("create period handle");
    keyring_pg
        .run_sql_socket(
            keyring_pg.superuser(),
            keyring_pg.database(),
            &format!(
                "INSERT INTO umbel_keyring.period_keys (backend_id, period_id, key_handle, state, created_at) \
                 VALUES ('state_b', 77, '{}', 'destroying', {T0_MS});",
                destroying_period_h.as_str()
            ),
        )
        .expect("seed destroying period row");

    // Stamp `last_verified_at` so we confirm atomic root + state_lookup rotation clears it.
    pg_kr
        .record_backup_verified(T0_MS + 100)
        .expect("stamp verified before");
    assert_eq!(
        pg_kr
            .root_key_info()
            .expect("info before")
            .last_verified_at_ms,
        Some(T0_MS + 100)
    );

    // Fail post-commit old-root destruction on call #1 via FailNthDestroyKeyService.
    let fail_ks = Arc::new(FailNthDestroyKeyService {
        inner: Arc::clone(&ks),
        destroy_calls: AtomicUsize::new(0),
        fail_on_destroy: 1,
    });
    let fail_pg_kr = PostgresKeyring::new(kr_pool, fail_ks as Arc<dyn KeyService>)
        .with_clock(Arc::clone(&clock_dyn));
    let err = fail_pg_kr
        .rotate_root_key_with_options(&kr_admin, true)
        .expect_err("post-commit old-root destroy fails");
    assert!(!err.commit_unknown);
    let committed = err
        .committed
        .expect("committed RootRotateReport preserved on post-commit destroy failure");
    assert!(
        committed.state_lookup_rotated,
        "state_lookup rotation must commit atomically inside root-rewrap tx"
    );
    assert!(!committed.state_lookup_prev_pending);
    assert_eq!(
        pg_kr
            .root_key_info()
            .expect("info after")
            .last_verified_at_ms,
        None,
        "root rotation must clear last_verified_at atomically"
    );

    // Confirm BOTH `state_lookup` (fresh) and `state_lookup_prev` (== sl_v1) are already committed
    // under the new root handle!
    let sl_v2 = pg_kr
        .load_long_lived(STATE_LOOKUP_KEY)
        .expect("load sl_v2")
        .expect("sl_v2 present");
    let sl_prev = pg_kr
        .load_long_lived(umbel_store_postgres::STATE_LOOKUP_PREV_KEY)
        .expect("load sl_prev")
        .expect("sl_prev present");
    assert_ne!(&*sl_v2, &*sl_v1);
    assert_eq!(&*sl_prev, &*sl_v1);

    // Blocker 3: root-rotation preflight MUST NOT have destroyed the unscoped `destroying` period!
    assert_eq!(
        ks.state(&destroying_period_h).expect("period state"),
        KeyState::Active,
        "root-rotation preflight must never destroy period_keys without scoped @state authority"
    );

    // Also verify standalone `rotate_state_lookup_key` clears `last_verified_at`.
    keyring_pg
        .run_sql_socket(
            keyring_pg.superuser(),
            keyring_pg.database(),
            "DELETE FROM umbel_keyring.long_lived_keys WHERE name = 'state_lookup_prev';",
        )
        .expect("clear prev for standalone rotate test");
    pg_kr
        .record_backup_verified(T0_MS + 200)
        .expect("stamp verified");
    let _ = pg_kr
        .rotate_state_lookup_key(&kr_admin)
        .expect("standalone rotate_state_lookup_key");
    assert_eq!(
        pg_kr
            .root_key_info()
            .expect("info after standalone lookup rotate")
            .last_verified_at_ms,
        None,
        "standalone rotate_state_lookup_key must clear last_verified_at"
    );
}

/// #3939: a content-side `destroyed` epoch whose keyring entry is retired inside the recovery
/// window survives every replay path (reopen, a rotation step, a rekey, a confirmed early
/// `destroyBefore`) until the keyring's own `retired_at` plus the window has passed. The window
/// runs from the keyring's timestamp, never the content side's: an entry the keyring did not yet
/// hold as retired is stamped retired at replay time and waits a full window from then.
#[test]
fn replayed_destroy_waits_out_recovery_window_from_keyring_retired_at() {
    // A stale `retired_at` from an earlier retirement that the replay must not reuse.
    space_replay_waits_out_the_keyring_window(Some(T0_MS - 40 * 86_400_000), false);
}

#[test]
fn replayed_destroy_of_a_never_retired_entry_waits_and_reports_incomplete() {
    space_replay_waits_out_the_keyring_window(None, false);
}

#[test]
fn replayed_destroy_stamped_by_the_confirmed_run_reports_incomplete() {
    space_replay_waits_out_the_keyring_window(None, true);
}

/// `confirmed_run_stamps`: the first run to find the content-side `destroyed` epoch is the
/// confirmed `destroyBefore` run itself, which stamps the keyring entry retired after its cutoff.
fn space_replay_waits_out_the_keyring_window(
    stale_retired_at: Option<i64>,
    confirmed_run_stamps: bool,
) {
    use umbel_store::KeyAdmin as _;
    use umbel_store_postgres::EpochState;

    const DAY_MS: i64 = 86_400_000;
    let stale = stale_retired_at.map_or_else(|| "NULL".to_owned(), |ts| ts.to_string());
    let content = PgCluster::start().expect("start content cluster");
    let keyring_pg = PgCluster::start().expect("start keyring cluster");
    let clock = Arc::new(TestClock::new(T0_MS));
    let clock_dyn: Arc<dyn PgClock> = clock.clone();

    let (kr_pool, kr_admin) = open_runtime_and_admin(&keyring_pg);
    migrate_keyring(&kr_admin, keyring_pg.runtime().user()).expect("migrate keyring");
    let ks: Arc<dyn KeyService> = Arc::new(TestKeyService::with_clock_and_delay(
        Arc::clone(&clock_dyn),
        0,
    ));
    let pg_kr = Arc::new(PostgresKeyring::new(kr_pool, ks).with_clock(Arc::clone(&clock_dyn)));
    let naming = pg_kr.get_or_create_long_lived(NAMING_KEY).expect("naming");
    let keyring = Arc::new(Keyring::with_reload_interval(
        pg_kr.clone() as Arc<dyn KeyringBackend>,
        KEYRING_RELOAD,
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
    let first = key_admin
        .rekey_on_demand(true, RECOVERY_DAYS, Some(T0_MS))
        .expect("epoch 2 retires epoch 1 at T0");
    assert!(
        first.destruction_completed,
        "an epoch this run retired is not one it was asked to destroy: {first:?}"
    );

    // The content side marks epoch 1 destroyed (retired at T0 there), while the keyring entry is
    // still `current`, as after a crash before the keyring caught up.
    content
        .run_sql_socket(
            content.superuser(),
            content.database(),
            &format!(
                "UPDATE umbel_meta.epochs SET state = 'destroyed', destroyed_at = {T0_MS} \
                 WHERE schema_name = '{}' AND epoch = 1;",
                schema.as_str()
            ),
        )
        .expect("mark epoch 1 destroyed in meta");
    keyring_pg
        .run_sql_socket(
            keyring_pg.superuser(),
            keyring_pg.database(),
            &format!(
                "UPDATE umbel_keyring.epoch_keys SET state = 'current', retired_at = {stale} \
                 WHERE schema_name = '{}' AND epoch = 1;",
                schema.as_str()
            ),
        )
        .expect("put the keyring entry back to current");
    let epoch1 = || {
        pg_kr
            .list_epochs("main", schema.as_str())
            .expect("list epochs")
            .into_iter()
            .find(|e| e.epoch == 1)
    };

    let stamped_at = if confirmed_run_stamps {
        T0_MS + 31 * DAY_MS
    } else {
        // T0 + 10 days: a rotation step stamps the keyring entry retired now and skips the
        // destroy.
        let stamped_at = clock.advance_days(10);
        let _ = key_admin.rotate_step(64).expect("rotation step");
        let entry = epoch1().expect("epoch 1 survives the rotation step");
        assert_eq!(entry.state, EpochState::Retired);
        assert_eq!(entry.retired_at, Some(stamped_at));
        stamped_at
    };

    // T0 + 31 days: past the window from the content side's T0, inside it from the keyring's.
    clock.set_ms(T0_MS + 31 * DAY_MS);
    if !confirmed_run_stamps {
        assert_eq!(key_admin.verify_current_epoch().expect("reopen"), 2);
        let rekey = key_admin
            .rekey_on_demand(false, RECOVERY_DAYS, None)
            .expect("rekey inside the keyring's window");
        assert!(
            rekey.destroyed_epochs.is_empty(),
            "rekey must not replay inside the window: {rekey:?}"
        );
    }
    // A cutoff a day back, so an entry the run itself stamps is retired after it.
    let early = key_admin
        .rekey_on_demand(false, RECOVERY_DAYS, Some(clock.now_ms() - DAY_MS))
        .expect("confirmed early destroyBefore");
    let entry = epoch1().expect("epoch 1 survives the confirmed run");
    assert_eq!(entry.state, EpochState::Retired);
    assert_eq!(entry.retired_at, Some(stamped_at));
    assert!(
        !early.destroyed_epochs.contains(&1),
        "a confirmed early destroy must not shortcut the replay window: {early:?}"
    );
    assert!(
        !early.destruction_completed,
        "a confirmed early destroy that leaves epoch 1 alive must not report completion: {early:?}"
    );
    let maint = key_admin
        .try_run_maintenance_cycle(RECOVERY_DAYS, 16, Duration::ZERO, None)
        .expect("maintenance inside the keyring's window");
    assert!(
        !maint.destroyed_epochs.contains(&1),
        "maintenance must not replay inside the window: {maint:?}"
    );
    assert!(epoch1().is_some(), "epoch 1 key survives inside the window");

    // Past the keyring's own window: the replay destroys the key.
    clock.set_ms(stamped_at + i64::try_from(RECOVERY_DAYS).unwrap() * DAY_MS + 1);
    let past = key_admin
        .rekey_on_demand(false, RECOVERY_DAYS, None)
        .expect("rekey past the window");
    if confirmed_run_stamps {
        // Epoch 2, retired by a rotation no later than epoch 1's stamp, is due too.
        assert_eq!(past.destroyed_epochs, vec![1, 2], "{past:?}");
    } else {
        assert_eq!(past.destroyed_epochs, vec![1], "{past:?}");
    }
    assert!(
        epoch1().is_none(),
        "epoch 1 key is destroyed past the window"
    );
    assert!(matches!(
        pg_kr.load_epoch_key("main", schema.as_str(), 1),
        Err(StoreError::EpochMissing { epoch: 1 })
    ));
}

/// #3939, `@state` mirror: the same recovery-window rule for a replayed `destroyed` intent.
#[test]
fn state_replayed_destroy_waits_out_recovery_window_from_keyring_retired_at() {
    use umbel_store_postgres::EpochState;

    const DAY_MS: i64 = 86_400_000;
    let stale = T0_MS - 40 * DAY_MS;
    let keyring_pg = PgCluster::start().expect("start keyring cluster");
    let state_pg = PgCluster::start().expect("start @state cluster");
    let clock = Arc::new(TestClock::new(T0_MS));
    let clock_dyn: Arc<dyn PgClock> = clock.clone();

    let (kr_pool, kr_admin) = open_runtime_and_admin(&keyring_pg);
    migrate_keyring(&kr_admin, keyring_pg.runtime().user()).expect("migrate keyring");
    let ks: Arc<dyn KeyService> = Arc::new(TestKeyService::with_clock_and_delay(
        Arc::clone(&clock_dyn),
        0,
    ));
    let pg_kr = Arc::new(PostgresKeyring::new(kr_pool, ks).with_clock(Arc::clone(&clock_dyn)));
    let naming = pg_kr.get_or_create_long_lived(NAMING_KEY).expect("naming");
    let _ = pg_kr.get_or_create_long_lived(ATTEST_KEY).expect("attest");
    let _ = pg_kr
        .get_or_create_long_lived(STATE_LOOKUP_KEY)
        .expect("state_lookup");
    let keyring = Arc::new(Keyring::with_reload_interval(
        pg_kr.clone() as Arc<dyn KeyringBackend>,
        KEYRING_RELOAD,
    ));

    let (state_pool, state_admin_conn) = open_runtime_and_admin(&state_pg);
    migrate_meta(&state_admin_conn, state_pg.runtime().user()).expect("migrate meta");
    let state_schema = SchemaName::for_space(&naming, umbel_store_postgres::STATE_SPACE_NAME);
    umbel_store_postgres::migrate_state(
        &state_admin_conn,
        &state_schema,
        state_pg.runtime().user(),
        "st-state",
    )
    .expect("migrate @state");
    let state_ctx = umbel_store_postgres::PgStateContext::new(
        state_pool,
        keyring,
        "main".to_owned(),
        state_schema.clone(),
        ROTATE_HOURS,
    );
    let admin =
        umbel_store_postgres::PgStateKeyAdmin::new(state_ctx).with_clock(Arc::clone(&clock_dyn));
    assert_eq!(admin.initialize_epoch().expect("@state epoch 1"), 1);
    admin
        .rekey_on_demand(true, RECOVERY_DAYS, None)
        .expect("epoch 2 retires epoch 1 at T0");

    state_pg
        .run_sql_socket(
            state_pg.superuser(),
            state_pg.database(),
            &format!(
                "UPDATE umbel_meta.epochs SET state = 'destroyed', destroyed_at = {T0_MS} \
                 WHERE schema_name = '{}' AND epoch = 1;",
                state_schema.as_str()
            ),
        )
        .expect("mark @state epoch 1 destroyed in meta");
    keyring_pg
        .run_sql_socket(
            keyring_pg.superuser(),
            keyring_pg.database(),
            &format!(
                "UPDATE umbel_keyring.epoch_keys SET state = 'current', retired_at = {stale} \
                 WHERE schema_name = '{}' AND epoch = 1;",
                state_schema.as_str()
            ),
        )
        .expect("put the keyring entry back to current with a stale retired_at");
    let epoch1 = || {
        pg_kr
            .list_epochs("main", state_schema.as_str())
            .expect("list epochs")
            .into_iter()
            .find(|e| e.epoch == 1)
    };

    let stamped_at = clock.advance_days(10);
    let _ = admin.rotate_step(64).expect("rotation step");
    let entry = epoch1().expect("epoch 1 survives the rotation step");
    assert_eq!(entry.state, EpochState::Retired);
    assert_eq!(entry.retired_at, Some(stamped_at));

    clock.set_ms(T0_MS + 31 * DAY_MS);
    let rekey = admin
        .rekey_on_demand(false, RECOVERY_DAYS, None)
        .expect("rekey inside the keyring's window");
    assert!(
        rekey.destroyed_epochs.is_empty(),
        "rekey must not replay inside the window: {rekey:?}"
    );
    let early = admin
        .rekey_on_demand(false, RECOVERY_DAYS, Some(clock.now_ms()))
        .expect("confirmed early destroyBefore");
    assert!(
        !early.destroyed_epochs.contains(&1),
        "a confirmed early destroy must not shortcut the replay window: {early:?}"
    );
    assert!(
        !early.destruction_completed,
        "a confirmed early destroy that leaves epoch 1 alive must not report completion: {early:?}"
    );
    let maint = admin
        .try_run_maintenance_cycle_with_allocation(RECOVERY_DAYS, 16, Duration::ZERO, None, false)
        .expect("maintenance inside the keyring's window");
    assert!(
        !maint.destroyed_epochs.contains(&1),
        "maintenance must not replay inside the window: {maint:?}"
    );
    assert!(epoch1().is_some(), "epoch 1 key survives inside the window");

    clock.set_ms(stamped_at + i64::try_from(RECOVERY_DAYS).unwrap() * DAY_MS + 1);
    let past = admin
        .try_run_maintenance_cycle_with_allocation(RECOVERY_DAYS, 16, Duration::ZERO, None, false)
        .expect("maintenance past the window");
    assert!(past.destroyed_epochs.contains(&1), "{past:?}");
    assert!(
        epoch1().is_none(),
        "epoch 1 key is destroyed past the window"
    );
}
