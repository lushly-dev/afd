//! Pass 3 regression tests for space moves (#3319):
//! - Cross-host shared abort tombstone serializing against concurrent preparation (two workspaces)
//! - Embedded graph (`set_embedded_graph_applied_for_move`) & index (`begin_write_for_move`)
//!   rejecting an aborted target even before `move.json` transitions to `retiring`/`retired`
//! - Warm PG host detecting `space_lookup`-only tamper on second open (`STORE_CORRUPT`)
//! - Third empty backend refused (`SPACE_BACKEND_UNSYNCED` + doctor `fail`) when authoritative
//!   completed move state exists on another backend
//! - Embedded abort crash at `retire-mark` (`move.json` in `retiring` with `aborted: true`)
//!   recovering to `retired` with `SPACE_BACKEND_UNSYNCED` across repeated opens
//! - `spaces.moves` doctor auto-aborting expired freeze when `umbel.toml` already points at target
//! - `store-move-abort` recovering an orphaned `copying` target whose source is already thawed.

use serde_json::{Value, json};
use umbel_store::{GraphStore, SearchIndex, StoreError};
use umbel_store_postgres::KeyringBackend;
use umbel_testkit_pg::PgCluster;

use super::*;
use crate::backends_pg::{assert_no_secrets_leaked, collect_secrets, write_workspace};

fn copy_dir_recursive(src: &Path, dst: &Path) {
    std::fs::create_dir_all(dst).expect("create dst dir");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dst, std::fs::Permissions::from_mode(0o700))
            .expect("chmod 0700 dst dir");
    }
    for entry in std::fs::read_dir(src).expect("read src dir") {
        let entry = entry.expect("dir entry");
        let name = entry.file_name();
        if name == "keyring.lock" {
            continue;
        }
        let ft = entry.file_type().expect("ft");
        let dst_path = dst.join(name);
        if ft.is_dir() {
            copy_dir_recursive(&entry.path(), &dst_path);
        } else if ft.is_file() {
            std::fs::copy(entry.path(), &dst_path).expect("copy keyring file");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&dst_path, std::fs::Permissions::from_mode(0o600))
                    .expect("chmod 0600 dst file");
            }
        }
    }
}

/// Copy `<src>/state/keys/keyring` into `<dst>/state/keys/keyring` so two independent workspace
/// roots (with separate local `MoveLock` files) share identical `NAMING_KEY`, `ATTEST_KEY`, and
/// epoch keys against the same PostgreSQL clusters.
pub(super) fn copy_files_keyring(src_ws: &Path, dst_ws: &Path) {
    let src_dir = src_ws.join("state/keys/keyring");
    let dst_dir = dst_ws.join("state/keys/keyring");
    copy_dir_recursive(&src_dir, &dst_dir);
}

