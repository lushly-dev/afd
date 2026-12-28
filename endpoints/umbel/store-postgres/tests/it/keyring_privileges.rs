//! Schema v4 (`#4010`) runtime privilege lockdown tests for `umbel_keyring`:
//! - Verifies `runtime_role` holds ZERO direct `INSERT`/`UPDATE`/`DELETE`/`TRUNCATE` privileges
//!   (table- or column-level) on all eight `umbel_keyring` tables and ZERO `SELECT` privilege on
//!   `move_reservations`.
//! - Verifies idempotent v3 -> v4 upgrade revokes legacy direct write grants.
//! - Exercises negative/abuse cases on every `SECURITY DEFINER` state-machine function directly as
//!   the runtime role (wrong `umbel.mode`, bogus root handle, `state_lookup_prev`, move-fenced
//!   `host:*` bypass, fence rollback, active-root destruction spoof, backward epoch transition,
//!   active-period abort/destroy, and `last_verified_at` rollback).

use std::sync::Arc;

use umbel_store::StoreError;
use umbel_store_postgres::{
    AdvisoryNamespace, KEYRING_SCHEMA_VERSION, KEYRING_TABLES, KeyHandle, KeyService, KeyState,
    KeyringBackend, MigrationStatus, NAMING_KEY, PostgresKeyring, TestKeyService, TxMode,
    advisory_lock_key, begin_write_tx, migrate_keyring, migrate_meta, verify_pg_keyring_pool,
};
use umbel_testkit_pg::{PgCluster, PgClusterOptions};

use crate::support::{open_runtime_and_admin, test_schema};

fn assert_v4_privilege_matrix(kr_cluster: &PgCluster, rt_user: &str, stage: &str) {
    for table in KEYRING_TABLES {
        let priv_line = kr_cluster
            .run_sql_socket(
                kr_cluster.admin(),
                kr_cluster.database(),
                &format!(
                    "SELECT \
                        pg_catalog.has_table_privilege('{rt_user}', 'umbel_keyring.{table}', 'SELECT'), \
                        pg_catalog.has_table_privilege('{rt_user}', 'umbel_keyring.{table}', 'INSERT'), \
                        pg_catalog.has_table_privilege('{rt_user}', 'umbel_keyring.{table}', 'UPDATE'), \
                        pg_catalog.has_table_privilege('{rt_user}', 'umbel_keyring.{table}', 'DELETE'), \
                        pg_catalog.has_table_privilege('{rt_user}', 'umbel_keyring.{table}', 'TRUNCATE'), \
                        EXISTS ( \
                            SELECT 1 FROM pg_catalog.pg_attribute a \
                            JOIN pg_catalog.pg_class c ON c.oid = a.attrelid \
                            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
                            WHERE n.nspname = 'umbel_keyring' \
                              AND c.relname = '{table}' \
                              AND a.attnum > 0 AND NOT a.attisdropped \
                              AND (pg_catalog.has_column_privilege('{rt_user}', c.oid, a.attname, 'INSERT') \
                                   OR pg_catalog.has_column_privilege('{rt_user}', c.oid, a.attname, 'UPDATE')) \
                        ), \
                        EXISTS ( \
                            SELECT 1 FROM pg_catalog.pg_attribute a \
                            JOIN pg_catalog.pg_class c ON c.oid = a.attrelid \
                            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
                            WHERE n.nspname = 'umbel_keyring' \
                              AND c.relname = '{table}' \
                              AND a.attnum > 0 AND NOT a.attisdropped \
                              AND pg_catalog.has_column_privilege('{rt_user}', c.oid, a.attname, 'SELECT') \
                        );"
                ),
            )
            .expect("query table/column privileges");
        let expected_select = if *table == "move_reservations" {
            "f"
        } else {
            "t"
        };
        assert_eq!(
            priv_line.trim(),
            format!("{expected_select}|f|f|f|f|f|{expected_select}"),
            "unexpected runtime privileges on umbel_keyring.{table} ({stage}): {}",
            priv_line.trim()
        );
    }
}

fn exec_runtime_sql_err_code(
    pool: &umbel_store_postgres::PgPool,
    mode: TxMode,
    sql: &str,
) -> (Option<String>, String) {
    let inner = pool.inner().clone();
    let stmt = sql.to_owned();
    pool.runtime()
        .block_on(async move {
            let mut client = inner.get().await.expect("runtime client");
            let tx = begin_write_tx(&mut client, mode)
                .await
                .expect("begin write tx");
            let err = tx
                .execute(&stmt, &[])
                .await
                .expect_err("statement must be rejected");
            let code = err.as_db_error().map(|d| d.code().code().to_owned());
            let msg = err
                .as_db_error()
                .map_or_else(|| err.to_string(), |d| d.message().to_owned());
            Ok::<_, StoreError>((code, msg))
        })
        .expect("run runtime sql")
}

