//! PostgreSQL `@state` migration (`store-move --state`, `store-move-abort --state`), Class B
//! `umbel_keyring.move_reservations` `SECURITY DEFINER` state-machine enforcement (schema v3),
//! and Astra #2 authority-verified `inspect_state_move_ownership` + pinned host-key import tests.

use std::collections::BTreeMap;
use std::sync::Arc;

use sha2::Digest as _;
use umbel_store::StoreError;
use umbel_store::state::KeyStore as _;
use umbel_store_postgres::{
    KEYRING_SCHEMA_VERSION, Keyring, MigrationStatus, NAMING_KEY, PgAdminConnection, PgPool,
    PgStateContext, PostgresKeyring, STATE_SPACE_NAME, SchemaName, TestKeyService, TxAccess,
    TxMode, begin_read_tx, begin_write_tx, encode_hex, migrate_keyring, migrate_meta,
    migrate_state,
};
use umbel_testkit_pg::PgCluster;
use zeroize::Zeroizing;

use crate::support::{admin_tcp_config, open_runtime_and_admin, runtime_tcp_config};

fn setup_move_env(
    content: &PgCluster,
    keyring_cluster: &PgCluster,
) -> (PgStateContext, PgAdminConnection, PgPool) {
    let (ctx, admin, kr) =
        setup_move_with_service(content, keyring_cluster, Arc::new(TestKeyService::new()));
    (ctx, admin, kr.pool().clone())
}

fn setup_move_with_service(
    content: &PgCluster,
    keyring_cluster: &PgCluster,
    service: Arc<TestKeyService>,
) -> (PgStateContext, PgAdminConnection, Arc<PostgresKeyring>) {
    let (content_pool, content_admin) = open_runtime_and_admin(content);
    let (kr_pool, kr_admin) = open_runtime_and_admin(keyring_cluster);
    migrate_meta(&content_admin, content.runtime().user()).expect("migrate meta");
    let report = migrate_keyring(&kr_admin, keyring_cluster.runtime().user()).expect("migrate kr");
    assert_eq!(report.version, KEYRING_SCHEMA_VERSION);
    let pg_kr = Arc::new(
        PostgresKeyring::open_verified(&content_pool, kr_pool, service)
            .expect("open verified PostgresKeyring"),
    );
    pg_kr
        .bootstrap_root_and_core_keys()
        .expect("bootstrap core keys");
    let kr = Arc::new(Keyring::new(pg_kr.clone()));
    let naming = kr.long_lived_key(NAMING_KEY).expect("naming key");
    let schema = SchemaName::for_space(&naming, STATE_SPACE_NAME);
    migrate_state(&content_admin, &schema, content.runtime().user(), "pg").expect("migrate @state");
    let ctx = PgStateContext::new(content_pool, kr, "pg".to_owned(), schema, 24);
    ctx.key_admin()
        .initialize_epoch()
        .expect("init @state epoch");
    (ctx, kr_admin, pg_kr)
}

const MOVE_ID: &str = "move-rotation";
const NEXT_KEY: [u8; 32] = [0x42; 32];

fn approval_digest(key: &[u8]) -> BTreeMap<String, String> {
    BTreeMap::from([(
        "approval".to_owned(),
        format!("sha256:{}", encode_hex(&sha2::Sha256::digest(key))),
    )])
}

struct StagedMove {
    ctx: PgStateContext,
    kr: Arc<PostgresKeyring>,
    admin: PgAdminConnection,
    service: Arc<TestKeyService>,
    lock: umbel_store_postgres::HostKeyBootstrapLock,
    _clusters: [PgCluster; 2],
}