/// Two independent workspace roots (separate `MoveLock`s) sharing `pg1` and `pg2`:
/// Host 1 freezes `pg1` for `pg1 -> pg2` and pauses at `move-before-prepare` (before inserting
/// any row into `pg2`'s `umbel_meta.moves`). Host 2 runs `store-move-abort main`, atomically
/// inserting a signed `aborted` tombstone row into `pg2`'s `umbel_meta.moves` and thawing `pg1`.
/// When Host 1 resumes, `prepare_pg_move_target` hits the primary-key conflict and rolls back
/// without leaving a `copying` or `verified` target on `pg2` while `pg1` remains writable!
#[test]
fn shared_host_abort_tombstone_blocks_concurrent_prepare() {
    let pg1 = PgCluster::start().expect("start pg1");
    let pg2 = PgCluster::start().expect("start pg2");
    let mut secrets = collect_secrets(&pg1, None, None);
    secrets.push(pg2.runtime().password());
    secrets.push(pg2.admin().password());

    let ws1 = write_workspace("");
    let ws2 = write_workspace("");

    let opts_cli = |main_backend: &'static str| MoveTomlOpts {
        main_backend,
        pg1: &pg1,
        pg1_port_override: None,
        pg2: Some(&pg2),
        pg_keyring: None,
        max_freeze_minutes: 60,
        include_probes: false,
    };
    let opts_probes = |main_backend: &'static str| MoveTomlOpts {
        include_probes: true,
        ..opts_cli(main_backend)
    };
    init_and_certify_backends(ws1.path(), &opts_cli("pg1"), &["pg1", "pg2"], &secrets);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    write_toml(ws1.path(), &render_move_toml(&opts_probes("pg1")));
    rt.block_on(async {
        let host = seal_probes_at(ws1.path(), T0);
        let _ = seed_rich_space(&host, "main").await;
    });

    // Share the keyring material with `ws2` (separate workspace root & separate local `MoveLock`!).
    copy_files_keyring(ws1.path(), ws2.path());
    write_toml(ws2.path(), &render_move_toml(&opts_cli("pg1")));

    // Host 1 (`ws1`) starts `store-move main --to pg2` and pauses right BEFORE target prepare.
    let pause_dir = tempfile::tempdir().expect("pause dir");
    write_toml(ws1.path(), &render_move_toml(&opts_cli("pg1")));
    let (child1, go1) = spawn_umbel_paused(
        ws1.path(),
        &["store", "move", "main", "--to", "pg2"],
        "move-before-prepare",
        pause_dir.path(),
        Some(T0 + 1_000),
    );

    // Host 2 (`ws2`, distinct MoveLock!) aborts `main` before Host 1 prepares `pg2`:
    // MUST insert an `aborted` tombstone on `pg2` and thaw `pg1`!
    let (ab_out, ab_json) = run_umbel_json_at(
        ws2.path(),
        &["store", "move-abort", "main"],
        Some(T0 + 2_000),
    );
    assert_no_secrets_leaked(&ab_out, &secrets);
    assert!(
        ab_out.status.success() && ab_json["data"]["state"] == json!("aborted"),
        "ws2 abort failed: {ab_json}"
    );
    assert_eq!(ab_json["data"]["sourceThawed"], json!(true));
    let aborted_move_id = ab_json["data"]["moveId"].as_str().unwrap().to_owned();

    // Release Host 1 (`ws1`): its `prepare_pg_move_target` MUST hit the `aborted` tombstone PK
    // conflict and FAIL cleanly without creating a `copying` or `verified` target on `pg2`!
    std::fs::write(&go1, b"go\n").expect("release ws1 prepare");
    let out1 = child1.wait_with_output().expect("wait ws1 mover");
    assert_no_secrets_leaked(&out1, &secrets);
    assert!(
        !out1.status.success(),
        "ws1 prepare must fail after ws2 committed aborted tombstone"
    );
    let out1_json: Value = serde_json::from_slice(&out1.stdout).unwrap_or_else(|_| json!({}));
    assert!(
        matches!(
            out1_json["error"]["code"].as_str(),
            Some("STORE_BUSY" | "SPACE_MOVING" | "SPACE_BACKEND_UNSYNCED")
        ),
        "ws1 blocked prepare should report a structured refusal code: {out1_json}"
    );

    // Confirm `pg2` still has ONLY the single `aborted` tombstone row (no active `copying` or
    // `verified` row) and `pg1` cleared freeze columns on BOTH `head` and `umbel_meta.spaces`!
    let pg2_state = pg2
        .run_sql_socket(
            pg2.superuser(),
            pg2.database(),
            &format!("SELECT state FROM umbel_meta.moves WHERE move_id = '{aborted_move_id}';"),
        )
        .expect("query pg2 move state");
    assert_eq!(
        pg2_state.trim(),
        "aborted",
        "pg2 move row must remain aborted after blocked prepare"
    );
    let pg2_count: i64 = pg2
        .run_sql_socket(
            pg2.superuser(),
            pg2.database(),
            "SELECT COUNT(*) FROM umbel_meta.moves;",
        )
        .expect("count pg2 moves")
        .trim()
        .parse()
        .unwrap();
    assert_eq!(
        pg2_count, 1,
        "pg2 umbel_meta.moves must contain exactly the one aborted tombstone row"
    );
    let files_kr = umbel_store_postgres::FilesKeyring::open(ws1.path().join("state/keys/keyring"))
        .expect("open files keyring");
    let naming = files_kr
        .get_or_create_long_lived(umbel_store_postgres::NAMING_KEY)
        .expect("naming key");
    let schema_main = umbel_store_postgres::SchemaName::for_space(&naming, "main");
    let pg1_thawed = pg1
        .run_sql_socket(
            pg1.superuser(),
            pg1.database(),
            &format!(
                "SELECT (SELECT frozen_move_id IS NULL FROM {}.head WHERE id = 1) \
                 AND (SELECT frozen_move_id IS NULL FROM umbel_meta.spaces WHERE schema_name = '{}');",
                schema_main.as_str(),
                schema_main.as_str()
            ),
        )
        .expect("check pg1 head and registry thawed");
    assert_eq!(
        pg1_thawed.trim(),
        "t",
        "guarded thaw must clear freeze marks in both <schema>.head and umbel_meta.spaces"
    );

    write_toml(ws2.path(), &render_move_toml(&opts_probes("pg1")));
    rt.block_on(async {
        let host = seal_probes_at(ws2.path(), T0 + 3_000);
        let w = call(
            &host,
            agent("writer"),
            "sp-write",
            json!({
                "space": "main",
                "op": "doc-put",
                "args": { "id": "notes/post-shared-abort", "text": "pg1 stays writable", "access": ["space"] }
            }),
        )
        .await;
        assert!(w.success, "pg1 must remain writable after concurrent abort: {w:?}");
    });
}

