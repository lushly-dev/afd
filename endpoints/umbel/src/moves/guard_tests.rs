//! Regression tests for Part 4 host move engine, reconciliation, and D240 backup/restore guards.
#![allow(clippy::expect_used, clippy::unwrap_used, clippy::too_many_arguments)]

use std::fs;
use std::sync::Arc;

use afd::CommandContext;
use serde_json::json;
use umbel_store::StoreError;
use umbel_store::conformance::samples;
use umbel_store_embedded::{StoreOptions, TantivyIndex};
use umbel_store_postgres::{ATTEST_KEY, FilesKeyring, KeyringBackend, NAMING_KEY};
use zeroize::Zeroizing;

use super::channel::compute_backend_lexical_digest;
use super::errors::MoveError;
use super::ops::{inspect_backend_move_state, verify_live_switched_embedded_target};
use super::record::{MoveEnd, MoveHeads, MoveRecord, MoveState};
use crate::backends::postgres::PgBackendHub;
use crate::host::HostBuilder;
use crate::store::{Stores, codes};
use crate::workspace::{EMBEDDED_BACKEND, SpaceId, Workspace};

fn cli_operator_context() -> CommandContext {
    let mut ctx = CommandContext::new().with_interface(afd::CommandInterface::Cli);
    crate::principal::Principal::new(
        afd::Actor::new(afd::ActorKind::Human).with_id("ada"),
        crate::principal::Transport::Cli,
        crate::principal::Authentication::Process,
    )
    .apply(&mut ctx);
    crate::authority::seal_cli(&mut ctx);
    ctx
}

fn setup_workspace(
    toml: &str,
) -> (
    tempfile::TempDir,
    Arc<Workspace>,
    [u8; 32],
    Zeroizing<[u8; 32]>,
) {
    let dir = tempfile::tempdir().expect("tempdir");
    fs::write(dir.path().join("umbel.toml"), toml).expect("write umbel.toml");
    let kr = FilesKeyring::open(dir.path().join("state/keys/keyring")).expect("open keyring");
    let attest = kr.get_or_create_long_lived(ATTEST_KEY).expect("attest");
    let naming = kr.get_or_create_long_lived(NAMING_KEY).expect("naming");
    let ws = Arc::new(Workspace::open(dir.path()).expect("open workspace"));
    (dir, ws, *attest, naming)
}

fn build_signed_record(
    move_id: &str,
    space: &str,
    from_backend: &str,
    from_sid: &str,
    to_backend: &str,
    to_sid: &str,
    state: MoveState,
    attest: &[u8; 32],
) -> (MoveRecord, String) {
    let mut rec = MoveRecord {
        version: 1,
        id: move_id.to_owned(),
        space: space.to_owned(),
        from: MoveEnd {
            backend: from_backend.to_owned(),
            store_id: from_sid.to_owned(),
        },
        to: MoveEnd {
            backend: to_backend.to_owned(),
            store_id: to_sid.to_owned(),
        },
        digest: format!("sha256:{}", "0".repeat(64)),
        heads: MoveHeads {
            documents: 0,
            memory: 0,
        },
        state,
        frozen_at: "2026-12-01T00:00:00.000Z".to_owned(),
        copied_at: matches!(
            state,
            MoveState::Verified | MoveState::Switched | MoveState::Retired
        )
        .then(|| "2026-12-01T00:00:01.000Z".to_owned()),
        switched_at: matches!(state, MoveState::Switched | MoveState::Retired)
            .then(|| "2026-12-01T00:00:02.000Z".to_owned()),
        retired_at: matches!(state, MoveState::Retired)
            .then(|| "2026-12-01T00:00:03.000Z".to_owned()),
        mac: String::new(),
    };
    rec.sign(attest).expect("sign record");
    let json_str = String::from_utf8(rec.to_signed_json_bytes().expect("signed json")).unwrap();
    (rec, json_str)
}

fn prepare_embedded_target_in_state(
    ws: &Workspace,
    space: &SpaceId,
    move_id: &str,
    final_state: MoveState,
    attest: &[u8; 32],
) -> String {
    let space_dir = ws.layout().space_state_dir(space);
    let opts = StoreOptions {
        lock_timeout_ms: ws.config().store.lock_timeout_ms,
    };
    let verifier = crate::store::embedded::build_move_record_verifier(
        ws.config().clone(),
        ws.root().to_path_buf(),
    );
    let sid = umbel_store_embedded::prepare_embedded_move_target(
        &space_dir,
        space.as_str(),
        move_id,
        opts,
        &verifier,
        |store_id| {
            let (_, json) = build_signed_record(
                move_id,
                space.as_str(),
                "pg1",
                "src-pg-1",
                EMBEDDED_BACKEND,
                store_id,
                MoveState::Copying,
                attest,
            );
            Ok(json)
        },
    )
    .expect("prepare embedded target");
    if matches!(
        final_state,
        MoveState::Verified | MoveState::Switched | MoveState::Retired
    ) {
        let (_, verified_json) = build_signed_record(
            move_id,
            space.as_str(),
            "pg1",
            "src-pg-1",
            EMBEDDED_BACKEND,
            &sid,
            MoveState::Verified,
            attest,
        );
        umbel_store_embedded::transition_embedded_move_record_cas(
            &space_dir,
            space.as_str(),
            opts,
            move_id,
            &sid,
            &["copying"],
            &verified_json,
            Some(ws.connection_limit()),
            Some(&verifier),
            |raw| {
                let cur = MoveRecord::parse_and_verify(raw.as_bytes(), None, attest)?;
                Ok((cur.id, cur.state.as_str().to_owned()))
            },
        )
        .expect("copying -> verified");
    }
    if matches!(final_state, MoveState::Switched | MoveState::Retired) {
        let (_, switched_json) = build_signed_record(
            move_id,
            space.as_str(),
            "pg1",
            "src-pg-1",
            EMBEDDED_BACKEND,
            &sid,
            MoveState::Switched,
            attest,
        );
        umbel_store_embedded::transition_embedded_move_record_cas(
            &space_dir,
            space.as_str(),
            opts,
            move_id,
            &sid,
            &["verified"],
            &switched_json,
            Some(ws.connection_limit()),
            Some(&verifier),
            |raw| {
                let cur = MoveRecord::parse_and_verify(raw.as_bytes(), None, attest)?;
                Ok((cur.id, cur.state.as_str().to_owned()))
            },
        )
        .expect("verified -> switched");
    }
    sid
}

/// Blocker #1: Recovery MUST authenticate the embedded target under `move.lock` and require an
/// intact `store.sqlite3` whose actual `meta.store_id` matches the signed `to.storeId` before
/// retiring the peer source.
#[test]
fn b1_verify_live_switched_embedded_target_rejects_missing_or_mismatched_sqlite() {
    let (_dir, ws, attest, _naming) = setup_workspace(
        "config_version = 10\n[principal]\nlocal_id = \"ada\"\n[spaces.main]\n[keyring]\nkind = \"files\"\n",
    );
    let space = SpaceId::parse("main").unwrap();
    let sid =
        prepare_embedded_target_in_state(&ws, &space, "mv-b1-check", MoveState::Switched, &attest);

    // Intact switched target passes durability barrier and identity verification.
    verify_live_switched_embedded_target(&ws, &space, &sid).expect("intact switched target passes");

    // Removing `store.sqlite3` while leaving `move.json` intact MUST fail Corrupt without
    // recreating an empty `store.sqlite3`.
    let store_db = ws
        .layout()
        .space_state_dir(&space)
        .join("store")
        .join("store.sqlite3");
    fs::remove_file(&store_db).expect("remove store.sqlite3");
    let err = verify_live_switched_embedded_target(&ws, &space, &sid)
        .expect_err("missing store.sqlite3 must fail Corrupt");
    assert!(
        matches!(err, MoveError::Corrupt { .. }),
        "expected Corrupt on missing store.sqlite3, got: {err:?}"
    );
    assert!(
        !store_db.exists(),
        "verification must not create an empty replacement store.sqlite3"
    );

    // Replacing `store.sqlite3` with a different incarnation MUST also fail Corrupt.
    let other_dir = tempfile::tempdir().expect("other dir");
    let opts = StoreOptions {
        lock_timeout_ms: ws.config().store.lock_timeout_ms,
    };
    let _other = umbel_store_embedded::EmbeddedBackend::new(other_dir.path(), opts)
        .open_space_concrete("main")
        .expect("create other incarnation");
    fs::copy(other_dir.path().join("main/store/store.sqlite3"), &store_db)
        .expect("copy foreign store.sqlite3");
    let err_mismatch = verify_live_switched_embedded_target(&ws, &space, &sid)
        .expect_err("mismatched store.sqlite3 must fail Corrupt");
    assert!(
        matches!(err_mismatch, MoveError::Corrupt { .. }),
        "expected Corrupt on mismatched store.sqlite3, got: {err_mismatch:?}"
    );
}