impl StagedMove {
    fn new() -> Self {
        let content = PgCluster::start().unwrap();
        let keyring = PgCluster::start().unwrap();
        let service = Arc::new(TestKeyService::new());
        let (ctx, admin, kr) = setup_move_with_service(&content, &keyring, service.clone());
        let keys = ctx.key_admin();
        let (_, token) = keys.reserve_for_state_move(MOVE_ID).unwrap();
        let pinned = keys.pin_authority_connection().unwrap();
        let original = [0x31; 32];
        let current = approval_digest(&original);
        pinned
            .state_stores(
                MOVE_ID,
                &token,
                umbel_store::conformance::suite_projection(),
            )
            .keys
            .import_key_for_move("approval", &original, MOVE_ID, &token)
            .unwrap();
        keys.record_state_move_receipt(&pinned, MOVE_ID, &token, "sha256:receipt", &current)
            .unwrap();
        keys.release_state_move_reservation(MOVE_ID).unwrap();
        let lock = ctx
            .deployment_registry()
            .acquire_host_key_bootstrap_lock()
            .unwrap();
        lock.stage_host_key_rotation(&ctx, &current, &approval_digest(&NEXT_KEY))
            .unwrap();
        Self {
            ctx,
            kr,
            admin,
            service,
            lock,
            _clusters: [content, keyring],
        }
    }

    fn install_next_key(&self) {
        let replacements = BTreeMap::from([(
            "host:approval".to_owned(),
            Zeroizing::new(NEXT_KEY.to_vec()),
        )]);
        self.kr
            .rotate_host_keys_with_replacements_partial(&self.admin, Some(&replacements))
            .unwrap();
    }
}

#[test]
fn move_receipt_is_superseded_only_once_staged_keys_are_live() {
    let staged = StagedMove::new();
    let keys = staged.ctx.key_admin();
    assert!(!keys.is_move_receipt_superseded(MOVE_ID).unwrap());
    staged.install_next_key();
    staged.lock.release();
    assert!(keys.is_move_receipt_superseded(MOVE_ID).unwrap());
}

#[test]
fn move_receipt_supersession_is_specific_and_still_checks_sealed_keys() {
    let staged = StagedMove::new();
    staged.install_next_key();
    staged
        .lock
        .finalize_host_key_rotation_and_release(&staged.ctx, &approval_digest(&NEXT_KEY))
        .unwrap();
    let keys = staged.ctx.key_admin();
    assert!(!keys.is_move_receipt_superseded("unrelated").unwrap());
    assert!(keys.is_move_receipt_superseded(MOVE_ID).unwrap());
    keys.verify_all_move_receipt_keys().unwrap();
    // Change the live key without updating the sealed anchor.
    staged.kr.rotate_host_keys(&staged.admin).unwrap();
    assert!(matches!(
        keys.verify_all_move_receipt_keys(),
        Err(StoreError::Corrupt(_))
    ));
}

#[test]
fn move_receipt_pending_key_service_outage_is_returned() {
    let staged = StagedMove::new();
    let keys = staged.ctx.key_admin();
    staged.service.set_unavailable(true);
    // The cached epoch still authenticates the anchors. Only a pending match needs the live key.
    assert!(!keys.is_move_receipt_superseded("unrelated").unwrap());
    assert!(matches!(
        keys.is_move_receipt_superseded(MOVE_ID),
        Err(StoreError::Unavailable { retryable: true })
    ));
}