#[test]
fn keyring_v4_revokes_all_direct_runtime_writes_and_upgrades_from_v3() {
    let [content, kr_cluster] = PgCluster::start_many().expect("start PostgreSQL clusters");
    let (content_pool, content_admin) = open_runtime_and_admin(&content);
    let (kr_pool, kr_admin) = open_runtime_and_admin(&kr_cluster);

    migrate_meta(&content_admin, content.runtime().user()).expect("migrate meta");
    let report = migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("migrate keyring");
    assert_eq!(KEYRING_SCHEMA_VERSION, 4);
    assert_eq!(report.version, 4);

    let rt_user = kr_cluster.runtime().user();

    // 1. Exhaustive catalog privilege check immediately after fresh install (including column-level
    //    SELECT absence on `move_reservations`).
    assert_v4_privilege_matrix(&kr_cluster, rt_user, "fresh install");

    // 2. Simulate a legacy v3 keyring with the old v3 direct write grants, confirm runtime
    //    `check_schema_version()` fails closed, then upgrade v3 -> v4 and confirm every direct
    //    write grant is revoked.
    kr_cluster
        .run_sql_socket(
            kr_cluster.admin(),
            kr_cluster.database(),
            &format!(
                "BEGIN; \
                 SELECT pg_catalog.set_config('umbel.mode', 'admin', true); \
                 GRANT UPDATE (generation, last_verified_at, updated_at) ON umbel_keyring.state TO \"{rt_user}\"; \
                 GRANT INSERT ON umbel_keyring.long_lived_keys TO \"{rt_user}\"; \
                 GRANT UPDATE (destroyed_at) ON umbel_keyring.pending_key_destructions TO \"{rt_user}\"; \
                 GRANT INSERT, UPDATE, DELETE ON umbel_keyring.period_keys TO \"{rt_user}\"; \
                 GRANT INSERT, UPDATE, DELETE ON umbel_keyring.epoch_keys TO \"{rt_user}\"; \
                 GRANT INSERT, UPDATE (fence_seq, fence_nonce, bound_at) ON umbel_keyring.state_binding TO \"{rt_user}\"; \
                 UPDATE umbel_keyring.schema_version SET version = 3 WHERE id = 1; \
                 COMMIT;"
            ),
        )
        .expect("downgrade to v3 with legacy grants");

    let ks: Arc<dyn KeyService> = Arc::new(TestKeyService::new());
    let pg_kr = PostgresKeyring::new(kr_pool.clone(), Arc::clone(&ks));
    let mismatch = pg_kr
        .check_schema_version()
        .expect_err("v3 schema must fail live check_schema_version");
    assert!(
        matches!(
            mismatch,
            StoreError::SchemaMismatch {
                found: 3,
                supported: 4
            }
        ),
        "expected SchemaMismatch(3, 4), got {mismatch:?}"
    );

    let upgraded = migrate_keyring(&kr_admin, rt_user).expect("upgrade v3 -> v4");
    assert_eq!(upgraded.version, 4);
    assert_eq!(upgraded.status, MigrationStatus::Upgraded { from: 3 });

    // 3. Re-run exhaustive catalog check after v3 -> v4 upgrade.
    assert_v4_privilege_matrix(&kr_cluster, rt_user, "after v3 -> v4 upgrade");

    // 4. Verify `verify_pg_keyring_pool` still accepts a legacy v3 backup cluster while live
    //    runs on schema v4.
    let pg_kr = PostgresKeyring::open_verified(&content_pool, kr_pool.clone(), Arc::clone(&ks))
        .expect("open verified pg keyring");
    let _ = pg_kr
        .bootstrap_root_and_core_keys()
        .expect("bootstrap root and core keys");
    let naming = pg_kr.get_or_create_long_lived(NAMING_KEY).expect("naming");
    {
        let v3_copy = PgCluster::start_with(PgClusterOptions::new().with_concurrency_exempt(true))
            .expect("v3 backup cluster");
        let (v3_pool, v3_admin) = open_runtime_and_admin(&v3_copy);
        migrate_keyring(&v3_admin, v3_copy.runtime().user()).expect("migrate v3 copy");
        let dump_out =
            std::process::Command::new(kr_cluster.binaries().pg_dump().expect("pg_dump"))
                .stdin(std::process::Stdio::null())
                .env("PGPASSWORD", kr_cluster.superuser().password())
                .arg("--data-only")
                .arg("--inserts")
                .arg("--schema=umbel_keyring")
                .arg("--exclude-table=umbel_keyring.schema_version")
                .arg("-h")
                .arg(kr_cluster.socket_dir())
                .arg("-p")
                .arg(kr_cluster.port().to_string())
                .arg("-U")
                .arg(kr_cluster.superuser().user())
                .arg(kr_cluster.database())
                .output()
                .expect("dump live keyring data");
        assert!(
            dump_out.status.success(),
            "pg_dump failed: {}",
            String::from_utf8_lossy(&dump_out.stderr)
        );
        let data_sql: String = String::from_utf8(dump_out.stdout)
            .expect("utf8 dump")
            .lines()
            .filter(|l| !l.trim_start().starts_with('\\'))
            .collect::<Vec<_>>()
            .join("\n");
        v3_copy
            .run_sql_socket(
                v3_copy.superuser(),
                v3_copy.database(),
                &format!(
                    "BEGIN; \
                     SELECT pg_catalog.set_config('umbel.mode', 'admin', true); \
                     {data_sql} \
                     UPDATE umbel_keyring.schema_version SET version = 3 WHERE id = 1; \
                     COMMIT;"
                ),
            )
            .expect("load data into v3 backup cluster");
        let live_ctx = pg_kr.live_verify_context().expect("live verify context");
        let verified = verify_pg_keyring_pool(&v3_pool, ks.as_ref(), &naming, &[], &live_ctx)
            .expect("verify_pg_keyring_pool must accept legacy v3 copy under schema v4");
        assert_eq!(verified.schema_version, 3);
    }

    // 5. Direct runtime DML statements on every mutable keyring table fail with 42501.

    for (mode, stmt) in [
        (
            TxMode::Admin,
            "UPDATE umbel_keyring.state SET generation = 999 WHERE id = 1",
        ),
        (
            TxMode::Admin,
            "UPDATE umbel_keyring.state SET last_verified_at = 999999 WHERE id = 1",
        ),
        (
            TxMode::Admin,
            "INSERT INTO umbel_keyring.long_lived_keys \
             (name, version, root_key_handle, wrapped_key, created_at, updated_at) \
             VALUES ('host:injected', 1, 'umbel-root-deadbeef', '\\x01'::bytea, 1, 1)",
        ),
        (
            TxMode::Admin,
            "DELETE FROM umbel_keyring.long_lived_keys WHERE name = 'naming'",
        ),
        (
            TxMode::Admin,
            "INSERT INTO umbel_keyring.state_binding \
             (id, state_system_identifier, state_database, state_endpoint, state_timeline_id, fence_seq, fence_nonce, bound_at) \
             VALUES (1, '1', 'db', 'ep', 1, 1, 'n', 1)",
        ),
        (
            TxMode::Admin,
            "UPDATE umbel_keyring.state_binding SET fence_seq = 0 WHERE id = 1",
        ),
        (
            TxMode::Rotation,
            "UPDATE umbel_keyring.pending_key_destructions SET destroyed_at = 1",
        ),
        (
            TxMode::Rotation,
            "INSERT INTO umbel_keyring.period_keys \
             (backend_id, period_id, key_handle, state, created_at) \
             VALUES ('main', 999, 'umbel-p-forged', 'active', 1)",
        ),
        (TxMode::Rotation, "DELETE FROM umbel_keyring.period_keys"),
        (
            TxMode::Rotation,
            "INSERT INTO umbel_keyring.epoch_keys \
             (backend_id, schema_name, epoch, period_id, state, wrapped_key, created_at) \
             VALUES ('main', 's1', 1, 999, 'current', '\\x01'::bytea, 1)",
        ),
        (
            TxMode::Rotation,
            "UPDATE umbel_keyring.epoch_keys SET state = 'current'",
        ),
        (TxMode::Rotation, "DELETE FROM umbel_keyring.epoch_keys"),
    ] {
        let (code, msg) = exec_runtime_sql_err_code(&kr_pool, mode, stmt);
        assert_eq!(
            code.as_deref(),
            Some("42501"),
            "direct runtime SQL `{stmt}` must fail with 42501, got {code:?}: {msg}"
        );
    }
}