/// Blocker #2: Lexical digest verification on a `verified` embedded target with a committed index
/// (`index/v2/meta.json` present) MUST open via `TantivyIndex::open_for_move_admin` with verifier
/// and `ConnectionLimit` instead of failing `Unavailable`.
#[test]
fn b2_compute_backend_lexical_digest_succeeds_on_verified_embedded_target_with_index() {
    let (_dir, ws, attest, _naming) = setup_workspace(
        "config_version = 10\n[principal]\nlocal_id = \"ada\"\n[spaces.main]\n[keyring]\nkind = \"files\"\n",
    );
    let space = SpaceId::parse("main").unwrap();
    let move_id = "mv-b2-idx";
    let sid = prepare_embedded_target_in_state(&ws, &space, move_id, MoveState::Copying, &attest);

    let space_dir = ws.layout().space_state_dir(&space);
    let opts = StoreOptions {
        lock_timeout_ms: ws.config().store.lock_timeout_ms,
    };
    let verifier = crate::store::embedded::build_move_record_verifier(
        ws.config().clone(),
        ws.root().to_path_buf(),
    );
    let idx = TantivyIndex::open_for_move_admin(
        &space_dir,
        space.as_str(),
        opts,
        Some(ws.connection_limit().clone()),
        Some(Arc::clone(&verifier)),
    )
    .expect("open index for move admin");
    let mut writer = idx
        .begin_write_for_move(move_id, &sid)
        .expect("move-bound writer");
    writer
        .replace(
            &"notes/hello".to_owned(),
            vec![samples::chunk(
                "notes/hello",
                0,
                "Hello",
                "Lexical verification content for verified embedded target",
                &["space"],
            )],
        )
        .expect("replace chunk");
    writer.commit(1).expect("commit index");
    drop(idx);

    // Transition copying -> verified so switch-time lexical verification runs on a `verified` target.
    let (_, verified_json) = build_signed_record(
        move_id,
        space.as_str(),
        "pg1",
        "src-pg-1",
        EMBEDDED_BACKEND,
        &sid,
        MoveState::Verified,
        &attest,
    );
    umbel_store_embedded::transition_embedded_move_record_cas(
        &space_dir,
        space.as_str(),
        opts,
        move_id,
        &sid,
        &["copying"],
        &verified_json,
        Some(ws.connection_limit()),
        Some(&verifier),
        |raw| {
            let cur = MoveRecord::parse_and_verify(raw.as_bytes(), None, &attest)?;
            Ok((cur.id, cur.state.as_str().to_owned()))
        },
    )
    .expect("copying -> verified");
    assert!(
        space_dir
            .join("index")
            .join(umbel_store_embedded::INDEX_SCHEMA_DIR)
            .join("meta.json")
            .is_file()
    );

    let pg_hub = PgBackendHub::new(Arc::clone(&ws));
    let digest = compute_backend_lexical_digest(
        &ws,
        &pg_hub,
        &space,
        EMBEDDED_BACKEND,
        Some((move_id, &sid)),
    )
    .expect("verified embedded target lexical digest must succeed");
    assert!(digest.as_str().starts_with("sha256:"));
}

/// Blocker #3: An embedded space previously moved in under move A (`mv:<A>:*`) and later retired
/// as the source of move B MUST authenticate cleanly against B's `from.storeId` in both `retiring`
/// and `retired` states instead of returning `STORE_CORRUPT`.
#[test]
fn b3_inspect_backend_move_state_accepts_second_move_source_retirement_of_mv_a_store() {
    let (_dir, ws, attest, naming) = setup_workspace(
        "config_version = 10\n[principal]\nlocal_id = \"ada\"\n[spaces.main]\n[keyring]\nkind = \"files\"\n",
    );
    let space = SpaceId::parse("main").unwrap();
    let sid_a = prepare_embedded_target_in_state(&ws, &space, "mv-a", MoveState::Switched, &attest);
    let (_, rec_b_json) = build_signed_record(
        "mv-b",
        space.as_str(),
        EMBEDDED_BACKEND,
        &sid_a,
        "pg1",
        "mv:mv-b:2222",
        MoveState::Switched,
        &attest,
    );
    let space_dir = ws.layout().space_state_dir(&space);
    let pg_hub = PgBackendHub::new(Arc::clone(&ws));

    // Case 1: crashed at `retiring` (store.sqlite3 still present with `mv:mv-a:*`).
    fs::write(
        space_dir.join("move.json"),
        serde_json::to_vec(&json!({
            "version": 1,
            "state": "retiring",
            "moveId": "mv-b",
            "storeId": sid_a,
            "targetBackend": "pg1",
            "retiredAt": "2026-12-01T00:05:00.000Z",
            "aborted": false,
            "moveRecord": rec_b_json,
        }))
        .unwrap(),
    )
    .expect("write retiring move.json");
    let retiring =
        inspect_backend_move_state(&ws, &pg_hub, &space, EMBEDDED_BACKEND, &attest, &naming)
            .expect("retiring second-move source must authenticate");
    assert_eq!(
        retiring.retired.as_ref().map(|r| r.move_id.as_str()),
        Some("mv-b")
    );
    assert_eq!(
        retiring.latest_move.as_ref().map(|r| r.id.as_str()),
        Some("mv-b")
    );
    assert!(!retiring.retired_aborted);

    // Case 2: finished `retired` tombstone (store files removed, `storeId` still `mv:mv-a:*`).
    fs::remove_dir_all(space_dir.join("store")).expect("remove store dir");
    let _ = fs::remove_dir_all(space_dir.join("index"));
    fs::write(
        space_dir.join("move.json"),
        serde_json::to_vec(&json!({
            "version": 1,
            "state": "retired",
            "moveId": "mv-b",
            "storeId": sid_a,
            "targetBackend": "pg1",
            "retiredAt": "2026-12-01T00:05:00.000Z",
            "aborted": false,
            "moveRecord": rec_b_json,
        }))
        .unwrap(),
    )
    .expect("write retired move.json");
    let retired =
        inspect_backend_move_state(&ws, &pg_hub, &space, EMBEDDED_BACKEND, &attest, &naming)
            .expect("retired second-move source must authenticate");
    assert_eq!(
        retired.retired.as_ref().map(|r| r.move_id.as_str()),
        Some("mv-b")
    );
    assert!(retired.retired.as_ref().is_some_and(|r| r.completed));
}

/// Blocker #4: Calling `store-restore` through the full Host command registry on an embedded space
/// with `move.json` (`verified` or `retired`) MUST refuse with `STORE_RESTORE_NOT_EMPTY` pointing
/// to `store-move` WITHOUT invoking move reconciliation or mutating `move.json`.
#[test]
fn b4_store_restore_through_registry_refuses_move_json_without_advancing_move() {
    let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
    for state in [MoveState::Verified, MoveState::Retired] {
        let (dir, ws, attest, _naming) = setup_workspace(
            "config_version = 10\n[principal]\nlocal_id = \"ada\"\n[spaces.main]\n[keyring]\nkind = \"files\"\n",
        );
        let space = SpaceId::parse("main").unwrap();
        let space_dir = ws.layout().space_state_dir(&space);
        if state == MoveState::Verified {
            let _ = prepare_embedded_target_in_state(
                &ws,
                &space,
                "mv-b4-reg",
                MoveState::Verified,
                &attest,
            );
        } else {
            fs::create_dir_all(&space_dir).expect("mkdir space");
            fs::write(
                space_dir.join("move.json"),
                serde_json::to_vec(&json!({
                    "version": 1,
                    "state": "retired",
                    "moveId": "mv-b4-ret",
                    "targetBackend": "pg1",
                    "retiredAt": "2026-12-01T00:01:00.000Z",
                    "aborted": false,
                }))
                .unwrap(),
            )
            .expect("write retired move.json");
        }
        let move_json_before = fs::read(space_dir.join("move.json")).expect("read move.json");

        // Write a minimal D214 physical backup manifest so `store-restore` reaches occupancy check.
        let bk_dir = dir.path().join("bk-phys");
        fs::create_dir_all(&bk_dir).expect("mkdir bk-phys");
        fs::write(
            bk_dir.join("manifest.json"),
            serde_json::to_vec(&json!({
                "version": crate::versions::STORE_BACKUP_VERSION,
                "space": "main",
                "files": []
            }))
            .unwrap(),
        )
        .expect("write manifest");

        let host = HostBuilder::open(dir.path())
            .expect("open host")
            .seal()
            .expect("seal host");
        let ctx = cli_operator_context();
        let res = rt.block_on(host.registry().execute(
            "store-restore",
            json!({ "path": "bk-phys" }),
            Some(ctx),
        ));
        assert!(!res.success, "store-restore must fail for state {state:?}");
        let err = res.error.expect("error present");
        assert_eq!(
            err.code,
            codes::STORE_RESTORE_NOT_EMPTY,
            "expected STORE_RESTORE_NOT_EMPTY for {state:?}, got {err:?}"
        );
        assert!(
            err.suggestion
                .as_deref()
                .is_some_and(|s| s.contains("store-move")),
            "expected store-move suggestion for {state:?}, got {:?}",
            err.suggestion
        );
        let move_json_after = fs::read(space_dir.join("move.json")).expect("read move.json after");
        assert_eq!(
            move_json_before, move_json_after,
            "store-restore MUST NOT mutate move.json or advance state {state:?}"
        );
    }
}