/// Embedded graph (`set_embedded_graph_applied_for_move`) and lexical index (`begin_write_for_move`)
/// MUST refuse to commit when `move.json` has transitioned to `aborted`, EVEN BEFORE `move.json`
/// transitions to `retiring`/`retired`!
#[test]
fn embedded_graph_and_index_writers_reject_aborted_target_before_retire_mark() {
    let dir = tempfile::tempdir().expect("tempdir");
    let opts = umbel_store_embedded::StoreOptions::default();
    let verifier = test_move_record_verifier();
    let move_id = "mv-emb-race-1";
    let sid = umbel_store_embedded::prepare_embedded_move_target(
        dir.path(),
        "main",
        move_id,
        opts,
        &verifier,
        |store_id| {
            Ok(format!(
                r#"{{"id":"{move_id}","space":"main","state":"copying","to":{{"backend":"embedded","storeId":"{store_id}"}}}}"#
            ))
        },
    )
    .expect("prepare embedded target");

    // Open Tantivy writer session AND SqliteStore WHILE target is still `copying`, stage a chunk,
    // and THEN transition `move.json` to `aborted` (BEFORE retiring)!
    let index = umbel_store_embedded::TantivyIndex::open_for_move_admin(
        dir.path(),
        "main",
        opts,
        None,
        Some(verifier.clone()),
    )
    .expect("open embedded index for move admin");
    let sqlite = umbel_store_embedded::SqliteStore::open_for_move_admin(
        dir.path(),
        "main",
        opts,
        None,
        Some(verifier.clone()),
    )
    .expect("open sqlite for move admin");
    let mut writer = index
        .begin_write_for_move(move_id, &sid)
        .expect("begin guarded index write while copying");
    writer
        .replace(
            &"notes/stale".to_owned(),
            vec![umbel_store::conformance::samples::chunk(
                "notes/stale",
                0,
                "Stale",
                "stale copier segment",
                &["space"],
            )],
        )
        .expect("stage chunk");

    // Concurrent abort transitions `move.json` from `copying` -> `aborted` before retire mark.
    umbel_store_embedded::transition_embedded_move_record_cas(
        dir.path(),
        "main",
        opts,
        move_id,
        &sid,
        &["copying"],
        &format!(
            r#"{{"id":"{move_id}","space":"main","state":"aborted","to":{{"backend":"embedded","storeId":"{sid}"}}}}"#
        ),
        None,
        Some(&verifier),
        |raw| {
            let v: Value =
                serde_json::from_str(raw).map_err(|e| StoreError::Corrupt(e.to_string()))?;
            Ok((
                v["id"].as_str().unwrap_or_default().to_owned(),
                v["state"].as_str().unwrap_or_default().to_owned(),
            ))
        },
    )
    .expect("transition copying -> aborted");
    let mf: Value = serde_json::from_slice(
        &std::fs::read(dir.path().join("move.json")).expect("read move.json"),
    )
    .expect("parse move.json");
    assert_eq!(
        mf["state"],
        json!("aborted"),
        "precondition: move.json is aborted before retiring"
    );

    // 1. Index commit MUST fail with `StoreError::Busy` and commit ZERO segments!
    let idx_err = writer
        .commit(1)
        .expect_err("index commit must fail once target left copying");
    assert!(
        matches!(idx_err, StoreError::Busy),
        "expected Busy on aborted embedded index commit, got {idx_err:?}"
    );
    assert!(
        matches!(index.applied(), Err(StoreError::Busy)),
        "ordinary TantivyIndex::applied must fence an aborted unswitched target with Busy"
    );
    assert_eq!(
        index
            .applied_for_move(move_id, &sid, &["aborted"])
            .expect("index applied_for_move"),
        0,
        "aborted index commit must not advance applied rev"
    );

    // 2. Graph applied write MUST fail with `StoreError::Busy` and leave `graph_applied.rev == 0`!
    //    Seed `changes` rev 7 so revision 7 would be valid if the target were still `copying`,
    //    verify `graph_applied.rev == 0` before and after via a read-only SQLite connection.
    let db_path = dir.path().join("store/store.sqlite3");
    assert!(
        db_path.is_file(),
        "store.sqlite3 must exist before abort retire"
    );
    {
        let conn = rusqlite::Connection::open_with_flags(
            &db_path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE,
        )
        .expect("open existing store.sqlite3 rw");
        conn.execute(
            "INSERT INTO changes (rev, kind, target, at) VALUES (7, 'document', 'notes/seed', '2026-12-01T00:00:00.000Z')",
            [],
        )
        .expect("seed change rev 7");
        let rev_before: i64 = conn
            .query_row("SELECT rev FROM graph_applied WHERE id = 1", [], |r| {
                r.get(0)
            })
            .expect("read graph_applied.rev before");
        assert_eq!(rev_before, 0, "precondition: graph_applied.rev starts at 0");
    }
    let graph_err = umbel_store_embedded::set_embedded_graph_applied_for_move(
        dir.path(),
        "main",
        opts,
        move_id,
        &sid,
        7,
        None,
        Some(&verifier),
    )
    .expect_err("graph applied write must fail once target left copying");
    assert!(
        matches!(graph_err, StoreError::Busy),
        "expected Busy on aborted embedded graph write, got {graph_err:?}"
    );
    assert!(
        matches!(
            sqlite.applied(),
            Err(StoreError::Busy | StoreError::Retired { .. })
        ),
        "retained GraphStore::applied must fence an aborted unswitched target"
    );
    {
        let conn = rusqlite::Connection::open_with_flags(
            &db_path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .expect("open existing store.sqlite3 ro");
        let rev_after: i64 = conn
            .query_row("SELECT rev FROM graph_applied WHERE id = 1", [], |r| {
                r.get(0)
            })
            .expect("read graph_applied.rev after");
        assert_eq!(
            rev_after, 0,
            "aborted graph write must not advance graph_applied.rev from 0 to 7"
        );
    }
    assert!(
        matches!(
            umbel_store_embedded::SqliteStore::open_for_move_admin(
                dir.path(),
                "main",
                opts,
                None,
                Some(verifier.clone()),
            ),
            Err(StoreError::Retired { .. } | StoreError::Busy)
        ),
        "fresh admin open on aborted target must roll forward / fail closed"
    );
    assert!(
        matches!(
            umbel_store_embedded::read_embedded_graph_applied(
                dir.path(),
                "main",
                opts,
                Some((move_id, &sid, &["aborted"])),
                None,
                Some(&verifier),
            ),
            Err(StoreError::Retired { .. } | StoreError::Busy)
        ),
        "read_embedded_graph_applied must fence an aborted/retired target under D240"
    );
}

/// 1. Warm PostgreSQL `Host` detects a `space_lookup`-only SQL mutation on its bound move row on
///    its second open (`STORE_CORRUPT`).
/// 2. After `embedded -> pg1` completes, configuring a third empty backend `pg2` refuses open with
///    `SPACE_BACKEND_UNSYNCED` AND fails `spaces.moves` in `workspace-doctor`.
#[test]
fn warm_pg_host_detects_space_lookup_tamper_and_third_empty_backend_refused() {
    let pg1 = PgCluster::start().expect("start pg1");
    let pg2 = PgCluster::start().expect("start pg2");
    let mut secrets = collect_secrets(&pg1, None, None);
    secrets.push(pg2.runtime().password());
    secrets.push(pg2.admin().password());
    let ws = write_workspace("");

    let opts_cli = |main_backend: &'static str| MoveTomlOpts {
        main_backend,
        pg1: &pg1,
        pg1_port_override: None,
        pg2: Some(&pg2),
        pg_keyring: None,
        max_freeze_minutes: 60,
        include_probes: false,
    };
    let opts_probes = |main_backend: &'static str| MoveTomlOpts {
        include_probes: true,
        ..opts_cli(main_backend)
    };
    init_and_certify_backends(ws.path(), &opts_cli("embedded"), &["pg1", "pg2"], &secrets);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0);
        let _ = seed_rich_space(&host, "main").await;
    });

    // Move `embedded -> pg1` and switch to `pg1`.
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (mv_out, mv_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0),
    );
    assert!(mv_out.status.success() && mv_json["data"]["state"] == json!("verified"));
    let move_id = mv_json["data"]["moveId"].as_str().unwrap().to_owned();

    // Keep `warm_pg_host` open and warm its clean cache on `pg1`.
    write_toml(ws.path(), &render_move_toml(&opts_probes("pg1")));
    let warm_pg_host = rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 1_000);
        let r = call(
            &host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
        )
        .await;
        assert!(r.success, "initial warm pg1 read failed: {r:?}");
        host
    });

    // 1. Mutate ONLY `space_lookup` on `umbel_meta.moves` while `warm_pg_host` stays alive!
    let orig_sl_hex = pg1
        .run_sql_socket(
            pg1.superuser(),
            pg1.database(),
            &format!(
                "SELECT encode(space_lookup, 'hex') FROM umbel_meta.moves WHERE move_id = '{move_id}';"
            ),
        )
        .expect("read orig space_lookup")
        .trim()
        .to_owned();
    pg1.run_sql_socket(
        pg1.superuser(),
        pg1.database(),
        &format!(
            "UPDATE umbel_meta.moves SET space_lookup = decode('{}', 'hex') WHERE move_id = '{move_id}';",
            "ee".repeat(32)
        ),
    )
    .expect("tamper space_lookup only");
    rt.block_on(async {
        let r = call(
            &warm_pg_host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
        )
        .await;
        assert!(
            !r.success,
            "warm PG host must reject space_lookup-only tamper on second open"
        );
        assert_eq!(r.error.as_ref().unwrap().code, "STORE_CORRUPT");
    });
    // Restore `space_lookup`.
    pg1.run_sql_socket(
        pg1.superuser(),
        pg1.database(),
        &format!(
            "UPDATE umbel_meta.moves SET space_lookup = decode('{orig_sl_hex}', 'hex') WHERE move_id = '{move_id}';"
        ),
    )
    .expect("restore space_lookup");

    // 2. Point `umbel.toml` to a THIRD, empty backend `pg2` while `pg1` holds the completed move!
    //    Normal open MUST refuse with `SPACE_BACKEND_UNSYNCED` and `spaces.moves` MUST report `fail`!
    write_toml(ws.path(), &render_move_toml(&opts_probes("pg2")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 2_000);
        let r = call(
            &host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
        )
        .await;
        assert!(
            !r.success,
            "third empty backend pg2 must refuse service when pg1 holds authoritative completed move"
        );
        assert_eq!(
            r.error.as_ref().unwrap().code,
            "SPACE_BACKEND_UNSYNCED",
            "expected SPACE_BACKEND_UNSYNCED on conflicting third backend: {r:?}"
        );
    });
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg2")));
    assert_eq!(
        doctor_moves_check(ws.path(), Some(T0 + 2_500))["status"],
        json!("fail"),
        "spaces.moves doctor must fail when configured on empty third backend pg2"
    );
}