struct V4KeyringFixture {
    _content: PgCluster,
    kr_cluster: PgCluster,
    kr_pool: umbel_store_postgres::PgPool,
    ks: Arc<dyn KeyService>,
    pg_kr: PostgresKeyring,
    active_root: KeyHandle,
}

fn setup_v4_keyring() -> V4KeyringFixture {
    let [content, kr_cluster] = PgCluster::start_many().expect("start PostgreSQL clusters");
    let (content_pool, content_admin) = open_runtime_and_admin(&content);
    let (kr_pool, kr_admin) = open_runtime_and_admin(&kr_cluster);
    migrate_meta(&content_admin, content.runtime().user()).expect("migrate meta");
    migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("migrate keyring");
    let ks: Arc<dyn KeyService> = Arc::new(TestKeyService::new());
    let pg_kr = PostgresKeyring::open_verified(&content_pool, kr_pool.clone(), Arc::clone(&ks))
        .expect("open verified pg keyring");
    let active_root = pg_kr
        .bootstrap_root_and_core_keys()
        .expect("bootstrap root and core keys");
    V4KeyringFixture {
        _content: content,
        kr_cluster,
        kr_pool,
        ks,
        pg_kr,
        active_root,
    }
}

#[test]
fn keyring_v4_security_definer_state_machines_enforce_invariants() {
    let fx = setup_v4_keyring();
    let (kr_cluster, kr_pool, pg_kr, active_root) =
        (&fx.kr_cluster, &fx.kr_pool, &fx.pg_kr, &fx.active_root);

    // 1. Mode guards: admin functions reject `rotation` mode, rotation functions reject `admin`.
    let (code, _) = exec_runtime_sql_err_code(
        kr_pool,
        TxMode::Rotation,
        "SELECT umbel_keyring.state_lock_for_verify()",
    );
    assert_eq!(code.as_deref(), Some("42501"));

    let (code, _) = exec_runtime_sql_err_code(
        kr_pool,
        TxMode::Admin,
        "SELECT umbel_keyring.period_create_intent('main', 1, 100)",
    );
    assert_eq!(code.as_deref(), Some("42501"));

    // 2. `long_lived_insert` rejects `state_lookup_prev`, mismatched root handle, and host:*
    //    writes during an active move reservation without the secret attempt token.
    let (code, msg) = exec_runtime_sql_err_code(
        kr_pool,
        TxMode::Admin,
        &format!(
            "SELECT umbel_keyring.long_lived_insert(\
                 ARRAY['state_lookup_prev'], '{}', ARRAY['\\x01'::bytea], 100, false, NULL, NULL\
             )",
            active_root.as_str()
        ),
    );
    assert_eq!(code.as_deref(), Some("P0001"));
    assert!(msg.contains("state_lookup_prev"), "unexpected msg: {msg}");

    let (code, msg) = exec_runtime_sql_err_code(
        kr_pool,
        TxMode::Admin,
        "SELECT umbel_keyring.long_lived_insert(\
             ARRAY['bogus'], 'umbel-root-deadbeefdeadbeef', ARRAY['\\x01'::bytea], 100, false, NULL, NULL\
         )",
    );
    assert_eq!(code.as_deref(), Some("P0001"));
    assert!(msg.contains("root_key_handle"), "unexpected msg: {msg}");

    let secret_tok = "tok_secret_abcdef0123456789";
    let reserve_inner = kr_pool.inner().clone();
    kr_pool
        .runtime()
        .block_on(async move {
            let mut client = reserve_inner.get().await.expect("client");
            let tx = begin_write_tx(&mut client, TxMode::Admin)
                .await
                .expect("tx");
            tx.query_one(
                "SELECT umbel_keyring.move_reserve('mv-priv', $1, NULL, 100)",
                &[&secret_tok],
            )
            .await
            .expect("reserve move");
            tx.commit().await.expect("commit");
            Ok::<_, StoreError>(())
        })
        .expect("reserve move");
    let (code, msg) = exec_runtime_sql_err_code(
        kr_pool,
        TxMode::Admin,
        &format!(
            "SELECT umbel_keyring.long_lived_insert(\
                 ARRAY['host:bypass'], '{}', ARRAY['\\x01'::bytea], 100, false, NULL, NULL\
             )",
            active_root.as_str()
        ),
    );
    assert_eq!(code.as_deref(), Some("P0001"));
    assert!(msg.contains("mv-priv"), "unexpected msg: {msg}");
    assert!(
        !msg.contains(secret_tok),
        "error message must never leak attempt_token: {msg}"
    );
    let (code, _) = exec_runtime_sql_err_code(
        kr_pool,
        TxMode::Admin,
        &format!(
            "SELECT umbel_keyring.long_lived_insert(\
                 ARRAY['host:bypass'], '{}', ARRAY['\\x01'::bytea], 100, false, 'mv-priv', 'wrong_token'\
             )",
            active_root.as_str()
        ),
    );
    assert_eq!(code.as_deref(), Some("P0001"));

    // Release the open move reservation cleanly.
    let release_inner = kr_pool.inner().clone();
    kr_pool
        .runtime()
        .block_on(async move {
            let mut client = release_inner.get().await.expect("client");
            let tx = begin_write_tx(&mut client, TxMode::Admin)
                .await
                .expect("tx");
            let no_alt: Option<&str> = None;
            tx.query_one(
                "SELECT umbel_keyring.move_release_open('mv-priv', false, $1, $2)",
                &[&secret_tok, &no_alt],
            )
            .await
            .expect("release move");
            tx.commit().await.expect("commit");
            Ok::<_, StoreError>(())
        })
        .expect("release move");

    // 3. `state_binding_claim` & `state_binding_advance_fence` enforce immutable identity and
    //    strict +1 nonce-authenticated monotonicity.
    let sb_inner = kr_pool.inner().clone();
    let claimed: bool = kr_pool
        .runtime()
        .block_on(async move {
            let mut client = sb_inner.get().await.expect("client");
            let tx = begin_write_tx(&mut client, TxMode::Admin)
                .await
                .expect("tx");
            let c: bool = tx
                .query_one(
                    "SELECT umbel_keyring.state_binding_claim(\
                         '7400000000000000001', 'umbel_state', '127.0.0.1:5432', 1, 'nonce-1', 150\
                     )",
                    &[],
                )
                .await
                .expect("claim initial binding")
                .get(0);
            tx.commit().await.expect("commit");
            Ok::<_, StoreError>(c)
        })
        .expect("claim initial binding");
    assert!(claimed);

    let (code, msg) = exec_runtime_sql_err_code(
        kr_pool,
        TxMode::Admin,
        "SELECT umbel_keyring.state_binding_claim('999', 'other', '127.0.0.1:5432', 1, 'nonce-x', 200)",
    );
    assert_eq!(code.as_deref(), Some("P0001"));
    assert!(msg.contains("already bound"), "unexpected msg: {msg}");

    let (code, msg) = exec_runtime_sql_err_code(
        kr_pool,
        TxMode::Admin,
        "SELECT umbel_keyring.state_binding_advance_fence(\
             '7400000000000000001', 'umbel_state', '127.0.0.1:5432', 1, 1, 'wrong-nonce', 'nonce-2', 200\
         )",
    );
    assert_eq!(code.as_deref(), Some("P0001"));
    assert!(msg.contains("fence_mismatch"), "unexpected msg: {msg}");

    let adv_inner = kr_pool.inner().clone();
    let next_seq: i64 = kr_pool
        .runtime()
        .block_on(async move {
            let mut client = adv_inner.get().await.expect("client");
            let tx = begin_write_tx(&mut client, TxMode::Admin)
                .await
                .expect("tx");
            let s: i64 = tx
                .query_one(
                    "SELECT umbel_keyring.state_binding_advance_fence(\
                         '7400000000000000001', 'umbel_state', '127.0.0.1:5432', 1, 1, 'nonce-1', 'nonce-2', 200\
                     )",
                    &[],
                )
                .await
                .expect("advance fence 1 -> 2")
                .get(0);
            tx.commit().await.expect("commit");
            Ok::<_, StoreError>(s)
        })
        .expect("advance fence 1 -> 2");
    assert_eq!(next_seq, 2);

    // Rolling fence_seq backward or skipping must fail.
    let (code, msg) = exec_runtime_sql_err_code(
        kr_pool,
        TxMode::Admin,
        "SELECT umbel_keyring.state_binding_advance_fence(\
             '7400000000000000001', 'umbel_state', '127.0.0.1:5432', 1, 1, 'nonce-2', 'nonce-3', 210\
         )",
    );
    assert_eq!(code.as_deref(), Some("P0001"));
    assert!(msg.contains("fence_mismatch"), "unexpected msg: {msg}");

    // 4. `pending_destruction_mark_done` refuses marking the active root handle as destroyed.
    kr_cluster
        .run_sql_socket(
            kr_cluster.admin(),
            kr_cluster.database(),
            &format!(
                "BEGIN; \
                 SELECT pg_catalog.set_config('umbel.mode', 'admin', true); \
                 INSERT INTO umbel_keyring.pending_key_destructions (key_handle, kind, created_at, destroyed_at) \
                 VALUES ('{}', 'root', 100, NULL); \
                 COMMIT;",
                active_root.as_str()
            ),
        )
        .expect("seed malicious pending row for active root");
    let (code, msg) = exec_runtime_sql_err_code(
        kr_pool,
        TxMode::Rotation,
        &format!(
            "SELECT umbel_keyring.pending_destruction_mark_done('{}', 200)",
            active_root.as_str()
        ),
    );
    assert_eq!(code.as_deref(), Some("P0001"));
    assert!(
        msg.contains("active or referenced root"),
        "unexpected msg: {msg}"
    );
    kr_cluster
        .run_sql_socket(
            kr_cluster.admin(),
            kr_cluster.database(),
            &format!(
                "BEGIN; \
                 SELECT pg_catalog.set_config('umbel.mode', 'admin', true); \
                 DELETE FROM umbel_keyring.pending_key_destructions WHERE key_handle = '{}'; \
                 COMMIT;",
                active_root.as_str()
            ),
        )
        .expect("clean up malicious pending row");

    // 5. Forward-only epoch/period lifecycle & monotonic `last_verified_at`.
    let schema = test_schema("priv-sm");
    let _ = pg_kr
        .ensure_epoch_key("main", schema.as_str(), 1, 1)
        .expect("allocate epoch 1 in period 1");
    pg_kr
        .mark_epoch_current("main", schema.as_str(), 1)
        .expect("mark epoch 1 current");
    pg_kr
        .mark_epoch_retired("main", schema.as_str(), 1)
        .expect("mark epoch 1 retired");
    let err = pg_kr
        .mark_epoch_current("main", schema.as_str(), 1)
        .expect_err("retired -> current must be rejected");
    assert!(matches!(err, StoreError::Conflict { .. }));

    let (p1_handle, _) = pg_kr
        .period_key_handle("main", 1)
        .expect("period 1 lookup")
        .expect("period 1 exists");
    let (code, msg) = exec_runtime_sql_err_code(
        kr_pool,
        TxMode::Rotation,
        &format!(
            "SELECT umbel_keyring.period_mark_destroyed('main', 1, '{}', 500)",
            p1_handle.as_str()
        ),
    );
    assert_eq!(code.as_deref(), Some("P0001"));
    assert!(msg.contains("from state active"), "unexpected msg: {msg}");

    pg_kr
        .record_backup_verified(1_760_000_005_000)
        .expect("record verified at 5000");
    pg_kr
        .record_backup_verified(1_760_000_001_000)
        .expect("earlier timestamp must not roll back");
    assert_eq!(
        pg_kr
            .root_key_info()
            .expect("root info")
            .last_verified_at_ms,
        Some(1_760_000_005_000),
        "last_verified_at must never roll backward"
    );
}