#[test]
fn keyring_move_reservations_schema_v3_grants_and_state_machine_enforced() {
    let content = PgCluster::start().expect("start content cluster");
    let kr_cluster = PgCluster::start().expect("start keyring cluster");
    let (ctx, kr_admin, kr_pool) = setup_move_env(&content, &kr_cluster);

    // 1. Verify KEYRING_SCHEMA_VERSION == 4 and idempotent v2 -> v4 upgrade.
    assert_eq!(KEYRING_SCHEMA_VERSION, 4);
    kr_cluster
        .run_sql_socket(
            kr_cluster.admin(),
            kr_cluster.database(),
            "SET LOCAL umbel.mode = 'admin'; \
             DROP TABLE umbel_keyring.move_reservations; \
             UPDATE umbel_keyring.schema_version SET version = 2 WHERE id = 1;",
        )
        .expect("downgrade keyring to v2 fixture");
    let upgraded =
        migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("upgrade v2 -> v4");
    assert_eq!(upgraded.version, 4);
    assert_eq!(upgraded.status, MigrationStatus::Upgraded { from: 2 });

    // 2. Class B: runtime role has ZERO direct table privileges on `umbel_keyring.move_reservations`.
    let runtime_user = kr_cluster.runtime().user().to_owned();
    let priv_inner = kr_pool.inner().clone();
    let privs: (bool, bool, bool, bool) = kr_pool
        .runtime()
        .block_on(async move {
            let client = priv_inner.get().await.expect("kr client");
            let row = client
                .query_one(
                    "SELECT pg_catalog.has_table_privilege($1, 'umbel_keyring.move_reservations', 'SELECT'), \
                            pg_catalog.has_table_privilege($1, 'umbel_keyring.move_reservations', 'INSERT'), \
                            pg_catalog.has_table_privilege($1, 'umbel_keyring.move_reservations', 'UPDATE'), \
                            pg_catalog.has_table_privilege($1, 'umbel_keyring.move_reservations', 'DELETE')",
                    &[&runtime_user],
                )
                .await
                .expect("check table privileges");
            Ok::<_, StoreError>((row.get(0), row.get(1), row.get(2), row.get(3)))
        })
        .expect("check privs");
    assert_eq!(
        privs,
        (false, false, false, false),
        "runtime role must hold ZERO direct privileges on umbel_keyring.move_reservations"
    );

    // 3. Direct runtime SQL SELECT / INSERT / UPDATE / DELETE all fail with 42501.
    for stmt in [
        "SELECT move_id FROM umbel_keyring.move_reservations",
        "INSERT INTO umbel_keyring.move_reservations (id, move_id, created_at) VALUES (1, 'open:m1:tok', 1)",
        "UPDATE umbel_keyring.move_reservations SET move_id = 'open:m1:tok' WHERE id = 1",
        "DELETE FROM umbel_keyring.move_reservations WHERE id = 1",
    ] {
        let inner = kr_pool.inner().clone();
        let sql = stmt.to_owned();
        let code: Option<String> = kr_pool
            .runtime()
            .block_on(async move {
                let mut client = inner.get().await.expect("kr client");
                let tx = begin_write_tx(&mut client, TxMode::Admin)
                    .await
                    .expect("write tx");
                let err = tx.execute(&sql, &[]).await.expect_err("must be denied");
                Ok::<_, StoreError>(err.as_db_error().map(|d| d.code().code().to_owned()))
            })
            .expect("query");
        assert_eq!(
            code.as_deref(),
            Some("42501"),
            "runtime SQL `{stmt}` must fail with 42501 insufficient_privilege"
        );
    }

    // 4. Exercise SECURITY DEFINER state machine directly as runtime role.
    let secret_tok = "0123456789abcdef0123456789abcdef";
    let (resumed, class_b_tok) = ctx
        .key_admin()
        .reserve_for_state_move("m-class-b")
        .expect("reserve move");
    assert!(!resumed);

    // `move_status()` MUST hide the secret attempt token.
    let inner = kr_pool.inner().clone();
    let status: Option<String> = kr_pool
        .runtime()
        .block_on(async move {
            let mut client = inner.get().await.expect("kr client");
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false)
                .await
                .expect("read tx");
            let st: Option<String> = tx
                .query_one("SELECT umbel_keyring.move_status()", &[])
                .await
                .expect("move_status")
                .get(0);
            tx.commit().await.expect("commit");
            Ok::<_, StoreError>(st)
        })
        .expect("status");
    assert_eq!(status.as_deref(), Some("open:m-class-b"));

    // Reserve another move_id while open must be refused.
    let inner = kr_pool.inner().clone();
    let hijack_err = kr_pool
        .runtime()
        .block_on(async move {
            let mut client = inner.get().await.expect("kr client");
            let tx = begin_write_tx(&mut client, TxMode::Admin)
                .await
                .expect("write tx");
            let err = tx
                .query_one(
                    "SELECT umbel_keyring.move_reserve('other-move', $1, NULL, 100)",
                    &[&secret_tok],
                )
                .await
                .expect_err("hijack must fail");
            Ok::<_, StoreError>(
                err.as_db_error()
                    .map(|d| d.message().to_owned())
                    .unwrap_or_else(|| err.to_string()),
            )
        })
        .expect("hijack");
    assert!(
        hijack_err.contains("m-class-b"),
        "expected conflict naming active move, got {hijack_err}"
    );

    // B1: same-ID open token replacement WITHOUT proving current token MUST fail,
    // while retrying the already-installed candidate token and rotating WITH the current token
    // succeed, and `move_release_open` requires the authenticated token (or alternate token).
    let inner = kr_pool.inner().clone();
    let cur_tok = class_b_tok;
    kr_pool
        .runtime()
        .block_on(async move {
            let mut client = inner.get().await.expect("kr client");
            {
                let tx = begin_write_tx(&mut client, TxMode::Admin)
                    .await
                    .expect("tx");
                assert!(
                    tx.query_one(
                        "SELECT umbel_keyring.move_reserve('m-class-b', 'attacker000000000000000000000001', NULL, 100)",
                        &[],
                    )
                    .await
                    .is_err(),
                    "same-ID open rotation without current token must fail (B1)"
                );
            }
            {
                let tx = begin_write_tx(&mut client, TxMode::Admin)
                    .await
                    .expect("tx");
                assert!(
                    tx.query_one(
                        "SELECT umbel_keyring.move_reserve('m-class-b', 'attacker000000000000000000000002', 'wrongprev00000000000000000000000', 100)",
                        &[],
                    )
                    .await
                    .is_err(),
                    "same-ID open rotation with wrong current token must fail (B1)"
                );
            }
            {
                let tx = begin_write_tx(&mut client, TxMode::Admin)
                    .await
                    .expect("tx");
                let retried: bool = tx
                    .query_one(
                        "SELECT umbel_keyring.move_reserve('m-class-b', $1, NULL, 100)",
                        &[&cur_tok],
                    )
                    .await
                    .expect("retry of already-installed candidate token must succeed")
                    .get(0);
                assert!(retried);
                tx.commit().await.expect("commit");
            }
            {
                let tx = begin_write_tx(&mut client, TxMode::Admin)
                    .await
                    .expect("tx");
                assert!(
                    tx.query_one(
                        "SELECT umbel_keyring.move_release_open('m-class-b', false, NULL, NULL)",
                        &[],
                    )
                    .await
                    .is_err(),
                    "move_release_open without token must fail (B1)"
                );
            }
            {
                let tx = begin_write_tx(&mut client, TxMode::Admin)
                    .await
                    .expect("tx");
                assert!(
                    tx.query_one(
                        "SELECT umbel_keyring.move_release_open('m-class-b', false, 'wrongtok000000000000000000000000', NULL)",
                        &[],
                    )
                    .await
                    .is_err(),
                    "move_release_open with wrong token must fail (B1)"
                );
            }
            Ok::<_, StoreError>(())
        })
        .expect("B1 ownership checks");

    ctx.key_admin()
        .abort_state_move_reservation("m-class-b", None)
        .expect("abort empty move");

    let inner = kr_pool.inner().clone();
    kr_pool
        .runtime()
        .block_on(async move {
            let mut client = inner.get().await.expect("kr client");
            let rotated_tok = "b1rotated00000000000000000000001".to_owned();
            {
                let tx = begin_write_tx(&mut client, TxMode::Admin)
                    .await
                    .expect("tx");
                let resumed: bool = tx
                    .query_one(
                        "SELECT umbel_keyring.move_reserve('m-sm', $1, NULL, 100)",
                        &[&secret_tok],
                    )
                    .await
                    .expect("reserve")
                    .get(0);
                assert!(!resumed);
                let rotated: bool = tx
                    .query_one(
                        "SELECT umbel_keyring.move_reserve('m-sm', $1, $2, 101)",
                        &[&rotated_tok, &secret_tok],
                    )
                    .await
                    .expect("proven token rotation must succeed")
                    .get(0);
                assert!(rotated);
                let old_open: bool = tx
                    .query_one("SELECT umbel_keyring.move_check_open('m-sm', $1)", &[&secret_tok])
                    .await
                    .expect("check old")
                    .get(0);
                assert!(!old_open);
                let new_open: bool = tx
                    .query_one("SELECT umbel_keyring.move_check_open('m-sm', $1)", &[&rotated_tok])
                    .await
                    .expect("check new")
                    .get(0);
                assert!(new_open);
                tx.commit().await.expect("commit");
            }
            let secret_tok = rotated_tok;
            {
                let tx = begin_write_tx(&mut client, TxMode::Admin)
                    .await
                    .expect("tx");
                assert!(
                    tx.execute(
                        "SELECT umbel_keyring.move_mark_cleaning('m-sm', $1, true)",
                        &[&secret_tok],
                    )
                    .await
                    .is_err(),
                    "cannot skip open -> cleaning without sealing"
                );
            }
            {
                let tx = begin_write_tx(&mut client, TxMode::Admin)
                    .await
                    .expect("tx");
                assert!(
                    tx.execute(
                        "SELECT umbel_keyring.move_seal('m-sm', 'wrongtoken1234567890abcdef123456')",
                        &[],
                    )
                    .await
                    .is_err(),
                    "cannot seal with wrong attempt token"
                );
            }
            {
                let tx = begin_write_tx(&mut client, TxMode::Admin)
                    .await
                    .expect("tx");
                tx.execute("SELECT umbel_keyring.move_seal('m-sm', $1)", &[&secret_tok])
                    .await
                    .expect("seal");
                let st: Option<String> = tx
                    .query_one("SELECT umbel_keyring.move_status()", &[])
                    .await
                    .expect("status")
                    .get(0);
                assert_eq!(st.as_deref(), Some("sealed:m-sm"));
                tx.commit().await.expect("commit");
            }
            {
                let tx = begin_write_tx(&mut client, TxMode::Admin)
                    .await
                    .expect("tx");
                assert!(
                    tx.query_one(
                        "SELECT umbel_keyring.move_reserve('m-sm', 'newtok', NULL, 200)",
                        &[],
                    )
                    .await
                    .is_err(),
                    "cannot unseal via move_reserve"
                );
            }
            {
                let tx = begin_write_tx(&mut client, TxMode::Admin)
                    .await
                    .expect("tx");
                assert!(
                    tx.query_one(
                        "SELECT umbel_keyring.move_release_open('m-sm', false, $1, NULL)",
                        &[&secret_tok],
                    )
                    .await
                    .is_err(),
                    "move_release_open must refuse sealed reservation"
                );
            }
            {
                let tx = begin_write_tx(&mut client, TxMode::Admin)
                    .await
                    .expect("tx");
                tx.execute(
                    "SELECT umbel_keyring.move_mark_cleaning('m-sm', $1, true)",
                    &[&secret_tok],
                )
                .await
                .expect("mark cleaning");
                let st: Option<String> = tx
                    .query_one("SELECT umbel_keyring.move_status()", &[])
                    .await
                    .expect("status")
                    .get(0);
                assert_eq!(st.as_deref(), Some("cleaning:m-sm"));
                tx.commit().await.expect("commit");
            }
            {
                let tx = begin_write_tx(&mut client, TxMode::Admin)
                    .await
                    .expect("tx");
                assert!(
                    tx.execute(
                        "SELECT umbel_keyring.move_release_sealed('m-sm', 'wrongtoken1234567890abcdef123456')",
                        &[],
                    )
                    .await
                    .is_err(),
                    "move_release_sealed must refuse wrong token"
                );
            }
            {
                let tx = begin_write_tx(&mut client, TxMode::Admin)
                    .await
                    .expect("tx");
                tx.execute(
                    "SELECT umbel_keyring.move_release_sealed('m-sm', $1)",
                    &[&secret_tok],
                )
                .await
                .expect("release sealed with exact token");
                let st: Option<String> = tx
                    .query_one("SELECT umbel_keyring.move_status()", &[])
                    .await
                    .expect("status")
                    .get(0);
                assert_eq!(st, None);
                tx.commit().await.expect("commit");
            }
            Ok::<_, StoreError>(())
        })
        .expect("state machine checks");
}

