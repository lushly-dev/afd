//! Pass 2 regression tests for space moves (#3319):
//! - Guarded thaw protecting a newer move's freeze + Phase C `!still_frozen` orphan target abort
//! - Delayed Phase B copier unable to populate or corrupt a replacement target
//! - Indeterminate preparation failure preserving source freeze (never thawing on `Err(_)`)
//! - Stripped `[backends]` refusing prepared embedded target on reads, writes, memory, and doctor
//! - Aborted embedded target consistently returning `SPACE_BACKEND_UNSYNCED` across repeated opens
//! - Long-lived memory-only embedded `Host` cache invalidation + long-lived PG `Host` `PgIndex`
//!   eviction across round trips + warm-host SQL/SQLite move-record tamper detection
//! - Unused PG backend without `[keyring]` leaving clean embedded spaces working
//! - `deployment.instances = "shared"` rejecting `--to embedded`, enforcing DB `clock_timestamp()`,
//!   and propagating `deployment.state` clock unavailability without falling back to host time
//! - Embedded atomic CAS refusal on missing `move.json` / wrong state, checked embedded retire
//!   refusal on missing `meta.store_id`, and multi-batch (>64 rows) streaming PG export/import.

use serde_json::{Value, json};
use umbel_testkit_pg::PgCluster;

use super::*;
use crate::backends_pg::{assert_no_secrets_leaked, collect_secrets, write_workspace};