/// Blockers #5 and #6: `workspace-backup` reconciles declared spaces BEFORE acquiring shared
/// `move.lock` (so a switched embedded target whose signed record still awaits `switched ->
/// retired` finishes PostgreSQL source retirement + exclusive-lock CAS cleanly without
/// self-deadlocking on `move.lock`) AND preserves undeclared space retirement tombstones
/// (`move.json`) under shared `move.lock`.
#[test]
fn b5_b6_workspace_backup_succeeds_on_switched_target_and_preserves_undeclared_tombstone() {
    use umbel_store::{FreezeMark, StoreAdmin as _};

    let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
    let pg = umbel_testkit_pg::PgCluster::start().expect("start pg");
    let host = pg.host();
    let port = pg.port();
    let db = pg.database();
    let rt_user = pg.runtime().user();
    let rt_pw = serde_json::to_string(&pg.runtime().password_file().display().to_string()).unwrap();
    let admin_user = pg.admin().user();
    let admin_pw =
        serde_json::to_string(&pg.admin().password_file().display().to_string()).unwrap();
    let ca_file = serde_json::to_string(&pg.tls().ca_file().display().to_string()).unwrap();
    let toml = format!(
        r#"config_version = 10
[principal]
local_id = "ada"
[spaces.main]
[keyring]
kind = "files"
[backends.pg1]
kind = "postgres"
host = "{host}"
port = {port}
database = "{db}"
user = "{rt_user}"
password_file = {rt_pw}
admin_user = "{admin_user}"
admin_password_file = {admin_pw}
ca_file = {ca_file}
"#
    );
    let (dir, ws, attest, naming) = setup_workspace(&toml);
    let space = SpaceId::parse("main").unwrap();

    // Provision and freeze the `pg1` source space so reconciliation has real work to complete
    // (retiring `pg1` and advancing embedded `move.json` `switched -> retired` under exclusive
    // `move.lock`).
    let admin = umbel_store_postgres::PgAdminConnection::connect(
        umbel_store_postgres::PgConnectConfig::admin(
            umbel_store_postgres::PgEndpoint::Tcp {
                host: host.to_owned(),
                port,
            },
            db,
            umbel_store_postgres::PgRoleCredentials::with_password(
                pg.admin().user(),
                pg.admin().password(),
            ),
        )
        .with_ca_file(pg.tls().ca_file()),
    )
    .expect("admin conn");
    umbel_store_postgres::migrate_meta(&admin, rt_user).expect("migrate meta");
    let schema = umbel_store_postgres::SchemaName::for_space(&naming, space.as_str());
    umbel_store_postgres::migrate_space(&admin, &schema, rt_user, "src-pg-1")
        .expect("migrate pg1 space");
    let pg_hub = PgBackendHub::new(Arc::clone(&ws));
    let rt_pool = pg_hub.pool_for("pg1").expect("pg1 pool");
    umbel_store_postgres::register_space(
        &rt_pool,
        Zeroizing::new(*naming),
        space.as_str(),
        &schema,
    )
    .expect("register pg1 space");
    let (pg_ctx, _) = pg_hub
        .context_for_backend(&space, "pg1")
        .expect("pg1 context");
    pg_ctx.key_admin().initialize_epoch().expect("init epoch 1");
    umbel_store_postgres::PgSpaceAdmin::new(pg_ctx.clone())
        .freeze(FreezeMark {
            move_id: "mv-b5-switched".to_owned(),
            target_backend: EMBEDDED_BACKEND.to_owned(),
            frozen_at: "2026-12-01T00:00:00.000Z".to_owned(),
        })
        .expect("freeze pg1 source");

    let _sid = prepare_embedded_target_in_state(
        &ws,
        &space,
        "mv-b5-switched",
        MoveState::Switched,
        &attest,
    );

    // Also place a retired tombstone for an undeclared space (no `store/` directory).
    let undeclared_dir = ws.layout().space_states_dir().join("old-space");
    fs::create_dir_all(&undeclared_dir).expect("mkdir old-space");
    fs::write(
        undeclared_dir.join("move.json"),
        serde_json::to_vec(&json!({
            "version": 1,
            "state": "retired",
            "moveId": "mv-b6-old",
            "targetBackend": "pg1",
            "retiredAt": "2026-12-01T00:01:00.000Z",
            "aborted": false,
        }))
        .unwrap(),
    )
    .expect("write undeclared move.json");

    let host = HostBuilder::open(dir.path())
        .expect("open host")
        .seal()
        .expect("seal host");
    let ctx = cli_operator_context();
    let res = rt.block_on(host.registry().execute(
        "workspace-backup",
        json!({ "path": "backups/b56" }),
        Some(ctx),
    ));
    assert!(
        res.success,
        "workspace-backup must reconcile switched target before taking shared move.lock and preserve undeclared tombstone: {:?}",
        res.error
    );
    assert!(
        dir.path()
            .join("backups/b56/spaces/main/store.sqlite3")
            .is_file()
    );
    let backed_up_move: serde_json::Value = serde_json::from_slice(
        &fs::read(dir.path().join("backups/b56/state/spaces/main/move.json"))
            .expect("read backed-up main move.json"),
    )
    .expect("parse backed-up main move.json");
    let rec_inner: serde_json::Value = serde_json::from_str(
        backed_up_move["moveRecord"]
            .as_str()
            .expect("moveRecord present"),
    )
    .expect("parse moveRecord");
    assert_eq!(
        rec_inner["state"], "retired",
        "reconciliation before backup lock must have advanced switched -> retired"
    );
    assert!(
        dir.path()
            .join("backups/b56/state/spaces/old-space/move.json")
            .is_file(),
        "undeclared retired space tombstone must be preserved in workspace-backup"
    );

    // Focused #6: restore that exact backup into a fresh workspace using the SAME `umbel.toml`
    // (where `old-space` is undeclared) and verify the marker-only tombstone round-trips without
    // tripping `STORE_RESTORE_SPACE_MISMATCH`.
    let restore_ws_dir = tempfile::tempdir().expect("restore tempdir");
    fs::write(restore_ws_dir.path().join("umbel.toml"), &toml).expect("write restore umbel.toml");
    // Copy the backup directory inside the restore workspace's `backups/` folder so path checks
    // accept it, and copy `state/keys/` so the keyring can verify the restored workspace.
    fn copy_tree(src: &std::path::Path, dst: &std::path::Path) {
        fs::create_dir_all(dst).expect("mkdir");
        for entry in fs::read_dir(src).expect("readdir") {
            let entry = entry.expect("entry");
            let from = entry.path();
            let to = dst.join(entry.file_name());
            if entry.file_type().expect("ft").is_dir() {
                copy_tree(&from, &to);
            } else {
                fs::copy(&from, &to).expect("copy");
            }
        }
    }
    copy_tree(
        &dir.path().join("backups/b56"),
        &restore_ws_dir.path().join("backups/b56"),
    );
    copy_tree(
        &dir.path().join("state/keys"),
        &restore_ws_dir.path().join("state/keys"),
    );
    let restore_host = HostBuilder::open(restore_ws_dir.path())
        .expect("open restore host")
        .seal()
        .expect("seal restore host");
    let restore_res = rt.block_on(restore_host.registry().execute(
        "workspace-restore",
        json!({ "path": "backups/b56" }),
        Some(cli_operator_context()),
    ));
    assert!(
        restore_res.success,
        "workspace-restore must accept marker-only undeclared spaces with the same umbel.toml: {:?}",
        restore_res.error
    );
    assert!(
        restore_ws_dir
            .path()
            .join("state/spaces/old-space/move.json")
            .is_file(),
        "restored workspace must contain the undeclared space tombstone"
    );
}