#[test]
fn inspect_state_move_ownership_and_pinned_key_import_require_authoritative_primary() {
    let content_a = PgCluster::start().expect("start primary A");
    let content_b = PgCluster::start().expect("start primary B");
    let kr_cluster = PgCluster::start().expect("start keyring cluster");
    let (ctx_a, kr_admin, _kr_pool) = setup_move_env(&content_a, &kr_cluster);

    let (pool_b, admin_b) = open_runtime_and_admin(&content_b);
    migrate_meta(&admin_b, content_b.runtime().user()).expect("meta B");
    migrate_state(&admin_b, ctx_a.schema(), content_b.runtime().user(), "pg").expect("state B");
    let ctx_b = PgStateContext::new(
        pool_b,
        Arc::clone(ctx_a.keyring()),
        "pg".to_owned(),
        ctx_a.schema().clone(),
        24,
    );

    let move_id = "move-astra-2";
    let (resumed, tok) = ctx_a
        .key_admin()
        .reserve_for_state_move(move_id)
        .expect("reserve on A");
    assert!(!resumed);

    let pinned_a = ctx_a.key_admin().pin_authority_connection().expect("pin A");
    let stores_a =
        pinned_a.state_stores(move_id, &tok, umbel_store::conformance::suite_projection());
    let key_bytes = [0x5Au8; 48];
    stores_a
        .keys
        .import_key_for_move("approval", &key_bytes, move_id, &tok)
        .expect("pinned import_key_for_move on authoritative A");

    let own_a = ctx_a
        .key_admin()
        .inspect_state_move_ownership(move_id)
        .expect("inspect on authoritative A");
    assert!(own_a.state_reserved_by_us);
    assert!(own_a.keyring_reserved_by_us);
    assert!(!own_a.keyring_sealed_for_us);
    assert!(!own_a.receipt_exists_for_us);
    assert!(own_a.keyring_has_host_keys);

    // Class B: runtime role cannot release open reservation while `host:*` keys exist,
    // even when presenting the authenticated attempt token.
    assert!(
        !ctx_a
            .keyring()
            .release_host_key_move_if_empty(move_id, &tok)
            .expect("release_if_empty"),
        "must return false while host:* keys exist"
    );
    assert!(
        ctx_a
            .keyring()
            .release_host_key_move(move_id, &tok)
            .is_err(),
        "runtime release_host_key_move must refuse while host:* keys exist"
    );

    // Astra #2: `inspect_state_move_ownership` on NON-authoritative B MUST fail closed.
    let err_b = ctx_b
        .key_admin()
        .inspect_state_move_ownership(move_id)
        .expect_err("non-authoritative B must fail closed on inspect_state_move_ownership");
    assert!(
        matches!(err_b, StoreError::Conflict { .. } | StoreError::Invalid(_)),
        "expected authority Conflict/Invalid, got {err_b:?}"
    );

    let mut keys_map = BTreeMap::new();
    let digest = format!("sha256:{}", encode_hex(&sha2::Sha256::digest(key_bytes)));
    keys_map.insert("approval".to_owned(), digest);
    ctx_a
        .key_admin()
        .record_state_move_receipt(&pinned_a, move_id, &tok, "sha256:receipt-astra2", &keys_map)
        .expect("record receipt on A");

    assert!(
        stores_a
            .keys
            .import_key_for_move("confirmation", &[0x11u8; 32], move_id, &tok)
            .is_err(),
        "import_key_for_move must refuse after keyring seal"
    );
    let kr_admin_2 =
        Arc::new(PgAdminConnection::connect(admin_tcp_config(&kr_cluster)).expect("kr admin 2"));
    assert!(
        ctx_a
            .key_admin()
            .abort_state_move_reservation(move_id, Some(kr_admin_2))
            .is_err(),
        "abort must refuse once sealed/receipt committed"
    );

    let fence = ctx_a
        .key_admin()
        .acquire_cleanup_fence(move_id, "sha256:receipt-astra2", true)
        .expect("acquire cleanup fence");
    assert!(
        ctx_b
            .key_admin()
            .bind_state_database_admin_report(&kr_admin)
            .is_err(),
        "rebind must refuse while cleanup fence is active"
    );
    ctx_a
        .key_admin()
        .release_state_move_reservation(move_id)
        .expect("release reservation after receipt");
    fence.release();

    // Now rebind authoritative @state to B -> superseded A MUST fail closed on inspection!
    let rebind = ctx_b
        .key_admin()
        .bind_state_database_admin_report(&kr_admin)
        .expect("rebind to B after move release");
    assert!(!rebind.preserved_active_move);
    let err_a_after = ctx_a
        .key_admin()
        .inspect_state_move_ownership(move_id)
        .expect_err("superseded A must fail closed on inspect_state_move_ownership");
    assert!(
        matches!(err_a_after, StoreError::Conflict { .. }),
        "expected Conflict on superseded A, got {err_a_after:?}"
    );
    let _ = runtime_tcp_config(&content_a);
    assert_eq!(
        stores_a.keys.read_key("approval").expect("read").as_deref(),
        Some(&key_bytes[..])
    );
}