#[test]
fn epoch_destroy_refuses_current_epoch() {
    let fx = setup_v4_keyring();
    let schema = test_schema("priv-destroy-cur");
    let _ = fx
        .pg_kr
        .ensure_epoch_key("main", schema.as_str(), 1, 1)
        .expect("allocate epoch 1");
    fx.pg_kr
        .mark_epoch_current("main", schema.as_str(), 1)
        .expect("mark epoch 1 current");
    let err = fx
        .pg_kr
        .destroy_epoch_key("main", schema.as_str(), 1)
        .expect_err("destroying current epoch without retiring must fail");
    assert!(
        matches!(err, StoreError::Conflict { .. }),
        "expected Conflict for destroying current epoch, got {err:?}"
    );
}

#[test]
fn epoch_copy_batch_refuses_overwrite() {
    let fx = setup_v4_keyring();
    let dst = test_schema("priv-copy-dst");
    let src = test_schema("priv-copy-src");
    let _ = fx
        .pg_kr
        .ensure_epoch_key("main", dst.as_str(), 1, 1)
        .expect("allocate dst epoch 1");
    fx.pg_kr
        .mark_epoch_current("main", dst.as_str(), 1)
        .expect("mark dst epoch 1 current");
    let _ = fx
        .pg_kr
        .ensure_epoch_key("main", src.as_str(), 1, 1)
        .expect("allocate src epoch 1");
    let (code, msg) = exec_runtime_sql_err_code(
        &fx.kr_pool,
        TxMode::Admin,
        &format!(
            "SELECT umbel_keyring.epoch_copy_batch(\
                 'main', '{}', '{}', ARRAY[1]::bigint[], ARRAY[1]::bigint[], ARRAY['\\x01'::bytea], 600\
             )",
            src.as_str(),
            dst.as_str()
        ),
    );
    assert_eq!(code.as_deref(), Some("P0001"));
    assert!(
        msg.contains("already exists"),
        "overwriting current destination epoch must fail: {msg}"
    );
}