/// Guarded thaw protects a newer move's freeze when a delayed older mover fails in Phase B, AND
/// Phase C aborts/retires an orphaned target if the source is no longer frozen for that move id.
#[test]
fn guarded_thaw_protects_newer_move_and_phase_c_aborts_orphan() {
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

    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0);
        let _ = seed_rich_space(&host, "main").await;
    });

    // --- Part 1: Delayed move A (embedded -> pg1) MUST NOT thaw move B (embedded -> pg2) ---
    let pause_a = tempfile::tempdir().expect("pause dir a");
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (mut child_a, go_a) = spawn_umbel_paused(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        "move-during-copy",
        pause_a.path(),
        Some(T0),
    );

    // Expire move A's freeze (6 min > max_freeze_minutes = 5) so open auto-aborts A & retires pg1.
    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 6 * 60_000);
        let w = call(
            &host,
            agent("writer"),
            "sp-write",
            json!({
                "space": "main",
                "op": "doc-put",
                "args": { "id": "notes/between-a-and-b", "text": "after A auto-aborted", "access": ["space"] }
            }),
        )
        .await;
        assert!(w.success, "expired move A should have auto-aborted: {w:?}");
    });

    // Start move B (embedded -> pg2) and pause it in Phase B so source is frozen for move B.
    let pause_b = tempfile::tempdir().expect("pause dir b");
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (child_b, go_b) = spawn_umbel_paused(
        ws.path(),
        &["store", "move", "main", "--to", "pg2"],
        "move-during-copy",
        pause_b.path(),
        Some(T0 + 7 * 60_000),
    );
    let frozen_b_before: Value = serde_json::from_slice(
        &std::fs::read(ws.path().join("state/spaces/main/frozen.json")).expect("read frozen.json"),
    )
    .expect("parse frozen.json");
    assert_eq!(frozen_b_before["targetBackend"], json!("pg2"));
    let move_b_id = frozen_b_before["moveId"].as_str().unwrap().to_owned();

    // Release delayed move A: A fails against retired pg1 with a structured CLI error, runs its
    // Phase B abort path, and MUST leave move B's freeze intact!
    assert!(
        child_a.try_wait().expect("poll delayed move A").is_none(),
        "delayed move A exited before release"
    );
    std::fs::write(&go_a, b"go\n").expect("release move A");
    let out_a = child_a.wait_with_output().expect("wait move A");
    assert_no_secrets_leaked(&out_a, &secrets);
    let json_a: Value = serde_json::from_slice(&out_a.stdout).expect("parse move A json");
    assert!(
        !out_a.status.success()
            && json_a["success"] == json!(false)
            && json_a["error"]["code"] == json!("SPACE_MOVED"),
        "delayed move A must return structured SPACE_MOVED after pg1 was retired: {json_a}"
    );

    let frozen_b_after_path = ws.path().join("state/spaces/main/frozen.json");
    assert!(
        frozen_b_after_path.is_file(),
        "delayed move A thawed move B's freeze!"
    );
    let frozen_b_after: Value =
        serde_json::from_slice(&std::fs::read(&frozen_b_after_path).expect("read frozen.json"))
            .expect("parse frozen.json");
    assert_eq!(
        frozen_b_after["moveId"],
        json!(move_b_id),
        "move B's freeze mark must remain untouched"
    );

    // Confirm writes to `main` are STILL refused with SPACE_MOVING while move B is active.
    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 7 * 60_000 + 1_000);
        let w = call(
            &host,
            agent("writer"),
            "sp-write",
            json!({
                "space": "main",
                "op": "doc-put",
                "args": { "id": "notes/must-be-blocked", "text": "blocked by B", "access": ["space"] }
            }),
        )
        .await;
        assert!(!w.success, "write must stay blocked during move B");
        assert_eq!(w.error.as_ref().unwrap().code, "SPACE_MOVING");
    });

    // Release move B: B completes cleanly to `verified`.
    std::fs::write(&go_b, b"go\n").expect("release move B");
    let out_b = child_b.wait_with_output().expect("wait move B");
    assert_no_secrets_leaked(&out_b, &secrets);
    let json_b: Value = serde_json::from_slice(&out_b.stdout).expect("parse move B json");
    assert!(
        out_b.status.success() && json_b["data"]["state"] == json!("verified"),
        "move B should succeed cleanly: {json_b}"
    );

    // Abort move B so we can test Phase C `!still_frozen` orphan cleanup cleanly.
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (ab_out, ab_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move-abort", "main"],
        Some(T0 + 8 * 60_000),
    );
    assert!(ab_out.status.success() && ab_json["data"]["state"] == json!("aborted"));

    // --- Part 2: Phase C `!still_frozen` aborts & retires target instead of leaving orphan ---
    let files_keyring = std::sync::Arc::new(Keyring::new(std::sync::Arc::new(
        FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open files keyring"),
    )));
    let schema_main = space_schema_name(&files_keyring, "main");

    let pause_c = tempfile::tempdir().expect("pause dir c");
    let (child_c, go_c) = spawn_umbel_paused(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        "move-before-verify",
        pause_c.path(),
        Some(T0 + 9 * 60_000),
    );
    let frozen_c: Value = serde_json::from_slice(
        &std::fs::read(ws.path().join("state/spaces/main/frozen.json")).expect("read frozen.json"),
    )
    .expect("parse frozen.json");
    let move_c_id = frozen_c["moveId"].as_str().unwrap().to_owned();

    // Externally thaw source before Phase C acquires MoveLock so Phase C sees `!still_frozen`.
    // Thaw takes no verifier when clearing a matching freeze mark on a non-target source.
    let thawed = umbel_store_embedded::thaw_embedded_space_dir_checked(
        &ws.path().join("state/spaces/main"),
        "main",
        &move_c_id,
        None,
        umbel_store_embedded::StoreOptions::default(),
        None,
        None,
    )
    .expect("external guarded thaw");
    assert!(thawed, "expected external thaw to clear move C freeze");

    std::fs::write(&go_c, b"go\n").expect("release move C");
    let out_c = child_c.wait_with_output().expect("wait move C");
    assert_no_secrets_leaked(&out_c, &secrets);
    let json_c: Value = serde_json::from_slice(&out_c.stdout).expect("parse move C json");
    assert!(!out_c.status.success(), "move C must fail on lost freeze");
    assert_eq!(json_c["error"]["code"], json!("SPACE_BACKEND_UNSYNCED"));
    assert_eq!(
        json_c["error"]["retryable"],
        json!(false),
        "SPACE_BACKEND_UNSYNCED must be non-retryable per §7.4"
    );

    // Target `pg1` MUST be transitioned to `aborted` and retired (`retired_complete = t`), NOT
    // left orphaned in `copying`!
    let pg_state = pg1
        .run_sql_socket(
            pg1.superuser(),
            pg1.database(),
            &format!("SELECT state FROM umbel_meta.moves WHERE move_id = '{move_c_id}';"),
        )
        .expect("query move C state");
    assert_eq!(
        pg_state.trim(),
        "aborted",
        "Phase C lost-freeze path must transition target record to aborted"
    );
    let pg_retired = pg1
        .run_sql_socket(
            pg1.superuser(),
            pg1.database(),
            &format!(
                "SELECT retired_complete FROM {}.head WHERE id = 1;",
                schema_main.as_str()
            ),
        )
        .expect("query pg1 retired_complete");
    assert_eq!(
        pg_retired.trim(),
        "t",
        "Phase C lost-freeze path must retire the orphaned target copy"
    );
}