/// D240, #6275: a source frozen for a move that has not switched is copied by `workspace-backup`
/// with its store, its index and `frozen.json`, and stays frozen.
#[test]
fn workspace_backup_copies_a_frozen_embedded_source() {
    use umbel_store::FreezeMark;

    let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
    let pg = umbel_testkit_pg::PgCluster::start().expect("start pg");
    let quoted = |path: &std::path::Path| serde_json::to_string(&path.display().to_string());
    let toml = format!(
        r#"config_version = 10
[principal]
local_id = "ada"
[spaces.main]
[keyring]
kind = "files"
[backends.pg1]
kind = "postgres"
host = "{}"
port = {}
database = "{}"
user = "{}"
password_file = {}
admin_user = "{}"
admin_password_file = {}
ca_file = {}
"#,
        pg.host(),
        pg.port(),
        pg.database(),
        pg.runtime().user(),
        quoted(pg.runtime().password_file()).unwrap(),
        pg.admin().user(),
        quoted(pg.admin().password_file()).unwrap(),
        quoted(pg.tls().ca_file()).unwrap(),
    );
    let (dir, ws, _attest, _naming) = setup_workspace(&toml);
    // The target is reachable and holds nothing for this move, as when its copy has not begun.
    let admin = umbel_store_postgres::PgAdminConnection::connect(
        umbel_store_postgres::PgConnectConfig::admin(
            umbel_store_postgres::PgEndpoint::Tcp {
                host: pg.host().to_owned(),
                port: pg.port(),
            },
            pg.database(),
            umbel_store_postgres::PgRoleCredentials::with_password(
                pg.admin().user(),
                pg.admin().password(),
            ),
        )
        .with_ca_file(pg.tls().ca_file()),
    )
    .expect("admin conn");
    umbel_store_postgres::migrate_meta(&admin, pg.runtime().user()).expect("migrate meta");
    let stores = Stores::new(Arc::clone(&ws));
    let opened = stores.space("main").expect("open main");
    opened
        .documents
        .put_document(
            samples::document("notes/a", &["space"], "kept text", "tr-1"),
            umbel_store::Expect::Any,
        )
        .expect("put document");
    let mut writer = opened.index.writer().expect("index writer");
    writer
        .replace(
            &"notes/a".to_owned(),
            vec![samples::chunk(
                "notes/a",
                0,
                "Title",
                "kept text",
                &["space"],
            )],
        )
        .expect("index document");
    writer.commit(1).expect("commit index");
    drop(writer);
    let frozen_at = crate::moves::record::format_utc_millis(crate::moves::record::now_ms());
    opened
        .admin
        .freeze(FreezeMark {
            move_id: "mv-frozen-backup".to_owned(),
            target_backend: "pg1".to_owned(),
            frozen_at,
        })
        .expect("freeze main");

    let host = HostBuilder::open(dir.path())
        .expect("open host")
        .seal()
        .expect("seal host");
    let res = rt.block_on(host.registry().execute(
        "workspace-backup",
        json!({ "path": "backups/frozen" }),
        Some(cli_operator_context()),
    ));
    assert!(res.success, "{:?}", res.error);

    let backup = dir.path().join("backups/frozen");
    let frozen = |root: &std::path::Path| fs::read(root.join("state/spaces/main/frozen.json"));
    assert_eq!(
        frozen(&backup).expect("frozen.json in the backup"),
        frozen(dir.path()).expect("the space is still frozen")
    );
    let copied: i64 = rusqlite::Connection::open(backup.join("spaces/main/store.sqlite3"))
        .and_then(|conn| conn.query_row("SELECT count(*) FROM documents", [], |row| row.get(0)))
        .expect("read the copied store");
    assert_eq!(copied, 1);
    // The copied index is whole: it opens in a space of its own and finds the document.
    let probe = tempfile::tempdir().expect("tempdir");
    let index_dir = TantivyIndex::lexical_dir(probe.path());
    fs::create_dir_all(&index_dir).expect("mkdir index");
    for entry in fs::read_dir(TantivyIndex::lexical_dir(&backup.join("spaces/main"))).unwrap() {
        let entry = entry.unwrap();
        fs::copy(entry.path(), index_dir.join(entry.file_name())).expect("copy index file");
    }
    let index = TantivyIndex::open(
        probe.path(),
        "main",
        StoreOptions {
            lock_timeout_ms: 1_000,
        },
    )
    .expect("open the copied index");
    let hits = umbel_store::SearchIndex::search(
        &index,
        &umbel_store::IndexQuery {
            text: "kept".to_owned(),
            filters: umbel_store::IndexFilters::default(),
            limit: 10,
        },
        &umbel_store::ReaderFilter::tokens(["space"]).expect("a valid token"),
    )
    .expect("search the copied index");
    assert!(hits.iter().any(|hit| hit.doc == "notes/a"), "{hits:?}");
    assert!(matches!(opened.index.writer(), Err(StoreError::Frozen)));
}

/// Blocker #7: Embedded identity probes (`EmbeddedStores::space`, `read_embedded_fast_probe_with_limit`,
/// and `inspect_embedded_move_state_with_limit`) MUST obey `store.max_connections` (D204) and return
/// `Busy` when the host connection cap is already occupied on another thread.
#[test]
fn b7_embedded_identity_probes_respect_host_connection_limit() {
    let (_dir, ws, _attest, _naming) = setup_workspace(
        "config_version = 10\n[principal]\nlocal_id = \"ada\"\n[store]\nmax_connections = 1\nlock_timeout_ms = 100\n[spaces.main]\n",
    );
    let stores = Stores::new(Arc::clone(&ws));
    // Populate `main` once so `store.sqlite3` exists on disk.
    let _opened = stores.space("main").expect("initial open");

    // Occupy the single connection turn on another thread.
    let _hold = ws.connection_limit().hold();

    let space = SpaceId::parse("main").unwrap();
    let dir = ws.layout().space_state_dir(&space);
    let opts = StoreOptions {
        lock_timeout_ms: ws.config().store.lock_timeout_ms,
    };
    assert!(
        matches!(
            umbel_store_embedded::read_embedded_fast_probe_with_limit(
                &dir,
                opts,
                Some(ws.connection_limit())
            ),
            Err(StoreError::Busy)
        ),
        "read_embedded_fast_probe_with_limit must obey ConnectionLimit"
    );
    assert!(
        matches!(stores.space("main"), Err(StoreError::Busy)),
        "Stores::space identity probe must obey ConnectionLimit (D204)"
    );
}