#[test]
fn period_create_intent_generates_handle_server_side() {
    let fx = setup_v4_keyring();
    let inner = fx.kr_pool.inner().clone();
    let created_handle: String = fx
        .kr_pool
        .runtime()
        .block_on(async move {
            let mut client = inner.get().await.expect("client");
            let tx = begin_write_tx(&mut client, TxMode::Rotation)
                .await
                .expect("tx");
            let h: String = tx
                .query_one(
                    "SELECT umbel_keyring.period_create_intent('main', 2, 500)",
                    &[],
                )
                .await
                .expect("server-generated period_create_intent")
                .get(0);
            tx.commit().await.expect("commit");
            Ok::<_, StoreError>(h)
        })
        .expect("period_create_intent");
    assert!(
        created_handle.starts_with("umbel-p-") && created_handle.len() == 24,
        "expected server-generated umbel-p-<16hex> handle, got {created_handle}"
    );
}

#[test]
fn period_mutations_enforce_period_item_advisory_lock() {
    let fx = setup_v4_keyring();
    let schema = test_schema("priv-period-lock");
    let created_handle: String = {
        let inner = fx.kr_pool.inner().clone();
        fx.kr_pool
            .runtime()
            .block_on(async move {
                let mut client = inner.get().await.expect("client");
                let tx = begin_write_tx(&mut client, TxMode::Rotation)
                    .await
                    .expect("tx");
                let h: String = tx
                    .query_one(
                        "SELECT umbel_keyring.period_create_intent('main', 2, 500)",
                        &[],
                    )
                    .await
                    .expect("period_create_intent")
                    .get(0);
                tx.commit().await.expect("commit");
                Ok::<_, StoreError>(h)
            })
            .expect("period_create_intent")
    };
    let (pk1, pk2) = advisory_lock_key(
        AdvisoryNamespace::RotationLease,
        "umbel_keyring:period_item:main:2",
    );
    let holder_inner = fx.kr_pool.inner().clone();
    let attacker_inner = fx.kr_pool.inner().clone();
    let h_clone = created_handle.clone();
    let schema_str = schema.as_str().to_owned();
    let (act_code, abort_code): (Option<String>, Option<String>) = fx
        .kr_pool
        .runtime()
        .block_on(async move {
            let holder = holder_inner.get().await.expect("holder");
            holder
                .query_one("SELECT pg_catalog.pg_advisory_lock($1, $2)", &[&pk1, &pk2])
                .await
                .expect("hold period_item lock");
            let mut attacker = attacker_inner.get().await.expect("attacker");
            let tx1 = begin_write_tx(&mut attacker, TxMode::Rotation)
                .await
                .expect("tx1");
            let act_err = tx1
                .query_one(
                    "SELECT umbel_keyring.period_activate_and_create_epoch(\
                         'main', 2, $1, $2, 99, '\\x01'::bytea, 501\
                     )",
                    &[&h_clone, &schema_str],
                )
                .await
                .expect_err("locked period must reject period_activate_and_create_epoch");
            let act_code = act_err.as_db_error().map(|d| d.code().code().to_owned());
            drop(tx1);
            let tx2 = begin_write_tx(&mut attacker, TxMode::Rotation)
                .await
                .expect("tx2");
            let abort_err = tx2
                .query_one(
                    "SELECT umbel_keyring.period_abort_creating('main', 2, $1)",
                    &[&h_clone],
                )
                .await
                .expect_err("locked period must reject period_abort_creating");
            let abort_code = abort_err.as_db_error().map(|d| d.code().code().to_owned());
            drop(tx2);
            holder
                .query_one(
                    "SELECT pg_catalog.pg_advisory_unlock($1, $2)",
                    &[&pk1, &pk2],
                )
                .await
                .expect("unlock period_item lock");
            Ok::<_, StoreError>((act_code, abort_code))
        })
        .expect("period_item contention check");
    assert_eq!(act_code.as_deref(), Some("P0001"));
    assert_eq!(abort_code.as_deref(), Some("P0001"));
}