/// Delayed Phase B copier from an expired move A (`embedded -> pg1`) cannot write into or corrupt
/// a replacement move B (`embedded -> pg1`) that re-prepared the SAME target backend.
#[test]
fn delayed_copier_cannot_populate_replacement_target() {
    let pg1 = PgCluster::start().expect("start pg1");
    let secrets = collect_secrets(&pg1, None, None);
    let ws = write_workspace("");

    let opts_cli = |main_backend: &'static str| MoveTomlOpts {
        main_backend,
        pg1: &pg1,
        pg1_port_override: None,
        pg2: None,
        pg_keyring: None,
        max_freeze_minutes: 5,
        include_probes: false,
    };
    let opts_probes = |main_backend: &'static str| MoveTomlOpts {
        include_probes: true,
        ..opts_cli(main_backend)
    };
    init_and_certify_backends(ws.path(), &opts_cli("embedded"), &["pg1"], &secrets);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0);
        let _ = seed_rich_space(&host, "main").await;
    });

    // 1. Start move A (`embedded -> pg1`) and pause before Phase B starts copying.
    let pause_a = tempfile::tempdir().expect("pause dir a");
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (mut child_a, go_a) = spawn_umbel_paused(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        "move-during-copy",
        pause_a.path(),
        Some(T0),
    );

    // 2. Expire move A (6 min > 5 min) so open auto-aborts A, retires pg1, and thaws embedded.
    //    Write a brand-new document `notes/only-in-b` that move A never saw!
    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 6 * 60_000);
        let w = call(
            &host,
            agent("writer"),
            "sp-write",
            json!({
                "space": "main",
                "op": "doc-put",
                "args": { "id": "notes/only-in-b", "text": "written exclusively for move B", "access": ["space"] }
            }),
        )
        .await;
        assert!(w.success, "write after A auto-abort failed: {w:?}");
    });

    // 3. Start move B (`embedded -> pg1` — SAME target backend!) and pause in Phase B AFTER
    //    move B has re-prepared `pg1` with a fresh `store_id` and `state = 'copying'`.
    let pause_b = tempfile::tempdir().expect("pause dir b");
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (child_b, go_b) = spawn_umbel_paused(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        "move-during-copy",
        pause_b.path(),
        Some(T0 + 7 * 60_000),
    );

    // 4. Release delayed move A while move B's replacement `copying` target is live on `pg1`!
    //    Move A MUST fail with a structured CLI error against the store_id/move_id writer guard
    //    and leave move B untouched.
    assert!(
        child_a.try_wait().expect("poll delayed move A").is_none(),
        "delayed move A exited before release"
    );
    std::fs::write(&go_a, b"go\n").expect("release delayed move A");
    let out_a = child_a.wait_with_output().expect("wait move A");
    assert_no_secrets_leaked(&out_a, &secrets);
    let json_a: Value = serde_json::from_slice(&out_a.stdout).expect("parse move A json");
    assert!(
        !out_a.status.success()
            && json_a["success"] == json!(false)
            && json_a["error"]["code"] == json!("STORE_BUSY"),
        "delayed move A must return structured STORE_BUSY when pg1 was re-prepared for move B: {json_a}"
    );

    // 5. Release move B -> MUST succeed to `verified`, switch cleanly, and contain `notes/only-in-b`!
    std::fs::write(&go_b, b"go\n").expect("release move B");
    let out_b = child_b.wait_with_output().expect("wait move B");
    assert_no_secrets_leaked(&out_b, &secrets);
    let json_b: Value = serde_json::from_slice(&out_b.stdout).expect("parse move B json");
    assert!(
        out_b.status.success() && json_b["data"]["state"] == json!("verified"),
        "move B must succeed undisturbed after delayed move A was rejected: {json_b}"
    );

    write_toml(ws.path(), &render_move_toml(&opts_probes("pg1")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 8 * 60_000);
        let r = call(
            &host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/only-in-b" } }),
        )
        .await;
        assert!(
            r.success
                && r.data.as_ref().and_then(|d| d.get("result")) == Some(&json!("notes/only-in-b")),
            "replacement move B target must hold notes/only-in-b: {r:?}"
        );
    });
}