/// Focused #1 & #2: `verify_live_switched_target` (used by abort recovery) and
/// `verify_live_switched_embedded_target` reject a switched embedded target whose `store.sqlite3`
/// is missing OR whose `move.json` records a provisioned `memoryStoreId` while `memory.sqlite3`
/// is missing or has a mismatched `meta.store_id`.
#[test]
fn focused_1_2_switched_target_verification_requires_live_store_and_memory_dbs() {
    use super::recovery::verify_live_switched_target;

    let (_dir, ws, attest, naming) = setup_workspace(
        "config_version = 10\n[principal]\nlocal_id = \"ada\"\n[spaces.main]\n[keyring]\nkind = \"files\"\n",
    );
    let space = SpaceId::parse("main").unwrap();
    let space_dir = ws.layout().space_state_dir(&space);
    let opts = StoreOptions {
        lock_timeout_ms: ws.config().store.lock_timeout_ms,
    };
    let move_id = "mv-f12";
    let target_sid =
        prepare_embedded_target_in_state(&ws, &space, move_id, MoveState::Switched, &attest);
    let (rec, _) = build_signed_record(
        move_id,
        space.as_str(),
        "pg1",
        "src-pg-1",
        EMBEDDED_BACKEND,
        &target_sid,
        MoveState::Switched,
        &attest,
    );
    // Provision `memory.sqlite3` on the switched target and record its `store_id` in
    // `move.json.memoryStoreId`.
    let stores = Stores::new(Arc::clone(&ws));
    let opened = stores
        .embedded_space_without_reconcile("main")
        .expect("open switched target");
    let batch = samples::memory_batch(
        1_700_000_000_000,
        vec![samples::memory_entry(
            1,
            "human:ada",
            &["principal:human:ada"],
            "subj",
            "body",
        )],
    );
    opened
        .memory
        .write(batch)
        .expect("provision memory.sqlite3");
    drop(opened);
    drop(stores);
    let mem_sid = umbel_store_embedded::read_embedded_fast_probe_with_limit(
        &space_dir,
        opts,
        Some(ws.connection_limit()),
    )
    .expect("probe mem")
    .mem_db_store_id
    .expect("memory.sqlite3 store_id");

    // Record `memoryStoreId` in `move.json`.
    let mut mf: serde_json::Value =
        serde_json::from_slice(&fs::read(space_dir.join("move.json")).unwrap()).unwrap();
    mf["memoryStoreId"] = json!(mem_sid);
    fs::write(
        space_dir.join("move.json"),
        serde_json::to_vec(&mf).unwrap(),
    )
    .unwrap();

    let pg_hub = PgBackendHub::new(Arc::clone(&ws));
    // Intact `store.sqlite3` + intact `memory.sqlite3` passes both verifiers.
    verify_live_switched_embedded_target(&ws, &space, &target_sid)
        .expect("intact doc + memory DBs verify");
    verify_live_switched_target(
        &ws,
        &pg_hub,
        &space,
        EMBEDDED_BACKEND,
        &rec,
        &attest,
        &naming,
    )
    .expect("verify_live_switched_target passes when both DBs intact");

    // Remove `memory.sqlite3` while keeping `store.sqlite3` intact: MUST fail `Corrupt` (#2).
    for suffix in ["", "-wal", "-shm"] {
        let _ = fs::remove_file(
            space_dir
                .join("store")
                .join(format!("memory.sqlite3{suffix}")),
        );
    }
    assert!(
        matches!(
            verify_live_switched_embedded_target(&ws, &space, &target_sid),
            Err(MoveError::Corrupt { .. })
        ),
        "missing memory.sqlite3 with provisioned memoryStoreId must fail Corrupt"
    );
    assert!(
        matches!(
            verify_live_switched_target(
                &ws,
                &pg_hub,
                &space,
                EMBEDDED_BACKEND,
                &rec,
                &attest,
                &naming,
            ),
            Err(MoveError::Corrupt { .. })
        ),
        "abort-recovery verify_live_switched_target must reject missing memory.sqlite3"
    );

    // Also remove `store.sqlite3` while keeping `move.json`: abort-recovery verifier MUST reject (#1).
    for suffix in ["", "-wal", "-shm"] {
        let _ = fs::remove_file(
            space_dir
                .join("store")
                .join(format!("store.sqlite3{suffix}")),
        );
    }
    assert!(
        matches!(
            verify_live_switched_target(
                &ws,
                &pg_hub,
                &space,
                EMBEDDED_BACKEND,
                &rec,
                &attest,
                &naming,
            ),
            Err(MoveError::Corrupt { .. })
        ),
        "abort-recovery verify_live_switched_target must reject missing store.sqlite3"
    );
}

/// Focused #3: `Stores::embedded_space_for_restore` refuses any space holding `move.json` under
/// `move.lock` without advancing or mutating the move record.
#[test]
fn focused_3_embedded_space_for_restore_refuses_move_json_without_advancing() {
    let (_dir, ws, attest, _naming) = setup_workspace(
        "config_version = 10\n[principal]\nlocal_id = \"ada\"\n[spaces.main]\n[keyring]\nkind = \"files\"\n",
    );
    let space = SpaceId::parse("main").unwrap();
    let space_dir = ws.layout().space_state_dir(&space);
    let _target_sid =
        prepare_embedded_target_in_state(&ws, &space, "mv-f3", MoveState::Verified, &attest);
    let before = fs::read(space_dir.join("move.json")).unwrap();

    let stores = Stores::new(Arc::clone(&ws));
    let err = stores
        .embedded_space_for_restore("main")
        .err()
        .expect("must refuse move.json");
    assert!(
        matches!(err, StoreError::Conflict { current: Some(ref s) } if s == "move.json"),
        "expected Conflict(move.json), got {err:?}"
    );
    assert_eq!(
        before,
        fs::read(space_dir.join("move.json")).unwrap(),
        "embedded_space_for_restore must never mutate move.json"
    );
}

/// Focused #4, #5, #7:
/// - #4: `workspace-backup` refuses a valid `verified` target WITH `store.sqlite3` as `SPACE_MOVING`
///   without switching it.
/// - #5: `workspace-backup` recovers a crashed `meta.import_in_progress` on a cold cache without
///   deadlocking on `move.lock`.
/// - #7: `workspace-backup` refuses a symlinked `frozen.json` with `STORE_CORRUPT` and never
///   copies the linked file's contents.
#[test]
fn focused_4_5_7_workspace_backup_refuses_verified_target_recovers_import_and_rejects_symlinks() {
    let rt = tokio::runtime::Runtime::new().expect("tokio runtime");

    // #4: Valid `verified` target with `store.sqlite3` must NOT be switched by `workspace-backup`.
    {
        let (dir, ws, attest, _naming) = setup_workspace(
            "config_version = 10\n[principal]\nlocal_id = \"ada\"\n[spaces.main]\n[keyring]\nkind = \"files\"\n",
        );
        let space = SpaceId::parse("main").unwrap();
        let space_dir = ws.layout().space_state_dir(&space);
        let _target_sid =
            prepare_embedded_target_in_state(&ws, &space, "mv-f4", MoveState::Verified, &attest);
        let before = fs::read(space_dir.join("move.json")).unwrap();

        let host = HostBuilder::open(dir.path()).unwrap().seal().unwrap();
        let res = rt.block_on(host.registry().execute(
            "workspace-backup",
            json!({ "path": "backups/f4" }),
            Some(cli_operator_context()),
        ));
        assert!(!res.success, "workspace-backup must refuse verified target");
        let err = res.error.expect("error");
        assert_eq!(err.code, codes::SPACE_MOVING);
        assert_eq!(
            before,
            fs::read(space_dir.join("move.json")).unwrap(),
            "workspace-backup must not switch or mutate a verified target"
        );
    }

    // #5: Cold-cache `workspace-backup` recovers crashed `meta.import_in_progress` without
    // self-deadlocking on `move.lock`.
    {
        let (dir, ws, _attest, _naming) = setup_workspace(
            "config_version = 10\n[principal]\nlocal_id = \"ada\"\n[store]\nlock_timeout_ms = 200\n[spaces.main]\n",
        );
        let stores = Stores::new(Arc::clone(&ws));
        let _opened = stores.space("main").expect("create store.sqlite3");
        drop(stores);
        let space = SpaceId::parse("main").unwrap();
        let store_db = ws
            .layout()
            .space_state_dir(&space)
            .join("store/store.sqlite3");
        let conn = rusqlite::Connection::open(&store_db).expect("open store.sqlite3");
        conn.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('import_in_progress', '{\"memory_existed\":false}')",
            [],
        )
        .expect("inject crashed import_in_progress");
        drop(conn);

        // Fresh cold-cache host runs `workspace-backup`.
        let host = HostBuilder::open(dir.path()).unwrap().seal().unwrap();
        let res = rt.block_on(host.registry().execute(
            "workspace-backup",
            json!({ "path": "backups/f5" }),
            Some(cli_operator_context()),
        ));
        assert!(
            res.success,
            "cold-cache workspace-backup must recover crashed import_in_progress without deadlocking: {:?}",
            res.error
        );
    }

    // #7: Symlinked `frozen.json` in an undeclared marker directory MUST be refused with
    // `STORE_CORRUPT` and never copied into the backup.
    #[cfg(unix)]
    {
        let (dir, ws, _attest, _naming) = setup_workspace(
            "config_version = 10\n[principal]\nlocal_id = \"ada\"\n[spaces.main]\n",
        );
        let secret_file = dir.path().join("state/keys/secret.txt");
        fs::create_dir_all(secret_file.parent().unwrap()).unwrap();
        fs::write(&secret_file, b"TOP_SECRET_KEY_BYTES").unwrap();

        let undeclared_dir = ws.layout().space_states_dir().join("old-space");
        fs::create_dir_all(&undeclared_dir).unwrap();
        fs::write(
            undeclared_dir.join("move.json"),
            serde_json::to_vec(&json!({
                "version": 1,
                "state": "retired",
                "moveId": "mv-f7",
                "targetBackend": "pg1",
                "retiredAt": "2026-12-01T00:01:00.000Z",
                "aborted": false,
            }))
            .unwrap(),
        )
        .unwrap();
        std::os::unix::fs::symlink(&secret_file, undeclared_dir.join("frozen.json"))
            .expect("create symlink frozen.json");

        let host = HostBuilder::open(dir.path()).unwrap().seal().unwrap();
        let res = rt.block_on(host.registry().execute(
            "workspace-backup",
            json!({ "path": "backups/f7" }),
            Some(cli_operator_context()),
        ));
        assert!(
            !res.success,
            "workspace-backup must refuse symlinked frozen.json"
        );
        assert_eq!(res.error.expect("err").code, codes::STORE_CORRUPT);
        assert!(
            !dir.path()
                .join("backups/f7/state/spaces/old-space/frozen.json")
                .exists(),
            "symlink target must never be copied into the backup"
        );
    }
}