#[test]
fn resume_pending_destructions_reconciles_live_hsm_destroyed_period() {
    let fx = setup_v4_keyring();
    let live_period_h = fx
        .ks
        .create("umbel-p-tampered-destroyed")
        .expect("create live hsm period key");
    fx.kr_cluster
        .run_sql_socket(
            fx.kr_cluster.admin(),
            fx.kr_cluster.database(),
            &format!(
                "BEGIN; \
                 SELECT pg_catalog.set_config('umbel.mode', 'admin', true); \
                 INSERT INTO umbel_keyring.period_keys (backend_id, period_id, key_handle, state, created_at) \
                 VALUES ('main', 3, '{}', 'destroying', 500); \
                 COMMIT;",
                live_period_h.as_str()
            ),
        )
        .expect("seed destroying period 3 with live hsm key");
    let prematurely_marked: bool = {
        let inner = fx.kr_pool.inner().clone();
        let h_str = live_period_h.as_str().to_owned();
        fx.kr_pool
            .runtime()
            .block_on(async move {
                let mut client = inner.get().await.expect("client");
                let tx = begin_write_tx(&mut client, TxMode::Rotation)
                    .await
                    .expect("tx");
                let ok: bool = tx
                    .query_one(
                        "SELECT umbel_keyring.period_mark_destroyed('main', 3, $1, 550)",
                        &[&h_str],
                    )
                    .await
                    .expect("premature period_mark_destroyed")
                    .get(0);
                tx.commit().await.expect("commit");
                Ok::<_, StoreError>(ok)
            })
            .expect("premature mark destroyed")
    };
    assert!(prematurely_marked);
    let handle = KeyHandle::parse(live_period_h.as_str()).expect("handle");
    assert_eq!(fx.ks.state(&handle).expect("before"), KeyState::Active);
    let resumed = fx
        .pg_kr
        .resume_pending_destructions()
        .expect("resume_pending_destructions must reconcile destroyed row with live hsm key");
    assert_eq!(resumed, 1);
    assert_eq!(fx.ks.state(&handle).expect("after"), KeyState::Destroyed);
}