#[test]
fn content_imports_refuse_to_commit_on_superseded_primary_after_rebind() {
    use umbel_store::state::{CursorActor, CursorRecord, CursorStore as _};

    let content_a = PgCluster::start().expect("start primary A");
    let content_b = PgCluster::start().expect("start primary B");
    let kr_cluster = PgCluster::start().expect("start keyring cluster");
    let (ctx_a, kr_admin, _kr_pool) = setup_move_env(&content_a, &kr_cluster);

    let (pool_b, admin_b) = open_runtime_and_admin(&content_b);
    migrate_meta(&admin_b, content_b.runtime().user()).expect("meta B");
    migrate_state(&admin_b, ctx_a.schema(), content_b.runtime().user(), "pg").expect("state B");
    let ctx_b = PgStateContext::new(
        pool_b,
        Arc::clone(ctx_a.keyring()),
        "pg".to_owned(),
        ctx_a.schema().clone(),
        24,
    );
    let s = ctx_a.schema().as_str().to_owned();
    let move_id = "move-b2-failover";
    let (resumed, tok) = ctx_a
        .key_admin()
        .reserve_for_state_move(move_id)
        .expect("reserve on A");
    assert!(!resumed);

    let pinned_a = ctx_a.key_admin().pin_authority_connection().expect("pin A");
    let stores_a =
        pinned_a.state_stores(move_id, &tok, umbel_store::conformance::suite_projection());
    let line1 = serde_json::json!({
        "seq": 1,
        "at": "2026-12-03T10:00:00.000Z",
        "traceId": "tr-1",
        "payload": "first",
        "space": "main",
        "access": ["human:ada"],
    })
    .to_string();
    stores_a
        .events
        .import_journal_entry(1, &line1)
        .expect("journal import #1 on authoritative A");

    // Replicate A's authenticated `move:<move_id>` row to B to model a same-build failover
    // replica that carries the matching open reservation.
    let pool_a_inner = ctx_a.pool().inner().clone();
    let s_clone = s.clone();
    let move_res_id = format!("move:{move_id}");
    let move_row = ctx_a
        .pool()
        .runtime()
        .block_on(async move {
            let mut client = pool_a_inner.get().await.expect("A client");
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false)
                .await
                .expect("read tx");
            let row = tx
                .query_one(
                    &format!(
                        "SELECT instance_id, epoch, binary_version, config_digest, started_at, \
                                heartbeat_at, wrapped_key, sealed_mirror \
                         FROM {s_clone}.deployment_instances WHERE instance_id = $1"
                    ),
                    &[&move_res_id],
                )
                .await
                .expect("read move row on A");
            tx.commit().await.expect("commit");
            Ok::<_, StoreError>((
                row.get::<_, String>(0),
                row.get::<_, i64>(1),
                row.get::<_, String>(2),
                row.get::<_, String>(3),
                row.get::<_, i64>(4),
                row.get::<_, i64>(5),
                row.get::<_, Vec<u8>>(6),
                row.get::<_, Vec<u8>>(7),
            ))
        })
        .expect("copy move row from A");
    let pool_b_inner = ctx_b.pool().inner().clone();
    let s_clone = s.clone();
    ctx_b
        .pool()
        .runtime()
        .block_on(async move {
            let mut client = pool_b_inner.get().await.expect("B client");
            let tx = begin_write_tx(&mut client, TxMode::Admin)
                .await
                .expect("write tx B");
            tx.execute(
                &format!(
                    "INSERT INTO {s_clone}.deployment_instances \
                     (instance_id, epoch, binary_version, config_digest, started_at, heartbeat_at, wrapped_key, sealed_mirror) \
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)"
                ),
                &[
                    &move_row.0,
                    &move_row.1,
                    &move_row.2,
                    &move_row.3,
                    &move_row.4,
                    &move_row.5,
                    &move_row.6,
                    &move_row.7,
                ],
            )
            .await
            .expect("replicate move row to B");
            tx.commit().await.expect("commit B");
            Ok::<_, StoreError>(())
        })
        .expect("seed B replica");

    // Rebind keyring authority to B (preserving the active open move reservation!).
    let rebind = ctx_b
        .key_admin()
        .bind_state_database_admin_report(&kr_admin)
        .expect("rebind authority to B");
    assert!(
        rebind.preserved_active_move,
        "B carries the matching reservation so active move stays open"
    );

    // B2: further content imports on superseded primary A (reusing its open pinned socket where
    // A's local `move:<id>` row still matches and no receipt exists) MUST fail closed BEFORE commit
    // and leave zero new rows on A.
    let line2 = serde_json::json!({
        "seq": 2,
        "at": "2026-12-03T10:00:01.000Z",
        "traceId": "tr-2",
        "payload": "must-not-commit-to-superseded-A",
        "space": "main",
        "access": ["human:ada"],
    })
    .to_string();
    assert!(
        stores_a.events.import_journal_entry(2, &line2).is_err(),
        "journal import on superseded primary A must fail closed (B2)"
    );
    assert!(
        stores_a
            .cursors
            .write(
                "main",
                "k1",
                &CursorRecord {
                    version: 0,
                    actor: CursorActor {
                        kind: "human".to_owned(),
                        id: "ada".to_owned(),
                    },
                    consumer: "sync".to_owned(),
                    cursor: "v0:main:1".to_owned(),
                    updated_at: "2026-12-03T10:00:01.000Z".to_owned(),
                },
            )
            .is_err(),
        "cursor import on superseded primary A must fail closed (B2)"
    );

    // B2: `sync_seq_after_import` (`setval`) and `limits.replace_all_for_import` (`nextval`) MUST
    // acquire and verify the keyring authority fence BEFORE mutating PostgreSQL sequences so a
    // superseded primary's sequences are never advanced on a rejected write.
    let hwm_before = stores_a.usage.sequence_high_water().expect("hwm before");
    assert_eq!(hwm_before, 0);
    assert!(
        stores_a.usage.sync_seq_after_import(Some(999)).is_err(),
        "sync_seq_after_import on superseded primary A must fail closed before setval (B2)"
    );
    assert_eq!(
        stores_a.usage.sequence_high_water().expect("hwm after"),
        0,
        "rejected sync_seq_after_import must NOT advance usage_events.seq on superseded A (B2)"
    );
    assert!(
        stores_a
            .limits
            .replace_all_for_import(&[("k1".to_owned(), 100, 200)], &[])
            .is_err(),
        "replace_all_for_import on superseded primary A must fail closed before nextval (B2)"
    );

    // B2: `begin_read_tx(..., false)` MUST explicitly set `READ COMMITTED` even if the session
    // default isolation level is `REPEATABLE READ`.
    let pool_a_inner = ctx_a.pool().inner().clone();
    let iso: String = ctx_a
        .pool()
        .runtime()
        .block_on(async move {
            let mut client = pool_a_inner.get().await.expect("A client");
            client
                .batch_execute(
                    "SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL REPEATABLE READ",
                )
                .await
                .expect("set session repeatable read");
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false)
                .await
                .expect("read tx");
            let level: String = tx
                .query_one("SELECT current_setting('transaction_isolation')", &[])
                .await
                .expect("isolation")
                .get(0);
            tx.commit().await.expect("commit");
            client
                .batch_execute(
                    "SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL READ COMMITTED",
                )
                .await
                .expect("restore read committed");
            Ok::<_, StoreError>(level)
        })
        .expect("check isolation level");
    assert_eq!(iso, "read committed");

    // Confirm zero new journal or cursor rows committed to superseded A.
    let pool_a_inner = ctx_a.pool().inner().clone();
    let s_clone = s.clone();
    let a_journal_count: i64 = ctx_a
        .pool()
        .runtime()
        .block_on(async move {
            let mut client = pool_a_inner.get().await.expect("A client");
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false)
                .await
                .expect("read tx");
            let cnt: i64 = tx
                .query_one(&format!("SELECT count(*) FROM {s_clone}.journal"), &[])
                .await
                .expect("count A journal")
                .get(0);
            tx.commit().await.expect("commit");
            Ok::<_, StoreError>(cnt)
        })
        .expect("count A journal");
    assert_eq!(a_journal_count, 1);
    let a_cursors = stores_a.cursors.snapshot_all().expect("cursors A");
    assert!(a_cursors.is_empty());
}