/// Focused #8: `read_embedded_fast_probe_with_limit` reports `frozen == true` when only
/// `memory.sqlite3` carries `meta.move_frozen` (crash during freeze before `frozen.json` or
/// `store.sqlite3` commit).
#[test]
fn focused_8_fast_probe_detects_memory_only_freeze_mark() {
    let (_dir, ws, _attest, _naming) =
        setup_workspace("config_version = 10\n[principal]\nlocal_id = \"ada\"\n[spaces.main]\n");
    let space = SpaceId::parse("main").unwrap();
    let space_dir = ws.layout().space_state_dir(&space);
    let opts = StoreOptions {
        lock_timeout_ms: ws.config().store.lock_timeout_ms,
    };
    let stores = Stores::new(Arc::clone(&ws));
    let opened = stores.space("main").expect("open space");
    let batch = samples::memory_batch(
        1_700_000_000_000,
        vec![samples::memory_entry(
            1,
            "human:ada",
            &["principal:human:ada"],
            "subj",
            "body",
        )],
    );
    opened.memory.write(batch).expect("create memory.sqlite3");
    drop(opened);
    drop(stores);

    // Inject `meta.move_frozen` into `memory.sqlite3` ONLY (no `frozen.json`, no mark in `store.sqlite3`).
    let mem_db = space_dir
        .join("store")
        .join(umbel_store_embedded::MEMORY_FILE);
    let conn = rusqlite::Connection::open(&mem_db).expect("open memory.sqlite3");
    conn.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('move_frozen', '{\"moveId\":\"mv-f8\",\"targetBackend\":\"pg1\",\"frozenAt\":\"2026-12-01T00:00:00.000Z\"}')",
        [],
    )
    .expect("inject memory-only move_frozen");
    drop(conn);

    let probe = umbel_store_embedded::read_embedded_fast_probe_with_limit(
        &space_dir,
        opts,
        Some(ws.connection_limit()),
    )
    .expect("fast probe");
    assert!(
        probe.frozen,
        "fast probe must detect meta.move_frozen in memory.sqlite3 alone"
    );
}