#[test]
fn epoch_copy_batch_preserves_retired_at_for_backup_verify() {
    let fx = setup_v4_keyring();
    let src = test_schema("priv-ret-src");
    let dst = test_schema("priv-ret-dst");
    let _ = fx
        .pg_kr
        .ensure_epoch_key("main", src.as_str(), 1, 1)
        .expect("allocate epoch 1");
    fx.pg_kr
        .mark_epoch_current("main", src.as_str(), 1)
        .expect("mark current");
    fx.pg_kr
        .mark_epoch_retired("main", src.as_str(), 1)
        .expect("mark retired");
    fx.pg_kr
        .copy_epoch_keys_for_test("main", src.as_str(), dst.as_str(), &[1])
        .expect("copy retired epoch to fresh destination");
    let copied_retired_at = fx
        .kr_cluster
        .run_sql_socket(
            fx.kr_cluster.superuser(),
            fx.kr_cluster.database(),
            &format!(
                "SELECT state, retired_at IS NOT NULL FROM umbel_keyring.epoch_keys \
                 WHERE backend_id = 'main' AND schema_name = '{}' AND epoch = 1;",
                dst.as_str()
            ),
        )
        .expect("query copied retired epoch");
    assert_eq!(
        copied_retired_at.trim(),
        "retired|t",
        "copied retired epoch must preserve retired_at timestamp"
    );
    let naming = fx
        .pg_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("naming");
    let copy_cluster = PgCluster::start_with(PgClusterOptions::new().with_concurrency_exempt(true))
        .expect("retired-copy verify cluster");
    let (copy_pool, copy_admin) = open_runtime_and_admin(&copy_cluster);
    migrate_keyring(&copy_admin, copy_cluster.runtime().user()).expect("migrate copy cluster");
    let dump_out = std::process::Command::new(fx.kr_cluster.binaries().pg_dump().expect("pg_dump"))
        .stdin(std::process::Stdio::null())
        .env("PGPASSWORD", fx.kr_cluster.superuser().password())
        .arg("--data-only")
        .arg("--inserts")
        .arg("--schema=umbel_keyring")
        .arg("--exclude-table=umbel_keyring.schema_version")
        .arg("-h")
        .arg(fx.kr_cluster.socket_dir())
        .arg("-p")
        .arg(fx.kr_cluster.port().to_string())
        .arg("-U")
        .arg(fx.kr_cluster.superuser().user())
        .arg(fx.kr_cluster.database())
        .output()
        .expect("dump keyring with copied retired epoch");
    assert!(dump_out.status.success());
    let data_sql: String = String::from_utf8(dump_out.stdout)
        .expect("utf8 dump")
        .lines()
        .filter(|l| !l.trim_start().starts_with('\\'))
        .collect::<Vec<_>>()
        .join("\n");
    copy_cluster
        .run_sql_socket(
            copy_cluster.superuser(),
            copy_cluster.database(),
            &format!(
                "BEGIN; SELECT pg_catalog.set_config('umbel.mode', 'admin', true); {data_sql} COMMIT;"
            ),
        )
        .expect("load copy cluster");
    let live_ctx = fx.pg_kr.live_verify_context().expect("live ctx");
    verify_pg_keyring_pool(&copy_pool, fx.ks.as_ref(), &naming, &[], &live_ctx)
        .expect("verify_pg_keyring_pool must accept copied retired epoch");
}

#[test]
fn state_record_backup_verified_rejects_future_timestamp() {
    let fx = setup_v4_keyring();
    let future_err = fx
        .pg_kr
        .record_backup_verified(4_102_444_800_000)
        .expect_err("future timestamp must be rejected");
    assert!(
        matches!(future_err, StoreError::Invalid(_)),
        "expected Invalid for future verification timestamp, got {future_err:?}"
    );
    assert_eq!(
        fx.pg_kr
            .root_key_info()
            .expect("root info")
            .last_verified_at_ms,
        None,
        "future timestamp must not pin last_verified_at"
    );
}