/// 1. Embedded abort crashing at `retire-mark` (`move.json` in `retiring` with `aborted: true`,
///    before deleting `store/`) finishes retirement on open and answers `SPACE_BACKEND_UNSYNCED`
///    on repeated opens (never `SPACE_MOVED`).
/// 2. `spaces.moves` doctor auto-aborts an expired pre-switch freeze even when `umbel.toml`
///    already points at the target backend.
/// 3. `store-move-abort` recovers an orphaned `copying` target whose source freeze is already gone.
#[test]
fn embedded_abort_crash_after_db_mark_doctor_target_expiry_and_orphan_recovery() {
    let pg1 = PgCluster::start().expect("start pg1");
    let pg2 = PgCluster::start().expect("start pg2");
    let mut secrets = collect_secrets(&pg1, None, None);
    secrets.push(pg2.runtime().password());
    secrets.push(pg2.admin().password());
    let ws = write_workspace("");

    let opts_cli = |main_backend: &'static str| MoveTomlOpts {
        main_backend,
        pg1: &pg1,
        pg1_port_override: None,
        pg2: Some(&pg2),
        pg_keyring: None,
        max_freeze_minutes: 5,
        include_probes: false,
    };
    let opts_probes = |main_backend: &'static str| MoveTomlOpts {
        include_probes: true,
        ..opts_cli(main_backend)
    };
    init_and_certify_backends(ws.path(), &opts_cli("embedded"), &["pg1", "pg2"], &secrets);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    // Seed on embedded, move to `pg1`, and switch to `pg1`.
    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0);
        let _ = seed_rich_space(&host, "main").await;
    });
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (mv1_out, mv1_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0),
    );
    assert!(mv1_out.status.success() && mv1_json["data"]["state"] == json!("verified"));
    write_toml(ws.path(), &render_move_toml(&opts_probes("pg1")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 1_000);
        let r = call(
            &host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
        )
        .await;
        assert!(r.success);
    });

    // --- Part 1: Crash embedded abort at `retire-mark` (move.json retiring, store still on disk) ---
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
    let _ = spawn_umbel_crash(
        ws.path(),
        &["store", "move", "main", "--to", "embedded"],
        "move-after-copying-record",
        Some(T0 + 2_000),
        &secrets,
    );
    let _ = spawn_umbel_crash(
        ws.path(),
        &["store", "move-abort", "main"],
        "retire-mark",
        Some(T0 + 3_000),
        &secrets,
    );
    let mf_crash: Value = serde_json::from_slice(
        &std::fs::read(ws.path().join("state/spaces/main/move.json")).expect("read move.json"),
    )
    .expect("parse move.json");
    assert_eq!(
        mf_crash["state"],
        json!("retiring"),
        "precondition: crashed at retire-mark with move.json in retiring state"
    );
    assert_eq!(
        mf_crash["aborted"],
        json!(true),
        "precondition: retiring move.json preserves aborted: true"
    );

    let crashed_move_id = mf_crash["moveId"]
        .as_str()
        .expect("retiring move.json moveId")
        .to_owned();

    // Open embedded target TWICE: first open runs `retire_dir_resume`, finishing retirement of
    // `store/` and persisting `move.json` as `retired` (`aborted: true`, preserved `moveRecord`);
    // BOTH opens must answer `SPACE_BACKEND_UNSYNCED` (NEVER `SPACE_MOVED`)!
    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
    rt.block_on(async {
        for attempt in 0..2 {
            let host = seal_probes_at(ws.path(), T0 + 4_000 + attempt * 100);
            let r = call(
                &host,
                human("ada"),
                "sp-read",
                json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
            )
            .await;
            assert!(
                !r.success,
                "open #{attempt} on crashed aborted embedded target must fail"
            );
            assert_eq!(
                r.error.as_ref().unwrap().code,
                "SPACE_BACKEND_UNSYNCED",
                "open #{attempt} lost aborted disposition after retire-mark crash: {r:?}"
            );
            if attempt == 0 {
                // Immediately after the first recovery open, verify durable `move.json` reached
                // `retired` with original moveId, `aborted: true`, preserved `moveRecord`, and
                // removed store files (before any source-side `store-move-abort` runs).
                let space_dir = ws.path().join("state/spaces/main");
                let mf_after: Value = serde_json::from_slice(
                    &std::fs::read(space_dir.join("move.json")).expect("read move.json after open"),
                )
                .expect("parse move.json after open");
                assert_eq!(
                    mf_after["state"],
                    json!("retired"),
                    "first recovery open must complete retirement to retired: {mf_after}"
                );
                assert_eq!(mf_after["moveId"], json!(crashed_move_id));
                assert_eq!(mf_after["aborted"], json!(true));
                assert!(
                    mf_after["moveRecord"]
                        .as_str()
                        .is_some_and(|s| !s.is_empty()),
                    "retired aborted move.json must preserve signed moveRecord: {mf_after}"
                );
                assert!(!space_dir.join("store/store.sqlite3").exists());
                assert!(!space_dir.join("store/memory.sqlite3").exists());
                assert!(!space_dir.join("store/memory.keys").exists());
            }
        }
    });

    // Finish thawing `pg1` via `store-move-abort` cleanly.
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
    let (ab_fin_out, ab_fin_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move-abort", "main"],
        Some(T0 + 5_000),
    );
    assert!(ab_fin_out.status.success() && ab_fin_json["data"]["state"] == json!("aborted"));

    // --- Part 2: `spaces.moves` doctor auto-aborts expired freeze when config points at TARGET ---
    let t_doc = T0 + 20_000;
    let (mv2_out, mv2_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg2"],
        Some(t_doc),
    );
    assert!(mv2_out.status.success() && mv2_json["data"]["state"] == json!("verified"));
    let mv2_id = mv2_json["data"]["moveId"]
        .as_str()
        .expect("mv2 moveId")
        .to_owned();

    // Switch `umbel.toml` to TARGET `pg2` (without opening!), advance clock past 5 minutes, and
    // invoke `workspace-doctor` -> `spaces.moves` MUST fail AND auto-abort the expired move!
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg2")));
    let doc_res = doctor_moves_check(ws.path(), Some(t_doc + 6 * 60_000));
    assert_eq!(
        doc_res["status"],
        json!("fail"),
        "spaces.moves must fail and auto-abort expired freeze even when configured on target: {doc_res}"
    );

    // Verify directly in PG BEFORE opening `pg1` that `workspace-doctor` itself aborted `mv2_id`
    // on `pg2` and cleared the freeze on `pg1` (so the subsequent source open cannot supply it).
    let files_kr = umbel_store_postgres::FilesKeyring::open(ws.path().join("state/keys/keyring"))
        .expect("open files keyring");
    let naming = files_kr
        .get_or_create_long_lived(umbel_store_postgres::NAMING_KEY)
        .expect("naming key");
    let schema_main = umbel_store_postgres::SchemaName::for_space(&naming, "main");
    let pg2_mv2_state = pg2
        .run_sql_socket(
            pg2.superuser(),
            pg2.database(),
            &format!("SELECT state FROM umbel_meta.moves WHERE move_id = '{mv2_id}';"),
        )
        .expect("query pg2 mv2 state after doctor");
    assert_eq!(
        pg2_mv2_state.trim(),
        "aborted",
        "workspace-doctor must transition expired target move to aborted directly"
    );
    let pg1_thawed = pg1
        .run_sql_socket(
            pg1.superuser(),
            pg1.database(),
            &format!(
                "SELECT frozen_move_id IS NULL FROM {}.head WHERE id = 1;",
                schema_main.as_str()
            ),
        )
        .expect("query pg1 freeze after doctor");
    assert_eq!(
        pg1_thawed.trim(),
        "t",
        "workspace-doctor must thaw pg1 directly before any subsequent open"
    );

    // Confirm `pg1` source was thawed and is immediately writable!
    write_toml(ws.path(), &render_move_toml(&opts_probes("pg1")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), t_doc + 6 * 60_000 + 1_000);
        let w = call(
            &host,
            agent("writer"),
            "sp-write",
            json!({
                "space": "main",
                "op": "doc-put",
                "args": { "id": "notes/after-target-doctor-abort", "text": "thawed from target doctor", "access": ["space"] }
            }),
        )
        .await;
        assert!(
            w.success,
            "pg1 must be thawed after doctor auto-aborted expired freeze from target config: {w:?}"
        );
    });

    // --- Part 3: Orphaned `copying` target (source already thawed) recovered by `store-move-abort` ---
    let t_orph = t_doc + 10 * 60_000;
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
    let _ = spawn_umbel_crash(
        ws.path(),
        &["store", "move", "main", "--to", "pg2"],
        "move-after-copying-record",
        Some(t_orph),
        &secrets,
    );
    // Externally clear `pg1`'s freeze mark (simulating a Phase C cleanup failure where source was
    // already thawed while `pg2` still holds an authenticated `copying` record).
    let files_keyring = std::sync::Arc::new(Keyring::new(std::sync::Arc::new(
        FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open files keyring"),
    )));
    let schema_main = space_schema_name(&files_keyring, "main");
    pg1.run_sql_socket(
        pg1.superuser(),
        pg1.database(),
        &format!(
            "UPDATE {}.head SET frozen_move_id = NULL, frozen_target = NULL, frozen_at = NULL WHERE id = 1;",
            schema_main.as_str()
        ),
    )
    .expect("clear pg1 freeze to simulate orphan copying target");

    // `store-move-abort main` MUST find and retire the orphaned `pg2` `copying` target cleanly!
    let (orph_out, orph_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move-abort", "main"],
        Some(t_orph + 1_000),
    );
    assert_no_secrets_leaked(&orph_out, &secrets);
    assert!(
        orph_out.status.success() && orph_json["data"]["state"] == json!("aborted"),
        "store-move-abort must recover orphaned copying target when source is unfrozen: {orph_json}"
    );
    assert_eq!(orph_json["data"]["targetRetired"], json!(true));
    assert_eq!(orph_json["data"]["sourceThawed"], json!(false));

    // Confirm a fresh `store-move main --to pg2` now succeeds cleanly!
    let (retry_out, retry_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg2"],
        Some(t_orph + 2_000),
    );
    assert_no_secrets_leaked(&retry_out, &secrets);
    assert!(
        retry_out.status.success() && retry_json["data"]["state"] == json!("verified"),
        "fresh move after orphan cleanup must succeed: {retry_json}"
    );
}