/// When `prepare_target_backend` fails AND inspecting the durable target state itself fails
/// (indeterminate outcome), `store-move` MUST keep the source frozen and return retryable
/// `STORE_UNAVAILABLE` rather than thawing the source.
#[test]
fn indeterminate_prepare_failure_keeps_source_frozen() {
    let pg1 = PgCluster::start().expect("start pg1");
    let secrets = collect_secrets(&pg1, None, None);
    let ws = write_workspace("");

    let opts_cli = MoveTomlOpts {
        main_backend: "embedded",
        pg1: &pg1,
        pg1_port_override: None,
        pg2: None,
        pg_keyring: None,
        max_freeze_minutes: 60,
        include_probes: false,
    };
    let opts_probes = MoveTomlOpts {
        include_probes: true,
        ..opts_cli
    };
    init_and_certify_backends(ws.path(), &opts_cli, &["pg1"], &secrets);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    write_toml(ws.path(), &render_move_toml(&opts_probes));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0);
        let _ = seed_rich_space(&host, "main").await;
    });

    // Pause right after source freeze + digest, right before `prepare_target_backend`.
    let pause_dir = tempfile::tempdir().expect("pause dir");
    write_toml(ws.path(), &render_move_toml(&opts_cli));
    let (child, go_file) = spawn_umbel_paused(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        "move-before-prepare",
        pause_dir.path(),
        Some(T0 + 1_000),
    );

    // Revoke access to `umbel_meta.moves` from both runtime and admin roles so BOTH
    // `prepare_target_backend` AND the subsequent durable `load_verified_move_record` fail!
    pg1.run_sql_socket(
        pg1.superuser(),
        pg1.database(),
        &format!(
            "REVOKE ALL ON TABLE umbel_meta.moves FROM {}, {};",
            pg1.runtime().user(),
            pg1.admin().user()
        ),
    )
    .expect("revoke moves table");

    std::fs::write(&go_file, b"go\n").expect("release prepare");
    let out = child.wait_with_output().expect("wait move child");
    assert_no_secrets_leaked(&out, &secrets);
    let parsed: Value = serde_json::from_slice(&out.stdout).expect("parse json");
    assert!(!out.status.success(), "move must fail when prepare fails");
    assert_eq!(
        parsed["error"]["code"],
        json!("STORE_UNAVAILABLE"),
        "indeterminate prepare failure must return STORE_UNAVAILABLE: {parsed}"
    );
    assert_eq!(parsed["error"]["retryable"], json!(true));

    // Source MUST STILL BE FROZEN (`frozen.json` present) — never thawed on indeterminate check!
    assert!(
        ws.path().join("state/spaces/main/frozen.json").is_file(),
        "indeterminate prepare failure must NOT thaw the source"
    );

    // Restore privileges and verify `store-move-abort` cleans up cleanly.
    pg1.run_sql_socket(
        pg1.superuser(),
        pg1.database(),
        &format!(
            "GRANT SELECT, INSERT, UPDATE ON TABLE umbel_meta.moves TO {}, {};",
            pg1.runtime().user(),
            pg1.admin().user()
        ),
    )
    .expect("restore moves table grants");
    let (ab_out, ab_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move-abort", "main"],
        Some(T0 + 2_000),
    );
    assert!(
        ab_out.status.success() && ab_json["data"]["state"] == json!("aborted"),
        "abort after restoring grants failed: {ab_json}"
    );
    assert!(!ws.path().join("state/spaces/main/frozen.json").exists());
}