#[test]
fn pending_destruction_mark_done_enforces_alloc_intent_lock() {
    let fx = setup_v4_keyring();
    let inflight_root = "umbel-root-0123456789abcdef";
    fx.kr_cluster
        .run_sql_socket(
            fx.kr_cluster.admin(),
            fx.kr_cluster.database(),
            &format!(
                "BEGIN; \
                 SELECT pg_catalog.set_config('umbel.mode', 'admin', true); \
                 INSERT INTO umbel_keyring.pending_key_destructions (key_handle, kind, created_at, destroyed_at) \
                 VALUES ('{inflight_root}', 'root_alloc', 100, -1); \
                 COMMIT;"
            ),
        )
        .expect("seed inflight root_alloc row");
    let (ak1, ak2) = advisory_lock_key(
        AdvisoryNamespace::Migration,
        &format!("umbel_keyring:alloc:{inflight_root}"),
    );
    let holder_inner = fx.kr_pool.inner().clone();
    let attacker_inner = fx.kr_pool.inner().clone();
    let (code, msg): (Option<String>, String) = fx
        .kr_pool
        .runtime()
        .block_on(async move {
            let holder = holder_inner.get().await.expect("holder client");
            holder
                .query_one("SELECT pg_catalog.pg_advisory_lock($1, $2)", &[&ak1, &ak2])
                .await
                .expect("hold alloc_intent lock");
            let mut attacker = attacker_inner.get().await.expect("attacker client");
            let tx = begin_write_tx(&mut attacker, TxMode::Rotation)
                .await
                .expect("attacker tx");
            let err = tx
                .query_one(
                    "SELECT umbel_keyring.pending_destruction_mark_done($1, 200)",
                    &[&inflight_root],
                )
                .await
                .expect_err("locked root_alloc must reject pending_destruction_mark_done");
            let code = err.as_db_error().map(|d| d.code().code().to_owned());
            let msg = err
                .as_db_error()
                .map_or_else(|| err.to_string(), |d| d.message().to_owned());
            drop(tx);
            holder
                .query_one(
                    "SELECT pg_catalog.pg_advisory_unlock($1, $2)",
                    &[&ak1, &ak2],
                )
                .await
                .expect("unlock alloc_intent lock");
            Ok::<_, StoreError>((code, msg))
        })
        .expect("alloc_intent lock contention check");
    assert_eq!(code.as_deref(), Some("P0001"));
    assert!(msg.contains("locked"), "unexpected msg: {msg}");
}

#[test]
fn long_lived_insert_rejects_orphan_extended_parts() {
    let fx = setup_v4_keyring();
    for orphan in ["host:existing:len", "host:existing:p1"] {
        let (code, msg) = exec_runtime_sql_err_code(
            &fx.kr_pool,
            TxMode::Admin,
            &format!(
                "SELECT umbel_keyring.long_lived_insert(\
                     ARRAY['{orphan}'], '{}', ARRAY['\\x01'::bytea], 100, false, NULL, NULL\
                 )",
                fx.active_root.as_str()
            ),
        );
        assert_eq!(code.as_deref(), Some("P0001"));
        assert!(
            msg.contains("requires base key"),
            "orphan extended key {orphan} must be rejected: {msg}"
        );
    }
}

#[test]
fn epoch_copy_batch_cannot_skip_generation_bump() {
    let fx = setup_v4_keyring();
    let src = test_schema("priv-gen-src");
    let dst = test_schema("priv-gen-dst");
    let _ = fx
        .pg_kr
        .ensure_epoch_key("main", src.as_str(), 1, 1)
        .expect("allocate src epoch 1");
    // The 8-argument overload with a caller-controlled `p_bump_generation = false` must not exist.
    let (code, _) = exec_runtime_sql_err_code(
        &fx.kr_pool,
        TxMode::Admin,
        &format!(
            "SELECT umbel_keyring.epoch_copy_batch(\
                 'main', '{}', '{}', ARRAY[1]::bigint[], ARRAY[1]::bigint[], ARRAY['\\x01'::bytea], 600, false\
             )",
            src.as_str(),
            dst.as_str()
        ),
    );
    assert_eq!(
        code.as_deref(),
        Some("42883"),
        "8-arg epoch_copy_batch with p_bump_generation must not exist"
    );
}

#[test]
fn long_lived_insert_rejects_malformed_chunk_suffixes() {
    let fx = setup_v4_keyring();
    for bad in [
        "ARRAY['host:existing:p0']",
        "ARRAY['host:existing:p01']",
        "ARRAY['host:', 'host::len']",
    ] {
        let wrapped = if bad.contains(',') {
            "ARRAY['\\x01'::bytea, '\\x02'::bytea]"
        } else {
            "ARRAY['\\x01'::bytea]"
        };
        let (code, msg) = exec_runtime_sql_err_code(
            &fx.kr_pool,
            TxMode::Admin,
            &format!(
                "SELECT umbel_keyring.long_lived_insert(\
                     {bad}, '{}', {wrapped}, 100, false, NULL, NULL\
                 )",
                fx.active_root.as_str()
            ),
        );
        assert_eq!(
            code.as_deref(),
            Some("P0001"),
            "malformed extended key {bad} must fail: {msg}"
        );
    }
}