/// Narrow confirmation regressions for #3 (locked restore emptiness + peer frozen-source check),
/// #4 (backup reconciliation / import recovery refuse transitioning targets under lock), #6
/// (`plain_relative` rejects repeated slashes), and #7 (lone symlinked marker in undeclared space
/// refused with `STORE_CORRUPT`).
#[test]
fn narrow_3_4_6_7_restore_peer_check_backup_locks_plain_relative_and_lone_symlink() {
    use umbel_store::{FreezeMark, StoreAdmin as _};

    // #6b: repeated separators in manifest paths are refused by `plain_relative`.
    assert!(!crate::commands::backup_files::plain_relative(
        "state/spaces//old/events.jsonl"
    ));
    assert!(!crate::commands::backup_files::plain_relative(
        "/state/spaces/main/move.json"
    ));
    assert!(!crate::commands::backup_files::plain_relative(
        "state/spaces/main/move.json/"
    ));
    assert!(crate::commands::backup_files::plain_relative(
        "state/spaces/old-space/move.json"
    ));

    // #3a: `is_space_empty_for_restore_with` refuses a copying target with crashed
    // `meta.import_in_progress` WITHOUT mutating `move.json` or removing staged memory.
    {
        let (_dir, ws, attest, _naming) = setup_workspace(
            "config_version = 10\n[principal]\nlocal_id = \"ada\"\n[spaces.main]\n[keyring]\nkind = \"files\"\n",
        );
        let space = SpaceId::parse("main").unwrap();
        let space_dir = ws.layout().space_state_dir(&space);
        let opts = StoreOptions {
            lock_timeout_ms: ws.config().store.lock_timeout_ms,
        };
        let _sid =
            prepare_embedded_target_in_state(&ws, &space, "mv-n3a", MoveState::Copying, &attest);
        let conn = rusqlite::Connection::open(space_dir.join("store/store.sqlite3")).unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('import_in_progress', '{\"memory_existed\":false}')",
            [],
        )
        .unwrap();
        drop(conn);
        let before = fs::read(space_dir.join("move.json")).unwrap();
        let verifier = crate::store::embedded::build_move_record_verifier(
            ws.config().clone(),
            ws.root().to_path_buf(),
        );
        let err = umbel_store_embedded::is_space_empty_for_restore_with(
            &space_dir,
            space.as_str(),
            opts,
            Some(ws.connection_limit()),
            Some(&verifier),
        )
        .expect_err("must refuse copying move target");
        assert!(
            matches!(err, StoreError::Conflict { current: Some(ref s) } if s == "move.json"),
            "expected Conflict(move.json), got {err:?}"
        );
        assert_eq!(before, fs::read(space_dir.join("move.json")).unwrap());

        // #4: `recover_import_only_for_backup` also refuses transitioning targets under exclusive
        // lock without rolling forward `aborted` or touching `move.json`.
        let b_err = umbel_store_embedded::recover_import_only_for_backup(
            &space_dir,
            space.as_str(),
            opts,
            Some(ws.connection_limit()),
            Some(&verifier),
        )
        .expect_err("recover_import_only_for_backup must refuse copying target");
        assert!(matches!(b_err, StoreError::Busy));
        assert_eq!(before, fs::read(space_dir.join("move.json")).unwrap());
    }

    // #3b: Read-only peer authority check refuses embedded restore when a PostgreSQL source is
    // frozen targeting embedded (crash before target preparation leaves empty local dir).
    {
        let pg = umbel_testkit_pg::PgCluster::start().expect("start pg");
        let host = pg.host();
        let port = pg.port();
        let db = pg.database();
        let rt_user = pg.runtime().user();
        let rt_pw =
            serde_json::to_string(&pg.runtime().password_file().display().to_string()).unwrap();
        let admin_user = pg.admin().user();
        let admin_pw =
            serde_json::to_string(&pg.admin().password_file().display().to_string()).unwrap();
        let ca_file = serde_json::to_string(&pg.tls().ca_file().display().to_string()).unwrap();
        let toml = format!(
            r#"config_version = 10
[principal]
local_id = "ada"
[spaces.main]
[keyring]
kind = "files"
[backends.pg1]
kind = "postgres"
host = "{host}"
port = {port}
database = "{db}"
user = "{rt_user}"
password_file = {rt_pw}
admin_user = "{admin_user}"
admin_password_file = {admin_pw}
ca_file = {ca_file}
"#
        );
        let (_dir, ws, _attest, naming) = setup_workspace(&toml);
        let space = SpaceId::parse("main").unwrap();
        let admin = umbel_store_postgres::PgAdminConnection::connect(
            umbel_store_postgres::PgConnectConfig::admin(
                umbel_store_postgres::PgEndpoint::Tcp {
                    host: host.to_owned(),
                    port,
                },
                db,
                umbel_store_postgres::PgRoleCredentials::with_password(
                    pg.admin().user(),
                    pg.admin().password(),
                ),
            )
            .with_ca_file(pg.tls().ca_file()),
        )
        .expect("admin conn");
        umbel_store_postgres::migrate_meta(&admin, rt_user).expect("migrate meta");
        let schema = umbel_store_postgres::SchemaName::for_space(&naming, space.as_str());
        umbel_store_postgres::migrate_space(&admin, &schema, rt_user, "src-pg-n3b")
            .expect("migrate pg1 space");
        let pg_hub = PgBackendHub::new(Arc::clone(&ws));
        let rt_pool = pg_hub.pool_for("pg1").expect("pg1 pool");
        umbel_store_postgres::register_space(
            &rt_pool,
            Zeroizing::new(*naming),
            space.as_str(),
            &schema,
        )
        .expect("register pg1 space");
        let (pg_ctx, _) = pg_hub
            .context_for_backend(&space, "pg1")
            .expect("pg1 context");
        pg_ctx.key_admin().initialize_epoch().expect("init epoch 1");
        umbel_store_postgres::PgSpaceAdmin::new(pg_ctx)
            .freeze(FreezeMark {
                move_id: "mv-n3b".to_owned(),
                target_backend: EMBEDDED_BACKEND.to_owned(),
                frozen_at: "2026-12-01T00:00:00.000Z".to_owned(),
            })
            .expect("freeze pg1");

        let stores = Stores::new(Arc::clone(&ws));
        let err = stores
            .check_peer_backends_not_moving_for_restore("main")
            .expect_err("must refuse restore into empty embedded target while PG source is frozen");
        assert!(
            matches!(err, MoveError::Unsynced { .. }),
            "expected Unsynced, got {err:?}"
        );
    }

    // #7: A LONE symlinked `frozen.json` (with no sibling `move.json`) in an undeclared space
    // directory MUST be discovered and refused with `STORE_CORRUPT`.
    #[cfg(unix)]
    {
        let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
        let (dir, ws, _attest, _naming) = setup_workspace(
            "config_version = 10\n[principal]\nlocal_id = \"ada\"\n[spaces.main]\n",
        );
        let secret_file = dir.path().join("state/keys/lone-secret.txt");
        fs::create_dir_all(secret_file.parent().unwrap()).unwrap();
        fs::write(&secret_file, b"LONE_SYMLINK_SECRET").unwrap();

        let undeclared_dir = ws.layout().space_states_dir().join("lone-symlink");
        fs::create_dir_all(&undeclared_dir).unwrap();
        std::os::unix::fs::symlink(&secret_file, undeclared_dir.join("frozen.json"))
            .expect("create lone symlink frozen.json");

        let host = HostBuilder::open(dir.path()).unwrap().seal().unwrap();
        let res = rt.block_on(host.registry().execute(
            "workspace-backup",
            json!({ "path": "backups/n7" }),
            Some(cli_operator_context()),
        ));
        assert!(
            !res.success,
            "workspace-backup must refuse a lone symlinked frozen.json in an undeclared space"
        );
        assert_eq!(res.error.expect("err").code, codes::STORE_CORRUPT);
    }

    // #3b (peer-without-keyring) and #7 (symlinked undeclared space directory):
    {
        // Keyring-only config with NO peer backend passes peer check.
        let (_dir, ws_kr_only, _, _) = setup_workspace(
            "config_version = 10\n[principal]\nlocal_id = \"ada\"\n[spaces.main]\n[keyring]\nkind = \"files\"\n",
        );
        let stores_kr = Stores::new(Arc::clone(&ws_kr_only));
        stores_kr
            .check_peer_backends_not_moving_for_restore("main")
            .expect("keyring-only config with no peer backend must pass");

        // Declared PostgreSQL peer WITHOUT `[keyring]` MUST refuse (cannot verify peer authority).
        let dir_peer = tempfile::tempdir().expect("tempdir");
        fs::write(dir_peer.path().join("dummy.pw"), "pw\n").unwrap();
        fs::write(dir_peer.path().join("ca.pem"), "pem\n").unwrap();
        let pw_str =
            serde_json::to_string(&dir_peer.path().join("dummy.pw").display().to_string()).unwrap();
        let ca_str =
            serde_json::to_string(&dir_peer.path().join("ca.pem").display().to_string()).unwrap();
        fs::write(
            dir_peer.path().join("umbel.toml"),
            format!(
                r#"config_version = 10
[principal]
local_id = "ada"
[spaces.main]
[backends.pg1]
kind = "postgres"
host = "127.0.0.1"
port = 1
database = "umbel"
user = "umbel_rt"
password_file = {pw_str}
ca_file = {ca_str}
"#
            ),
        )
        .unwrap();
        let ws_peer_no_kr = Arc::new(Workspace::open(dir_peer.path()).expect("open ws"));
        let stores_peer = Stores::new(ws_peer_no_kr);
        assert!(
            stores_peer
                .check_peer_backends_not_moving_for_restore("main")
                .is_err(),
            "declared PostgreSQL peer without keyring must refuse restore"
        );
    }

    #[cfg(unix)]
    {
        let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
        let outside = tempfile::tempdir().expect("outside dir");
        fs::create_dir_all(outside.path().join("store")).unwrap();
        fs::write(
            outside.path().join("move.json"),
            b"{\"version\":1,\"state\":\"retired\",\"moveId\":\"ext\",\"targetBackend\":\"pg1\",\"retiredAt\":\"2026-12-01T00:00:00.000Z\",\"aborted\":false}",
        )
        .unwrap();
        let (dir, ws, _attest, _naming) = setup_workspace(
            "config_version = 10\n[principal]\nlocal_id = \"ada\"\n[spaces.main]\n",
        );
        fs::create_dir_all(ws.layout().space_states_dir()).unwrap();
        std::os::unix::fs::symlink(
            outside.path(),
            ws.layout().space_states_dir().join("linked-space"),
        )
        .expect("symlink space dir");
        let host = HostBuilder::open(dir.path()).unwrap().seal().unwrap();
        let res = rt.block_on(host.registry().execute(
            "workspace-backup",
            json!({ "path": "backups/n7-dir" }),
            Some(cli_operator_context()),
        ));
        assert!(
            res.success,
            "backup ignores symlinked space dir: {:?}",
            res.error
        );
        let undeclared = res
            .data
            .as_ref()
            .and_then(|d| d.get("undeclared"))
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        assert!(
            !undeclared
                .iter()
                .any(|v| v.as_str() == Some("linked-space")),
            "symlinked space dir must not be reported in undeclared: {undeclared:?}"
        );
        assert!(
            !outside.path().join("move.lock").exists(),
            "backup must never create move.lock inside a symlinked outside directory"
        );
        assert!(
            !dir.path()
                .join("backups/n7-dir/state/spaces/linked-space/move.json")
                .exists(),
            "backup must never copy markers from a symlinked outside directory"
        );
    }
}

/// A `single` workspace with `@state` on one PostgreSQL cluster and the keyring on another.
struct StateMoveEnv {
    _dir: tempfile::TempDir,
    ws: Arc<Workspace>,
    toml: String,
    ctx: umbel_store_postgres::PgStateContext,
    content: umbel_testkit_pg::PgCluster,
    keyring: umbel_testkit_pg::PgCluster,
}

impl StateMoveEnv {
    fn start() -> Self {
        let [content, keyring] =
            umbel_testkit_pg::PgCluster::start_many().expect("start PostgreSQL clusters");
        let quoted = |path: &std::path::Path| {
            serde_json::to_string(&path.display().to_string()).expect("quote path")
        };
        let connection = |pg: &umbel_testkit_pg::PgCluster| {
            format!(
                "kind = \"postgres\"\nhost = \"{}\"\nport = {}\ndatabase = \"{}\"\nuser = \"{}\"\n\
                 password_file = {}\nadmin_user = \"{}\"\nadmin_password_file = {}\nca_file = {}\n",
                pg.host(),
                pg.port(),
                pg.database(),
                pg.runtime().user(),
                quoted(pg.runtime().password_file()),
                pg.admin().user(),
                quoted(pg.admin().password_file()),
                quoted(pg.tls().ca_file()),
            )
        };
        let toml = format!(
            "config_version = 10\n[principal]\nlocal_id = \"ada\"\n[spaces.main]\n\
             [deployment]\ninstances = \"single\"\nstate = \"pg\"\n\
             [backends.pg]\n{}[keyring]\n{}\
             [keyring.key_service]\nkind = \"test\"\ndeletion_delay_days = 7\n",
            connection(&content),
            connection(&keyring),
        );
        let dir = tempfile::tempdir().expect("tempdir");
        fs::write(dir.path().join("umbel.toml"), &toml).expect("write umbel.toml");
        let host = HostBuilder::open(dir.path())
            .expect("open host")
            .seal()
            .expect("seal host");
        let init = tokio::runtime::Runtime::new()
            .expect("tokio runtime")
            .block_on(host.registry().execute(
                "store-init",
                json!({}),
                Some(cli_operator_context()),
            ));
        assert!(init.success, "store-init failed: {:?}", init.error);
        drop(host);

        let ws = Arc::new(Workspace::open(dir.path()).expect("open workspace"));
        let backend = crate::backends::postgres::find_backend(ws.config(), "pg").expect("backend");
        let pool =
            crate::backends::postgres::connect_backend_runtime(ws.config(), ws.root(), backend)
                .expect("content pool");
        let opened = crate::backends::postgres::open_keyring(ws.config(), ws.root(), false)
            .expect("open keyring");
        let naming = opened
            .keyring
            .load_long_lived_key(NAMING_KEY)
            .expect("naming key");
        let schema = umbel_store_postgres::SchemaName::for_space(
            &naming,
            umbel_store_postgres::STATE_SPACE_NAME,
        );
        let ctx = umbel_store_postgres::PgStateContext::new(
            pool,
            opened.keyring,
            backend.id.clone(),
            schema,
            backend.rotate_hours,
        );
        Self {
            _dir: dir,
            ws,
            toml,
            ctx,
            content,
            keyring,
        }
    }
}