/// 1. Stripping `[backends]` and `[keyring]` after a `pg1 -> embedded` crash at
///    `move-after-copying-record` (where `move.json` is `copying` and `frozen.json` is absent) MUST
///    refuse document reads, document writes, memory reads, memory writes (`STORE_UNAVAILABLE`),
///    and fail `spaces.moves` doctor check — never serving or writing an unverified embedded target.
/// 2. After aborting `pg1 -> embedded`, repeated opens against the aborted embedded target MUST
///    consistently return `SPACE_BACKEND_UNSYNCED` (never switching to `SPACE_MOVED`).
#[test]
fn stripped_config_refuses_prepared_embedded_target_and_aborted_embedded_unsynced() {
    let pg1 = PgCluster::start().expect("start pg1");
    let secrets = collect_secrets(&pg1, None, None);
    let ws = write_workspace("");

    let opts_cli = |main_backend: &'static str| MoveTomlOpts {
        main_backend,
        pg1: &pg1,
        pg1_port_override: None,
        pg2: None,
        pg_keyring: None,
        max_freeze_minutes: 60,
        include_probes: false,
    };
    let opts_probes = |main_backend: &'static str| MoveTomlOpts {
        include_probes: true,
        ..opts_cli(main_backend)
    };
    init_and_certify_backends(ws.path(), &opts_cli("embedded"), &["pg1"], &secrets);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    // Seed on embedded, move to pg1, and switch so `pg1` is live and embedded is retired.
    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
    let ids = rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0);
        seed_rich_space(&host, "main").await
    });
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (mv_out, mv_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0),
    );
    assert!(mv_out.status.success() && mv_json["data"]["state"] == json!("verified"));
    write_toml(ws.path(), &render_move_toml(&opts_probes("pg1")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 1_000);
        let _ = snapshot_space_answers(&host, "main", &ids).await;
    });

    // Crash `pg1 -> embedded` at `move-after-copying-record`: embedded target has
    // `store.sqlite3` with move-bound `store_id` + D240 `move.json` (`copying`) and NO `frozen.json`!
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
    let _ = spawn_umbel_crash(
        ws.path(),
        &["store", "move", "main", "--to", "embedded"],
        "move-after-copying-record",
        Some(T0 + 2_000),
        &secrets,
    );
    assert!(!ws.path().join("state/spaces/main/frozen.json").exists());
    let mf: Value = serde_json::from_slice(
        &std::fs::read(ws.path().join("state/spaces/main/move.json")).expect("read move.json"),
    )
    .expect("parse move.json");
    assert_eq!(mf["state"], json!("copying"));

    // Strip `[backends]` and `[keyring]` completely!
    let stripped_toml = r#"config_version = 10
default_space = "main"

[principal]
local_id = "ada"

[spaces.main]
[spaces.main.collections.notes]
root = "spaces/main/notes"

[plugins]
enabled = ["sp", "mem"]

[plugins.sp]
source = "compiled:sp"
[plugins.sp.grants.content_write]
allow = ["main/*"]
[plugins.sp.grants.documents_write]
allow = ["main/*"]
[plugins.sp.grants.records_write]
allow = ["main"]
[plugins.sp.grants.index_write]
allow = ["main"]
[plugins.sp.grants.graph_write]
allow = ["main"]

[plugins.mem]
source = "compiled:mem"
[plugins.mem.grants.memory_write]
allow = ["main"]
"#;
    write_toml(ws.path(), stripped_toml);
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 3_000);

        let doc_read = call(
            &host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
        )
        .await;
        assert!(
            !doc_read.success,
            "doc read on stripped-config copying target must fail"
        );
        assert_eq!(doc_read.error.as_ref().unwrap().code, "STORE_UNAVAILABLE");
        assert_eq!(doc_read.error.as_ref().unwrap().retryable, Some(true));

        let doc_write = call(
            &host,
            agent("writer"),
            "sp-write",
            json!({
                "space": "main",
                "op": "doc-put",
                "args": { "id": "notes/sneaky", "text": "must fail", "access": ["space"] }
            }),
        )
        .await;
        assert!(
            !doc_write.success,
            "doc write on stripped-config copying target must fail"
        );
        assert_eq!(doc_write.error.as_ref().unwrap().code, "STORE_UNAVAILABLE");
        assert_eq!(doc_write.error.as_ref().unwrap().retryable, Some(true));

        let mem_read = call(
            &host,
            human("ada"),
            "mem-read",
            json!({ "space": "main", "args": { "op": "show", "id": ids.mem_shared } }),
        )
        .await;
        assert!(
            !mem_read.success,
            "mem read on stripped-config copying target must fail"
        );
        assert_eq!(mem_read.error.as_ref().unwrap().code, "STORE_UNAVAILABLE");

        let mem_write = call(
            &host,
            human("ada"),
            "mem-remember",
            json!({
                "space": "main",
                "args": { "n": 50, "subject": "sneaky", "text": "must fail" }
            }),
        )
        .await;
        assert!(
            !mem_write.success,
            "mem write on stripped-config copying target must fail"
        );
        assert_eq!(mem_write.error.as_ref().unwrap().code, "STORE_UNAVAILABLE");
    });

    // Doctor check must also flag the unverified embedded target when `[backends]` is stripped!
    let stripped_cli = r#"config_version = 10
default_space = "main"

[principal]
local_id = "ada"

[spaces.main]
"#;
    write_toml(ws.path(), stripped_cli);
    assert_eq!(
        doctor_moves_check(ws.path(), Some(T0 + 3_500))["status"],
        json!("fail"),
        "spaces.moves must fail on prepared embedded target with stripped [backends]"
    );

    // Now restore `[backends]`, abort `pg1 -> embedded`, and verify repeated opens against the
    // aborted embedded target ALWAYS return `SPACE_BACKEND_UNSYNCED` (never `SPACE_MOVED`).
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
    let (ab_out, ab_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move-abort", "main"],
        Some(T0 + 4_000),
    );
    assert!(
        ab_out.status.success() && ab_json["data"]["state"] == json!("aborted"),
        "abort pg1->embedded failed: {ab_json}"
    );

    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
    rt.block_on(async {
        for attempt in 0..2 {
            let host = seal_probes_at(ws.path(), T0 + 5_000 + attempt * 100);
            let r = call(
                &host,
                human("ada"),
                "sp-read",
                json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
            )
            .await;
            assert!(
                !r.success,
                "aborted embedded target open #{attempt} must fail"
            );
            assert_eq!(
                r.error.as_ref().unwrap().code,
                "SPACE_BACKEND_UNSYNCED",
                "aborted embedded target open #{attempt} must stay SPACE_BACKEND_UNSYNCED: {r:?}"
            );
        }
    });
}