/// #6273: a move that seals its keyring reservation between the abort's preflight and its locks
/// makes the abort answer the preflight's `Conflict`, not a request for a keyring administrator.
#[test]
fn state_move_abort_refuses_a_reservation_sealed_after_its_preflight() {
    use super::state_abort::{
        MovePhase, StateMoveMarker, abort_state_move_with_preflight_hook, write_move_marker,
    };

    const MOVE_ID: &str = "sealed-after-preflight";
    let env = StateMoveEnv::start();
    let keys = env.ctx.key_admin();
    let (_, token) = keys.reserve_for_state_move(MOVE_ID).expect("reserve");
    let pinned = keys.pin_authority_connection().expect("pin");
    pinned
        .state_stores(
            MOVE_ID,
            &token,
            umbel_store::conformance::suite_projection(),
        )
        .keys
        .import_key_for_move("approval", &[0x31; 32], MOVE_ID, &token)
        .expect("import host key");
    drop(pinned);

    let (target_system_id, target_database) =
        env.ctx.pool().probe_database_identity().expect("target id");
    let state_dir = env.ws.layout().state_dir();
    fs::create_dir_all(&state_dir).expect("mkdir state");
    write_move_marker(
        &state_dir,
        &StateMoveMarker {
            move_id: MOVE_ID.to_owned(),
            target: "pg".to_owned(),
            schema: env.ctx.schema().as_str().to_owned(),
            target_system_id,
            target_database,
            keyring_system_id: env
                .keyring
                .system_identifier(env.keyring.admin())
                .expect("keyring id"),
            keyring_database: env.keyring.database().to_owned(),
            phase: MovePhase::Copy,
            receipt_digest: None,
            verified_non_key_files: Vec::new(),
            verified_key_files: Vec::new(),
            verified_file_digests: std::collections::BTreeMap::new(),
            verified_cleanup_inodes: std::collections::BTreeMap::new(),
            counts: None,
            digests: None,
        },
    )
    .expect("write marker");

    // The operator has no keyring administrator configured.
    let (before, keyring_section) = env.toml.split_once("[keyring]\n").expect("keyring section");
    let without_admin: String = keyring_section
        .lines()
        .filter(|line| !line.starts_with("admin_"))
        .map(|line| format!("{line}\n"))
        .collect();
    fs::write(
        env.ws.root().join("umbel.toml"),
        format!("{before}[keyring]\n{without_admin}"),
    )
    .expect("write umbel.toml");
    let ws = Workspace::open(env.ws.root()).expect("reopen workspace");

    let err = abort_state_move_with_preflight_hook(&ws, None, || {
        env.keyring
            .run_sql_socket(
                env.keyring.admin(),
                env.keyring.database(),
                "SET LOCAL umbel.mode = 'admin'; \
                 UPDATE umbel_keyring.move_reservations \
                    SET move_id = 'sealed:' || substr(move_id, 6) WHERE move_id LIKE 'open:%';",
            )
            .expect("seal the reservation");
    })
    .expect_err("a sealed reservation cannot be aborted");
    assert!(
        matches!(err, StoreError::Conflict { current: Some(ref why) }
            if why.contains("already sealed for cutover") && why.contains("complete cutover")),
        "{err:?}"
    );
    assert!(state_dir.join("state-move.json").is_file());
}

/// #6273: rows that were deleted leave `usage_events.seq` advanced, so a build without `auth`
/// refuses a sequence above zero as it refuses rows. The check compiles into every test build.
#[test]
fn a_build_without_auth_refuses_an_advanced_usage_sequence() {
    use super::verify::verify_pg_sqlite_tables_empty_without_auth;

    const MOVE_ID: &str = "usage-high-water";
    let env = StateMoveEnv::start();
    let keys = env.ctx.key_admin();
    let (_, token) = keys.reserve_for_state_move(MOVE_ID).expect("reserve");
    let pinned = keys.pin_authority_connection().expect("pin");
    let stores = pinned.state_stores(
        MOVE_ID,
        &token,
        umbel_store::conformance::suite_projection(),
    );
    verify_pg_sqlite_tables_empty_without_auth(&stores).expect("a fresh @state is empty");

    stores
        .usage
        .sync_seq_after_import(Some(5))
        .expect("advance");
    let err = verify_pg_sqlite_tables_empty_without_auth(&stores)
        .expect_err("an advanced sequence is not empty");
    assert!(
        matches!(err, StoreError::Conflict { current: Some(ref why) }
            if why.contains("usage sequence high-water mark=5")),
        "{err:?}"
    );
    drop(env.content);
}

#[test]
fn missing_embedded_store_is_never_created_before_switch() {
    let verify = |role: &str| {
        let (_dir, ws, attest, _) =
            setup_workspace("config_version = 10\n[spaces.main]\n[keyring]\nkind = 'files'\n");
        let stores = Stores::new(ws.clone());
        let space = &ws.config().spaces[0].id;
        let db = ws
            .layout()
            .space_state_dir(space)
            .join("store/store.sqlite3");
        let sid = if role == "target" {
            let sid =
                prepare_embedded_target_in_state(&ws, space, "mv-1", MoveState::Verified, &attest);
            fs::remove_file(&db).unwrap();
            sid
        } else {
            "src-pg-1".to_owned()
        };
        let result = super::ops::verify_backend_before_switch(
            &ws,
            stores.pg_hub(),
            space,
            EMBEDDED_BACKEND,
            "mv-1",
            &sid,
            role,
            "digest",
            false,
        );
        (result, db.exists())
    };
    let target = verify("target");
    let source = verify("source");
    assert!(
        matches!(target, (Err(MoveError::Corrupt { .. }), false))
            && matches!(source, (Err(MoveError::Unsynced { .. }), false)),
        "(result, database exists) for target {target:?}, source {source:?}"
    );
}

#[test]
fn abort_finishes_retirement_and_preserves_aborted_disposition() {
    let (_dir, ws, attest, _) =
        setup_workspace("config_version = 10\n[spaces.main]\n[keyring]\nkind = 'files'\n");
    let stores = Arc::new(Stores::new(ws.clone()));
    let space = &ws.config().spaces[0].id;
    let path = ws.layout().space_state_dir(space);
    let sid = prepare_embedded_target_in_state(&ws, space, "mv-1", MoveState::Copying, &attest);
    let (_, signed) = build_signed_record(
        "mv-1",
        "main",
        "pg1",
        "src-pg-1",
        EMBEDDED_BACKEND,
        &sid,
        MoveState::Aborted,
        &attest,
    );
    let mark = path.join("move.json");
    let retiring = json!({
        "version":1, "state":"retiring", "moveId":"mv-1", "targetBackend":"pg1",
        "retiredAt":"2026-12-01T00:01:00.000Z", "aborted":true,
        "storeId":sid, "moveRecord":signed,
    });
    fs::write(&mark, retiring.to_string()).unwrap();
    for _ in 0..2 {
        let err = super::run_store_move_abort(&ws, &stores, space.clone(), 0).unwrap_err();
        let after: serde_json::Value = serde_json::from_slice(&fs::read(&mark).unwrap()).unwrap();
        assert_eq!(err.code, "SPACE_BACKEND_UNSYNCED", "{err:?}, {after}");
        assert_eq!(after["state"], "retired");
        assert_eq!(after["aborted"], true);
        assert!(!path.join("store/store.sqlite3").exists());
    }
}
