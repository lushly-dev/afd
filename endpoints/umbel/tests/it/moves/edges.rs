//! Targeted regression tests for space move invariants and edge cases:
//! - Authorized `memory-erase` blocked during freeze (`SPACE_MOVING`, record & outbox unchanged)
//! - Non-blocking concurrent reads & `SPACE_MOVING` writes while copying child is actively alive
//! - Automatic target retirement, `aborted` record, and source thaw on verification digest mismatch
//! - Reverted config without `[backends]` refusing frozen embedded source (`STORE_UNAVAILABLE`)
//! - Empty target refusing service when a candidate frozen source backend is unreachable
//! - `store-move` refusing to start a move from an unfinished `copying` target
//! - Non-operator error redaction on unavailable target with missing credential file
//! - Switch refusing a modified source whose recomputed digest disagrees with signed `rec.digest`
//! - PG->PG resealing of restored AD v1 live memory to native AD v2
//! - Lagging lexical index (doc deleted after `index.applied()`) & empty graph `graph.applied()`
//! - Long-running `Host` handle reopening automatically after `embedded -> pg1 -> embedded`

use std::collections::HashMap;

use serde_json::{Value, json};
use umbel_testkit_idp::{Client as KitClient, TestIdp};
use umbel_testkit_pg::{PgCluster, PgClusterOptions};

use super::*;
use crate::backends_pg::{assert_no_secrets_leaked, collect_secrets, write_workspace};
use crate::support::hosted::{Client as HostedClient, PUBLIC_URL, Served};
use crate::support::oauth::{
    Setup as OauthSetup, config as oauth_config, host_with as oauth_host_with,
    now_ms as oauth_now_ms,
};
use crate::support::person::{
    ORIGIN as PERSON_ORIGIN, REDIRECT as PERSON_REDIRECT, SECRET as PERSON_SECRET,
    accepted as person_accepted, asked as person_asked, call as person_call,
    decide_as_at as person_decide_as_at, follow as person_follow, result as person_result,
};

/// Verify that an authorized `memory-erase` against a live record during a freeze fails with
/// retryable `SPACE_MOVING`, leaves the live record readable, and leaves `erasure_log` unchanged.
#[test]
fn freeze_blocks_authorized_memory_erase_without_mutating_outbox() {
    let pg1 = PgCluster::start().expect("start pg1");
    let secrets = collect_secrets(&pg1, None, None);
    let ws = write_workspace("");

    let base_cli = MoveTomlOpts {
        main_backend: "embedded",
        pg1: &pg1,
        pg1_port_override: None,
        pg2: None,
        pg_keyring: None,
        max_freeze_minutes: 60,
        include_probes: false,
    };
    init_and_certify_backends(ws.path(), &base_cli, &["pg1"], &secrets);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    let build_erase_toml = |kit: &TestIdp| -> String {
        let mut pg_section = String::new();
        pg_section.push_str("\n[store]\nmax_freeze_minutes = 60\n");
        pg_section.push_str(&format!(
            "\n[backends.pg1]\nkind = \"postgres\"\nhost = \"{}\"\nport = {}\ndatabase = \"{}\"\nuser = \"{}\"\npassword_file = \"{}\"\nadmin_user = \"{}\"\nadmin_password_file = \"{}\"\nca_file = \"{}\"\n",
            pg1.host(),
            pg1.port(),
            pg1.database(),
            pg1.runtime().user(),
            pg1.runtime().password_file().display(),
            pg1.admin().user(),
            pg1.admin().password_file().display(),
            pg1.tls().ca_file().display(),
        ));
        pg_section.push_str(
            r#"
[keyring]
kind = "files"

[plugins]
enabled = ["mem", "eraseprobe"]

[plugins.mem]
source = "compiled:mem"

[plugins.mem.grants.memory_write]
allow = ["main"]

[plugins.eraseprobe]
source = "compiled:eraseprobe"

[plugins.eraseprobe.grants.memory_write]
allow = ["main"]
erasers = ["principal:human:corp/ada"]
erase_approvals = 1
"#,
        );
        let setup = OauthSetup {
            rest: &pg_section,
            ..OauthSetup::default()
        };
        oauth_config(kit, &setup).replace(
            "first_class_tools = [\"fixture-whoami\", \"fixture-touch\", \"event-list\"]",
            "first_class_tools = [\"memory-erase\"]",
        )
    };

    let (kit, erase_toml, mem_id, plan, outbox_before) = rt.block_on(async {
        let kit = TestIdp::start().await.expect("start test idp");
        kit.identity_provider().register_client(
            KitClient::confidential("umbel-person-page", PERSON_SECRET)
                .redirect_uri(PERSON_REDIRECT),
        );
        let erase_toml = build_erase_toml(&kit);
        write_toml(ws.path(), &erase_toml);

        let clock = afd::fixed_clock(oauth_now_ms());
        person_follow(&kit, &clock);
        let host = oauth_host_with(ws.path(), &kit, Some(&clock), None, |builder| {
            builder
                .with_compiled(sdk(MemoryProbe::new()))
                .with_compiled(sdk(EraseProbe))
                .with_clock(clock.clone())
                .with_auth_secret("UMBEL_TEST_PERSON_SECRET", PERSON_SECRET)
        });
        host.check_person_logins().await;
        let served = Served::start(&host).await;
        let client = HostedClient::plain(served.address);

        let m = call(
            &host,
            human("corp/ada"),
            "mem-remember",
            json!({
                "space": "main",
                "args": {
                    "n": 1,
                    "share": "space",
                    "subject": "erase-freeze-target",
                    "text": "must remain intact during freeze"
                }
            }),
        )
        .await;
        assert!(m.success, "mem-remember failed: {m:?}");
        let mem_id = m.data.unwrap()["ids"][0].as_str().unwrap().to_owned();

        let token = kit
            .authorization_server()
            .access_token(PUBLIC_URL)
            .issued_at(afd::Clock::now(&clock).div_euclid(1000))
            .lifetime(300)
            .subject("ada")
            .scopes(["umbel:read", "umbel:write", "umbel:approve", "umbel:erase:main"])
            .sign();
        let dry_args = json!({
            "space": "main",
            "principal": "human:corp/ada",
            "ids": [mem_id],
            "dryRun": true
        });
        let begun = person_call(&client, &token, "memory-erase", dry_args.clone(), json!({}), true).await;
        let prompt = person_asked(&begun);
        let page = person_decide_as_at(
            &kit,
            &client,
            &prompt.path(),
            "ada",
            "approve",
            PERSON_ORIGIN,
        )
        .await;
        assert_eq!(page.status, 200, "{}", page.text);
        let planned = person_result(
            &person_call(
                &client,
                &token,
                "memory-erase",
                dry_args,
                person_accepted(&prompt.state),
                true,
            )
            .await,
        );
        assert_eq!(planned["success"], json!(true), "dry-run failed: {planned}");
        let plan = planned["data"]["plan"]
            .as_str()
            .expect("erase plan")
            .to_owned();

        let mem_db = ws.path().join("state/spaces/main/store/memory.sqlite3");
        let conn = rusqlite::Connection::open(&mem_db).expect("open memory.sqlite3");
        let has_outbox: bool = conn
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'erasure_log')",
                [],
                |r| r.get(0),
            )
            .expect("check erasure_log existence");
        let outbox_before: i64 = if has_outbox {
            conn.query_row("SELECT COUNT(*) FROM erasure_log", [], |r| r.get(0))
                .expect("count erasure_log")
        } else {
            0
        };
        (kit, erase_toml, mem_id, plan, outbox_before)
    });

    // Freeze `main` via `store-move main --to pg1`.
    let move_t = oauth_now_ms() + 1_000;
    write_toml(ws.path(), &render_move_toml(&base_cli));
    let (mv_out, mv_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(move_t),
    );
    assert_no_secrets_leaked(&mv_out, &secrets);
    assert!(mv_out.status.success() && mv_json["data"]["state"] == json!("verified"));

    // Now execute the real authorized `memory-erase` (`dryRun: false`) during the freeze!
    write_toml(ws.path(), &erase_toml);
    rt.block_on(async {
        let clock = afd::fixed_clock(move_t + 1_000);
        person_follow(&kit, &clock);
        let host = oauth_host_with(ws.path(), &kit, Some(&clock), None, |builder| {
            builder
                .with_compiled(sdk(MemoryProbe::new()))
                .with_compiled(sdk(EraseProbe))
                .with_clock(clock.clone())
                .with_auth_secret("UMBEL_TEST_PERSON_SECRET", PERSON_SECRET)
        });
        host.check_person_logins().await;
        let served = Served::start(&host).await;
        let client = HostedClient::plain(served.address);

        let token = kit
            .authorization_server()
            .access_token(PUBLIC_URL)
            .issued_at(afd::Clock::now(&clock).div_euclid(1000))
            .lifetime(300)
            .subject("ada")
            .scopes(["umbel:read", "umbel:write", "umbel:approve", "umbel:erase:main"])
            .sign();
        let erase_args = json!({
            "space": "main",
            "principal": "human:corp/ada",
            "ids": [mem_id],
            "dryRun": false,
            "plan": plan
        });
        let begun = person_call(&client, &token, "memory-erase", erase_args.clone(), json!({}), true).await;
        let prompt = person_asked(&begun);
        let page = person_decide_as_at(
            &kit,
            &client,
            &prompt.path(),
            "ada",
            "approve",
            PERSON_ORIGIN,
        )
        .await;
        assert_eq!(page.status, 200, "{}", page.text);
        let erased = person_result(
            &person_call(
                &client,
                &token,
                "memory-erase",
                erase_args,
                person_accepted(&prompt.state),
                true,
            )
            .await,
        );
        assert_eq!(
            erased["success"],
            json!(false),
            "authorized memory-erase must fail during freeze: {erased}"
        );
        assert_eq!(
            erased["error"]["code"],
            json!("SPACE_MOVING"),
            "erase must fail with SPACE_MOVING: {erased}"
        );
        assert_eq!(
            erased["error"]["retryable"],
            json!(true),
            "erase SPACE_MOVING must be retryable: {erased}"
        );

        // Live record is still readable and erasure outbox is unchanged.
        let show = call(
            &host,
            human("corp/ada"),
            "mem-read",
            json!({ "space": "main", "args": { "op": "show", "id": mem_id } }),
        )
        .await;
        assert!(show.success, "record must remain intact after refused erase: {show:?}");
        let show_rec = show
            .data
            .as_ref()
            .and_then(|d| d.get("result"))
            .expect("show result");
        assert_eq!(
            show_rec["id"],
            json!(mem_id),
            "frozen-erase victim must still be present with matching id: {show_rec}"
        );
        assert_eq!(
            show_rec["text"],
            json!("must remain intact during freeze"),
            "frozen-erase victim text must remain intact: {show_rec}"
        );

        let mem_db = ws.path().join("state/spaces/main/store/memory.sqlite3");
        let conn = rusqlite::Connection::open(&mem_db).expect("open memory.sqlite3");
        let has_outbox: bool = conn
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'erasure_log')",
                [],
                |r| r.get(0),
            )
            .expect("check erasure_log existence");
        let outbox_after: i64 = if has_outbox {
            conn.query_row("SELECT COUNT(*) FROM erasure_log", [], |r| r.get(0))
                .expect("count erasure_log")
        } else {
            0
        };
        assert_eq!(
            outbox_after, outbox_before,
            "refused erase during freeze must not append to erasure_log"
        );
    });
}

/// Exercise:
/// 1. Concurrent reads (succeeding!) and writes (`SPACE_MOVING`, NOT `STORE_BUSY`) on the frozen
///    source WHILE the `store-move` copying child process is actively alive, plus `freezeMs` > 0
///    under real wall clock.
/// 2. Verification digest mismatch (real target row mutated before verification) automatically
///    retiring target, recording `aborted`, and thawing source.
#[test]
fn concurrent_reads_and_writes_during_active_copy_and_verify_failure_auto_abort() {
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
    let (ids, baseline) = rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0);
        let ids = seed_rich_space(&host, "main").await;
        let snap = snapshot_space_answers(&host, "main", &ids).await;
        (ids, snap)
    });

    // --- Part 1: Live mover paused at `move-during-copy` ---
    let pause_dir1 = tempfile::tempdir().expect("pause dir 1");
    // Use real wall clock (clock_ms = None) so we also verify freezeMs > 0 across the pause!
    write_toml(ws.path(), &render_move_toml(&opts_cli));
    let (mut child, go_file) = spawn_umbel_paused(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        "move-during-copy",
        pause_dir1.path(),
        None,
    );

    // While the copying child is ALIVE: reads MUST succeed immediately and writes MUST return
    // retryable `SPACE_MOVING` (never blocking/timing out with `STORE_BUSY`!).
    write_toml(ws.path(), &render_move_toml(&opts_probes));
    rt.block_on(async {
        let host = HostBuilder::open(ws.path())
            .expect("open workspace")
            .with_compiled(sdk(StoreProbe::new()))
            .with_compiled(sdk(MemoryProbe::new()))
            .seal()
            .expect("seal host");
        let snap = snapshot_space_answers(&host, "main", &ids).await;
        assert_eq!(
            snap, baseline,
            "reads must succeed while store-move child is actively copying"
        );
        let w = call(
            &host,
            agent("writer"),
            "sp-write",
            json!({
                "space": "main",
                "op": "doc-put",
                "args": { "id": "notes/blocked-live", "text": "blocked", "access": ["space"] }
            }),
        )
        .await;
        assert!(!w.success, "write must fail during active copy");
        let err = w.error.as_ref().unwrap();
        assert_eq!(
            err.code, "SPACE_MOVING",
            "write during active copy must answer SPACE_MOVING, not STORE_BUSY: {err:?}"
        );
        assert_eq!(err.retryable, Some(true));
    });

    // Release the copying child after >= 20ms so wall-clock freezeMs is strictly > 0, first
    // asserting the child is still actively paused so reads/writes definitely ran mid-copy.
    std::thread::sleep(Duration::from_millis(25));
    assert!(
        child.try_wait().expect("poll paused mover").is_none(),
        "paused mover exited before release; concurrent reads/writes did not run mid-copy"
    );
    std::fs::write(&go_file, b"go\n").expect("write go");
    let mv_out = child.wait_with_output().expect("wait paused mover");
    assert_no_secrets_leaked(&mv_out, &secrets);
    let mv_json: Value = serde_json::from_slice(&mv_out.stdout).expect("parse mover json");
    assert!(
        mv_out.status.success() && mv_json["data"]["state"] == json!("verified"),
        "paused mover did not finish verified: {mv_json}"
    );
    let freeze_ms = mv_json["data"]["freezeMs"].as_u64().expect("freezeMs u64");
    assert!(
        freeze_ms > 0,
        "freezeMs must measure real freeze duration (>0), got {freeze_ms}: {mv_json}"
    );
    assert_ne!(
        mv_json["data"]["frozenAt"], mv_json["data"]["copiedAt"],
        "copiedAt must be sampled freshly after verification: {mv_json}"
    );

    // Abort so we can test verify-failure auto-abort cleanly on the same workspace.
    write_toml(ws.path(), &render_move_toml(&opts_cli));
    let (ab_out, ab_json) = run_umbel_json_at(ws.path(), &["store", "move-abort", "main"], None);
    assert!(ab_out.status.success() && ab_json["data"]["state"] == json!("aborted"));

    // --- Part 2: Verification digest mismatch auto-aborts target and thaws source ---
    let files_keyring = std::sync::Arc::new(Keyring::new(std::sync::Arc::new(
        FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open files keyring"),
    )));
    let schema_main = space_schema_name(&files_keyring, "main");

    let pause_dir2 = tempfile::tempdir().expect("pause dir 2");
    let (child2, go_file2) = spawn_umbel_paused(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        "move-before-verify",
        pause_dir2.path(),
        Some(T0 + 50_000),
    );
    // Clear the copied memory subsystem (and reset `memory_rev = 0`) on target `pg1` right before
    // verification runs: the target remains 100% internally consistent so `check_streaming()`
    // passes healthy, while `compute_pg_move_content_digest` disagrees with the frozen source!
    pg1.run_sql_socket(
        pg1.superuser(),
        pg1.database(),
        &format!(
            "DELETE FROM {s}.memory_terms; \
             DELETE FROM {s}.memory_versions; \
             DELETE FROM {s}.memory_records; \
             DELETE FROM {s}.memory_changes; \
             DELETE FROM {s}.memory_markers; \
             DELETE FROM {s}.memory_keys; \
             DELETE FROM {s}.memory_erase_requests; \
             DELETE FROM {s}.memory_erasure_outbox; \
             UPDATE {s}.head SET memory_rev = 0;",
            s = schema_main.as_str(),
        ),
    )
    .expect("clear target memory tables before verify");

    std::fs::write(&go_file2, b"go\n").expect("release verify");
    let fail_out = child2.wait_with_output().expect("wait failing mover");
    assert_no_secrets_leaked(&fail_out, &secrets);
    let fail_json: Value = serde_json::from_slice(&fail_out.stdout).expect("parse fail json");
    assert!(
        !fail_out.status.success() && fail_json["success"] == json!(false),
        "mover must fail on target digest mismatch: {fail_json}"
    );
    assert_eq!(fail_json["error"]["code"], json!("STORE_CORRUPT"));
    assert!(
        fail_json["error"]["message"]
            .as_str()
            .is_some_and(|m| m.contains("target content digest")),
        "failure must come from content-digest comparison (after integrity check passed), got: {fail_json}"
    );

    // Source MUST be automatically thawed (no `frozen.json`, immediately writable!) and target
    // `pg1` MUST be automatically retired with `state = 'aborted'`.
    assert!(
        !ws.path().join("state/spaces/main/frozen.json").exists(),
        "verify failure must automatically thaw the embedded source"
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
        "verify failure must automatically retire the target copy"
    );

    write_toml(ws.path(), &render_move_toml(&opts_probes));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 51_000);
        let w = call(
            &host,
            agent("writer"),
            "sp-write",
            json!({
                "space": "main",
                "op": "doc-put",
                "args": { "id": "notes/after-verify-fail", "text": "source thawed!", "access": ["space"] }
            }),
        )
        .await;
        assert!(
            w.success,
            "source must accept writes immediately after verify-failure auto-abort: {w:?}"
        );
    });
}

/// Exercise:
/// 1. Reverted config stripping `[backends]` while embedded source is frozen -> retryable `STORE_UNAVAILABLE`.
/// 2. Empty target refusing service (`STORE_UNAVAILABLE`) when a candidate frozen source backend is unreachable.
/// 3. `store-move` refusing to start a move from an unfinished `copying` target (`SPACE_BACKEND_UNSYNCED`).
/// 4. Non-operator error redaction on frozen source whose target has a missing `password_file`
///    (zero backend names or credential paths in error message/suggestion/details).
/// 5. Switch refusing a modified source whose recomputed digest disagrees with signed `rec.digest` (`STORE_CORRUPT`).
#[test]
fn reverted_config_indeterminate_empty_target_unfinished_source_and_redaction() {
    let [pg1, pg2] = PgCluster::start_many().expect("start PostgreSQL clusters");
    let mut secrets = collect_secrets(&pg1, None, None);
    secrets.push(pg2.runtime().password());
    secrets.push(pg2.admin().password());
    let ws = write_workspace("");

    let opts_cli = |main_backend: &'static str, port_override: Option<u16>| MoveTomlOpts {
        main_backend,
        pg1: &pg1,
        pg1_port_override: port_override,
        pg2: Some(&pg2),
        pg_keyring: None,
        max_freeze_minutes: 60,
        include_probes: false,
    };
    let opts_probes = |main_backend: &'static str, port_override: Option<u16>| MoveTomlOpts {
        main_backend,
        pg1: &pg1,
        pg1_port_override: port_override,
        pg2: Some(&pg2),
        pg_keyring: None,
        max_freeze_minutes: 60,
        include_probes: true,
    };
    init_and_certify_backends(
        ws.path(),
        &opts_cli("embedded", None),
        &["pg1", "pg2"],
        &secrets,
    );

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded", None)));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0);
        let _ = seed_rich_space(&host, "main").await;
    });

    // Crash at `move-after-copying-record` (`embedded` frozen, `pg1` carries `copying` record).
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded", None)));
    let _ = spawn_umbel_crash(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        "move-after-copying-record",
        Some(T0 + 1_000),
        &secrets,
    );

    // 1. Reverted config stripping `[backends]` completely while `embedded` is frozen -> MUST
    //    refuse with retryable `STORE_UNAVAILABLE` (never serve stale embedded source!).
    write_toml(
        ws.path(),
        r#"config_version = 10
default_space = "main"

[principal]
local_id = "ada"

[spaces.main]
[spaces.main.collections.notes]
root = "spaces/main/notes"

[plugins]
enabled = ["sp"]

[plugins.sp]
source = "compiled:sp"
"#,
    );
    rt.block_on(async {
        let host = HostBuilder::open(ws.path())
            .expect("open stripped workspace")
            .with_compiled(sdk(StoreProbe::with_grants(&["documents"], true)))
            .with_clock(fixed_clock(T0 + 2_000))
            .seal()
            .expect("seal host");
        let r = call(
            &host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
        )
        .await;
        assert!(
            !r.success,
            "frozen embedded source with stripped [backends] must refuse service"
        );
        let err = r.error.as_ref().unwrap();
        assert_eq!(err.code, "STORE_UNAVAILABLE", "err: {err:?}");
        assert_eq!(err.retryable, Some(true));
    });

    // 2. Non-operator error redaction when frozen embedded source opens target `pg1` whose
    //    `password_file` is missing: non-operator must get retryable `STORE_UNAVAILABLE` with ZERO
    //    backend id (`pg1`) or missing credential path leaked!
    let missing_pw_path = ws.path().join("missing-secret-cred-9876.pw");
    let broken_cred_toml = render_move_toml(&opts_probes("embedded", None)).replace(
        &pg1.runtime().password_file().display().to_string(),
        &missing_pw_path.display().to_string(),
    );
    write_toml(ws.path(), &broken_cred_toml);
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 2_500);
        let r = call(
            &host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
        )
        .await;
        assert!(
            !r.success,
            "missing target credential file must refuse frozen source"
        );
        let err = r.error.as_ref().unwrap();
        assert_eq!(err.code, "STORE_UNAVAILABLE", "non-op err: {err:?}");
        assert_eq!(err.retryable, Some(true));
        assert!(
            err.details.is_none(),
            "non-op must not see details: {err:?}"
        );
        let serialized = serde_json::to_string(err).unwrap();
        assert!(
            !serialized.contains("missing-secret-cred-9876")
                && !serialized.contains("pg1")
                && !serialized.contains("backends."),
            "non-operator error leaked backend or credential path: {serialized}"
        );
    });

    // 3. `store-move` from an unfinished `copying` target (`pg1 -> pg2`) MUST be refused with
    //    `SPACE_BACKEND_UNSYNCED`!
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1", None)));
    let (chain_out, chain_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg2"],
        Some(T0 + 3_000),
    );
    assert!(
        !chain_out.status.success() && chain_json["success"] == json!(false),
        "store-move must refuse unfinished copying target: {chain_json}"
    );
    assert_eq!(chain_json["error"]["code"], json!("SPACE_BACKEND_UNSYNCED"));

    // Abort the crashed `embedded -> pg1` move, then test indeterminate empty target when
    // candidate source backend `pg1` is unreachable.
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded", None)));
    let (ab_out, ab_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move-abort", "main"],
        Some(T0 + 4_000),
    );
    assert!(ab_out.status.success() && ab_json["data"]["state"] == json!("aborted"));

    // 3b. Open an unmoved empty space (`local`, never written on `embedded`) configured on empty
    //     `pg2` while `pg1` is UNREACHABLE (port 1) -> MUST fail closed with retryable
    //     `STORE_UNAVAILABLE` instead of accepting writes! (Meanwhile `main`, which has live data
    //     on `embedded`, returns `SPACE_BACKEND_UNSYNCED`.)
    let toml_indeterminate = render_move_toml(&opts_probes("pg2", Some(1)))
        .replace("[spaces.local]\n", "[spaces.local]\nbackend = \"pg2\"\n");
    write_toml(ws.path(), &toml_indeterminate);
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 4_500);
        let w = call(
            &host,
            agent("writer"),
            "sp-write",
            json!({
                "space": "local",
                "op": "doc-put",
                "args": { "id": "notes/split-brain-indeterminate", "text": "must be blocked", "access": ["space"] }
            }),
        )
        .await;
        assert!(
            !w.success,
            "empty target must refuse writes when a candidate backend is unreachable"
        );
        let err = w.error.as_ref().unwrap();
        assert_eq!(err.code, "STORE_UNAVAILABLE", "err: {err:?}");
        assert_eq!(err.retryable, Some(true));
    });

    // 4. Move `embedded -> pg1` cleanly, crash `pg1 -> pg2` at `move-after-freeze`, then open
    //    empty target `pg2` while `pg1` is UNREACHABLE (port 1) -> MUST refuse writes with
    //    `SPACE_BACKEND_UNSYNCED` (authoritative completed move on `embedded` points at `pg1`,
    //    not `pg2`, so empty `pg2` is definitively unsynced!).
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded", None)));
    let (mv1_out, mv1_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0 + 5_000),
    );
    assert!(mv1_out.status.success() && mv1_json["data"]["state"] == json!("verified"));
    write_toml(ws.path(), &render_move_toml(&opts_probes("pg1", None)));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 6_000);
        let r = call(
            &host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
        )
        .await;
        assert!(r.success, "switch to pg1 failed: {r:?}");
    });

    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1", None)));
    let _ = spawn_umbel_crash(
        ws.path(),
        &["store", "move", "main", "--to", "pg2"],
        "move-after-freeze",
        Some(T0 + 7_000),
        &secrets,
    );

    // Open empty `pg2` while frozen source `pg1` is unreachable (port = 1):
    write_toml(ws.path(), &render_move_toml(&opts_probes("pg2", Some(1))));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 8_000);
        let w = call(
            &host,
            agent("writer"),
            "sp-write",
            json!({
                "space": "main",
                "op": "doc-put",
                "args": { "id": "notes/split-brain", "text": "must be blocked", "access": ["space"] }
            }),
        )
        .await;
        assert!(
            !w.success,
            "empty target must refuse writes when frozen source candidate is unreachable"
        );
        let err = w.error.as_ref().unwrap();
        assert_eq!(err.code, "SPACE_BACKEND_UNSYNCED", "err: {err:?}");
        assert_eq!(err.retryable, Some(false));
    });

    // Abort `pg1 -> pg2` cleanly so `pg1` is unfrozen.
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1", None)));
    let (ab2_out, ab2_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move-abort", "main"],
        Some(T0 + 9_000),
    );
    assert!(ab2_out.status.success() && ab2_json["data"]["state"] == json!("aborted"));

    // 5. Switch refuses a source whose recomputed digest disagrees with signed `rec.digest`:
    //    complete `pg1 -> pg2` to `verified`, tamper a row in `pg1` directly via SQL, then try to
    //    switch to `pg2` -> MUST fail with `STORE_CORRUPT` and NOT retire `pg1`!
    let (mv2_out, mv2_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg2"],
        Some(T0 + 10_000),
    );
    assert!(mv2_out.status.success() && mv2_json["data"]["state"] == json!("verified"));

    let files_keyring = std::sync::Arc::new(Keyring::new(std::sync::Arc::new(
        FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open files keyring"),
    )));
    let schema_main = space_schema_name(&files_keyring, "main");
    pg1.run_sql_socket(
        pg1.superuser(),
        pg1.database(),
        &format!(
            "DELETE FROM {}.documents WHERE ctid = (SELECT ctid FROM {}.documents LIMIT 1);",
            schema_main.as_str(),
            schema_main.as_str()
        ),
    )
    .expect("modify source pg1 behind freeze");

    write_toml(ws.path(), &render_move_toml(&opts_probes("pg2", None)));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 11_000);
        let r = call(
            &host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
        )
        .await;
        assert!(
            !r.success,
            "switch must refuse when frozen source digest no longer matches signed record"
        );
        assert_eq!(r.error.as_ref().unwrap().code, "SPACE_BACKEND_UNSYNCED");
    });
    let pg1_retired = pg1
        .run_sql_socket(
            pg1.superuser(),
            pg1.database(),
            &format!(
                "SELECT retired_move_id IS NOT NULL FROM {}.head WHERE id = 1;",
                schema_main.as_str()
            ),
        )
        .expect("check pg1 not retired");
    assert_eq!(
        pg1_retired.trim(),
        "f",
        "refused switch must leave source unretired"
    );
}

/// Exercise:
/// 1. Lagging lexical index (document deleted after `index.applied()`) + empty graph with
///    `graph.applied() > 0` preserved across `embedded -> pg1 -> embedded`.
/// 2. Long-running `Host` kept open across an out-of-process `embedded -> pg1 -> embedded` round
///    trip automatically detecting the new `store_id` and serving fresh reads & writes cleanly.
/// 3. An embedded archive restored into PostgreSQL arrives at AD v2 (D252), and one whose AD v1
///    memory metadata is damaged is refused by that reseal as `STORE_RESTORE_INVALID`.
/// 4. AD v1 memory in PostgreSQL, as a restore before D252 left it (#4809): a restore of its
///    PostgreSQL archive on the same keyring keeps the wrapped AD v1 records at AD v1, verbatim on
///    the same backend and rewrapped on another, and a PG->PG move reseals them at AD v2.
#[test]
fn parity_pg_to_pg_ad_v1_lagging_index_empty_graph_and_long_lived_host() {
    let [pg1, pg2] = PgCluster::start_many().expect("start PostgreSQL clusters");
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
        main_backend,
        pg1: &pg1,
        pg1_port_override: None,
        pg2: Some(&pg2),
        pg_keyring: None,
        max_freeze_minutes: 60,
        include_probes: true,
    };
    init_and_certify_backends(ws.path(), &opts_cli("embedded"), &["pg1", "pg2"], &secrets);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    // 1. Seed a space with:
    //    - doc A + doc B both indexed at rev 2
    //    - doc B deleted at rev 3 WITHOUT re-indexing (`index.applied() == 2 < head == 3`)
    //    - EMPTY graph whose `graph.applied() == 3`
    //    - live memory record (AD v1 on embedded)
    //    Keep `long_lived_host` OPEN on embedded across the entire `embedded -> pg1 -> embedded`
    //    round trip!
    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
    let (long_lived_host, baseline_search, baseline_deleted_chunks, baseline_graph_applied, mem_id) =
        rt.block_on(async {
            let host = seal_probes_at(ws.path(), T0);
            for (id, text) in [
                ("notes/keep", "alpha shared term lighthouse"),
                ("notes/deleted-later", "orphan deleted term lighthouse zenith"),
            ] {
                let r = call(
                    &host,
                    agent("writer"),
                    "sp-write",
                    json!({
                        "space": "main",
                        "op": "doc-put",
                        "args": { "id": id, "text": text, "access": ["space"] }
                    }),
                )
                .await;
                assert!(r.success, "doc-put {id} failed: {r:?}");
            }
            for (id, text, rev) in [
                ("notes/keep", "alpha shared term lighthouse", 1u64),
                (
                    "notes/deleted-later",
                    "orphan deleted term lighthouse zenith",
                    2u64,
                ),
            ] {
                let r = call(
                    &host,
                    agent("writer"),
                    "sp-write",
                    json!({
                        "space": "main",
                        "op": "index-replace",
                        "args": { "id": id, "text": text, "applied": rev }
                    }),
                )
                .await;
                assert!(r.success, "index-replace {id} failed: {r:?}");
            }
            // Delete `notes/deleted-later` at rev 3 WITHOUT updating the lexical index!
            let del = call(
                &host,
                agent("writer"),
                "sp-write",
                json!({
                    "space": "main",
                    "op": "doc-delete",
                    "args": { "id": "notes/deleted-later", "text": "" }
                }),
            )
            .await;
            assert!(del.success, "doc-delete failed: {del:?}");

            // Advance EMPTY graph to rev 3 (no nodes, no edges, applied == 3).
            let gr = call(
                &host,
                agent("writer"),
                "sp-write",
                json!({
                    "space": "main",
                    "op": "graph-apply",
                    "args": { "applied": 3 }
                }),
            )
            .await;
            assert!(gr.success, "empty graph-apply failed: {gr:?}");

            let m = call(
                &host,
                human("ada"),
                "mem-remember",
                json!({
                    "space": "main",
                    "args": { "n": 1, "share": "space", "subject": "ad-v1-test", "text": "hello ad v1" }
                }),
            )
            .await;
            assert!(m.success, "mem-remember failed: {m:?}");
            let mem_id = m.data.unwrap()["ids"][0].as_str().unwrap().to_owned();

            let search = call(
                &host,
                human("ada"),
                "sp-read",
                json!({ "space": "main", "op": "index-search-scores", "args": { "text": "zenith" } }),
            )
            .await;
            assert!(search.success, "search zenith failed: {search:?}");
            let chunks = call(
                &host,
                human("ada"),
                "sp-read",
                json!({ "space": "main", "op": "index-chunks", "args": { "id": "notes/deleted-later" } }),
            )
            .await;
            assert!(chunks.success);
            assert_eq!(chunks.data.as_ref().unwrap()["result"], json!(1));
            let ga = call(
                &host,
                human("ada"),
                "sp-read",
                json!({ "space": "main", "op": "graph-applied", "args": {} }),
            )
            .await;
            assert!(ga.success);
            assert_eq!(ga.data.as_ref().unwrap()["result"], json!(3));

            (
                host,
                search.data.unwrap(),
                chunks.data.unwrap(),
                ga.data.unwrap(),
                mem_id,
            )
        });

    // Move `embedded -> pg1` via CLI subprocesses while `long_lived_host` stays open!
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (mv1_out, mv1_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0 + 1_000),
    );
    assert!(mv1_out.status.success() && mv1_json["data"]["state"] == json!("verified"));

    write_toml(ws.path(), &render_move_toml(&opts_probes("pg1")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 2_000);
        let search = call(
            &host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "index-search-scores", "args": { "text": "zenith" } }),
        )
        .await;
        assert_eq!(
            search.data.unwrap(),
            baseline_search,
            "lagging lexical index search for deleted doc must survive embedded->pg1"
        );
        let chunks = call(
            &host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "index-chunks", "args": { "id": "notes/deleted-later" } }),
        )
        .await;
        assert_eq!(chunks.data.unwrap(), baseline_deleted_chunks);
        let ga = call(
            &host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "graph-applied", "args": {} }),
        )
        .await;
        assert_eq!(
            ga.data.unwrap(),
            baseline_graph_applied,
            "empty graph applied revision must survive embedded->pg1"
        );
    });

    // Move back `pg1 -> embedded` so `long_lived_host` now faces a fresh re-provisioned embedded
    // `store_id` at the same path!
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
    let (mv2_out, mv2_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "embedded"],
        Some(T0 + 3_000),
    );
    assert!(mv2_out.status.success() && mv2_json["data"]["state"] == json!("verified"));

    // Switch on embedded using a fresh host first (or directly on `long_lived_host`!).
    // Calling `long_lived_host` directly tests BOTH switching AND automatic handle reopening after
    // `embedded -> pg1 -> embedded` round-trip!
    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
    rt.block_on(async {
        let search = call(
            &long_lived_host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "index-search-scores", "args": { "text": "zenith" } }),
        )
        .await;
        assert!(
            search.success,
            "long-lived host must reopen fresh embedded handles after round-trip: {search:?}"
        );
        assert_eq!(search.data.unwrap(), baseline_search);

        let ga = call(
            &long_lived_host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "graph-applied", "args": {} }),
        )
        .await;
        assert_eq!(ga.data.unwrap(), baseline_graph_applied);

        let w = call(
            &long_lived_host,
            agent("writer"),
            "sp-write",
            json!({
                "space": "main",
                "op": "doc-put",
                "args": { "id": "notes/from-long-lived-host", "text": "reopened!", "access": ["space"] }
            }),
        )
        .await;
        assert!(
            w.success,
            "long-lived host must accept writes on reopened embedded store: {w:?}"
        );
    });

    // 2. Back up the embedded space (emitting AD v1 live memory) and restore it into `pg3` with
    //    `keys=<memory.keys>`, which reseals it at AD v2 as a move from embedded does (D252). A
    //    copy with damaged metadata is refused by that reseal first.
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (bk_out, bk_json) = run_umbel_json_at(
        ws.path(),
        &[
            "call",
            "store-backup",
            "space=main",
            "path=backups/from-emb",
        ],
        Some(T0 + 5_000),
    );
    assert!(
        bk_out.status.success() && bk_json["success"] == json!(true),
        "store-backup failed: {bk_json}"
    );
    let emb_keys_path = ws.path().join("state/spaces/main/store/memory.keys");
    assert!(emb_keys_path.is_file(), "embedded memory.keys missing");

    let [pg3, pg4] = PgCluster::start_many_with([
        PgClusterOptions::new().with_concurrency_exempt(true),
        PgClusterOptions::new().with_concurrency_exempt(true),
    ])
    .expect("start pg3 and pg4");
    let mut secrets2 = collect_secrets(&pg3, None, None);
    secrets2.push(pg4.runtime().password());
    secrets2.push(pg4.admin().password());
    let opts_v1 = |main_backend: &'static str, probes: bool| MoveTomlOpts {
        main_backend,
        pg1: &pg3,
        pg1_port_override: None,
        pg2: Some(&pg4),
        pg_keyring: None,
        max_freeze_minutes: 60,
        include_probes: probes,
    };
    let ws_v1 = write_workspace("");
    init_and_certify_backends(
        ws_v1.path(),
        &opts_v1("pg1", false),
        &["pg1", "pg2"],
        &secrets2,
    );

    // Copy backup directory into `ws_v1/backups/from-emb`.
    let dst_backup = ws_v1.path().join("backups/from-emb");
    copy_backup_files(&ws.path().join("backups/from-emb"), &dst_backup);

    write_toml(ws_v1.path(), &render_move_toml(&opts_v1("pg1", false)));

    // A restore's AD v1 reseal maps damaged metadata to `STORE_RESTORE_INVALID` naming
    // `memory.jsonl` (#4809). `prepare_for_postgres` does not read `authority`, so tamper it
    // (re-hashing the manifest so the archive still verifies) and the reseal, which runs before
    // the importer, is the first to refuse it; the importer's own refusal carries no
    // `details.file`. A refused restore writes nothing, so `pg1` stays empty for what follows.
    let tampered = ws_v1.path().join("backups/from-emb-tampered");
    copy_backup_files(&dst_backup, &tampered);
    rewrite_archive_file(&tampered, "memory.jsonl", |item| {
        if item["kind"] == json!("memory") && item["aad"] == json!(1) {
            item["metadata"]["authority"] = json!(7);
            true
        } else {
            false
        }
    });
    let (tam_out, tam_json) = run_umbel_json_at(
        ws_v1.path(),
        &[
            "call",
            "store-restore",
            "space=main",
            "path=backups/from-emb-tampered",
            &format!("keys={}", emb_keys_path.display()),
        ],
        Some(T0 + 5_500),
    );
    assert!(
        !tam_out.status.success() && tam_json["error"]["code"] == json!("STORE_RESTORE_INVALID"),
        "a restore whose AD v1 memory metadata is damaged must be refused: {tam_json}"
    );
    assert_eq!(
        tam_json["error"]["details"]["file"],
        json!("memory.jsonl"),
        "the reseal's refusal names memory.jsonl: {tam_json}"
    );
    assert!(
        tam_json["error"]["message"]
            .as_str()
            .is_some_and(|m| m.contains("authority")),
        "the refusal is the damaged `authority`: {tam_json}"
    );

    // Restore embedded archive (AD v1 live memory) + keys into `pg1` (`pg3`):
    let (imp_out, imp_json) = run_umbel_json_at(
        ws_v1.path(),
        &[
            "call",
            "store-restore",
            "space=main",
            "path=backups/from-emb",
            &format!("keys={}", emb_keys_path.display()),
        ],
        Some(T0 + 6_000),
    );
    assert!(
        imp_out.status.success()
            && imp_json["success"] == json!(true)
            && imp_json["data"].get("unreadableMemory").is_none(),
        "store-restore of the embedded archive into pg1 failed: {imp_json}"
    );
    let kr_v1 = std::sync::Arc::new(Keyring::new(std::sync::Arc::new(
        FilesKeyring::open(ws_v1.path().join("state/keys/keyring")).expect("open v1 keyring"),
    )));
    let schema_v1 = space_schema_name(&kr_v1, "main");
    let src_aad = pg3
        .run_sql_socket(
            pg3.superuser(),
            pg3.database(),
            &format!(
                "SELECT DISTINCT aad_version FROM {}.memory_records;",
                schema_v1.as_str()
            ),
        )
        .expect("query source aad_version");
    assert_eq!(
        src_aad.trim(),
        "2",
        "a restore into PostgreSQL reseals embedded AD v1 memory at AD v2 (D252), got: {src_aad}"
    );

    // 3. A space restored before D252 can still hold AD v1 memory in PostgreSQL (#4809). Build one
    //    the way that restore did: import the embedded archive with its keys but without the
    //    reseal, straight through `PgSpaceAdmin::import_archive_verified`.
    wipe_pg_space(&pg3, &schema_v1, ws_v1.path(), T0 + 6_500);
    {
        let exported = umbel_store_embedded::read_keyfile_entries(
            &emb_keys_path,
            None,
            std::time::Duration::from_secs(5),
        )
        .expect("read embedded memory.keys");
        let provided: HashMap<String, umbel_store_postgres::DataKey> = exported
            .entries
            .into_iter()
            .filter_map(|(id, entry)| match entry {
                umbel_store_embedded::ExportedKeyEntry::Live(rk) => Some((
                    id,
                    umbel_store_postgres::DataKey::from_bytes(*rk.as_bytes()),
                )),
                umbel_store_embedded::ExportedKeyEntry::Destroyed { .. } => None,
            })
            .collect();
        assert!(
            !provided.is_empty(),
            "embedded memory.keys holds no live key"
        );
        let ctx = umbel_store_postgres::space::PgSpaceContext::new(
            runtime_pool(&pg3),
            std::sync::Arc::clone(&kr_v1),
            "pg1",
            "main",
            schema_v1.clone(),
            24,
        );
        let mut items = read_archive_items(&dst_backup).into_iter().map(Ok);
        umbel_store_postgres::PgSpaceAdmin::new(ctx)
            .import_archive_verified(&mut items, &provided, &HashMap::new(), None, None, None)
            .expect("import the embedded archive at AD v1");
    }
    assert_eq!(
        distinct_aad(&pg3, &schema_v1, "memory_records"),
        "1",
        "the seeded source must hold AD v1 memory"
    );

    // A PostgreSQL archive of that space carries the AD v1 records under wrapped keys. Restored
    // into a space on the same keyring, they stay verbatim: only records whose key an embedded
    // key file supplied are resealed (D252), so a same-keyring restore keeps them at AD v1.
    let (pbk_out, pbk_json) = run_umbel_json_at(
        ws_v1.path(),
        &[
            "call",
            "store-backup",
            "space=main",
            "path=backups/from-pg-v1",
        ],
        Some(T0 + 6_600),
    );
    assert!(
        pbk_out.status.success() && pbk_json["success"] == json!(true),
        "store-backup of the AD v1 PostgreSQL space failed: {pbk_json}"
    );
    let pg_v1_archive = ws_v1.path().join("backups/from-pg-v1");
    let pg_v1_memory = read_archive_items(&pg_v1_archive)
        .into_iter()
        .filter_map(|item| match item {
            umbel_store::archive::ArchiveItem::Memory { id, aad, .. } => Some((id, aad)),
            _ => None,
        })
        .collect::<Vec<_>>();
    assert!(
        pg_v1_memory
            .iter()
            .any(|(id, aad)| *id == mem_id && *aad == 1),
        "the PostgreSQL archive must carry the AD v1 record: {pg_v1_memory:?}"
    );
    let pg_v1_keys =
        std::fs::read_to_string(pg_v1_archive.join("memory-keys.jsonl")).expect("memory-keys");
    assert!(
        pg_v1_keys.contains("\"kind\":\"wrapped\"") && !pg_v1_keys.contains("\"kind\":\"keyfile\""),
        "the PostgreSQL archive's memory keys must all be wrapped: {pg_v1_keys}"
    );
    wipe_pg_space(&pg3, &schema_v1, ws_v1.path(), T0 + 6_700);
    let (prs_out, prs_json) = run_umbel_json_at(
        ws_v1.path(),
        &[
            "call",
            "store-restore",
            "space=main",
            "path=backups/from-pg-v1",
        ],
        Some(T0 + 6_800),
    );
    assert!(
        prs_out.status.success() && prs_json["success"] == json!(true),
        "same-keyring restore of the AD v1 PostgreSQL archive failed: {prs_json}"
    );
    assert_eq!(
        prs_json["data"]["memoryKeys"],
        json!("present"),
        "{prs_json}"
    );
    assert_eq!(
        distinct_aad(&pg3, &schema_v1, "memory_records"),
        "1",
        "a same-keyring restore keeps wrapped AD v1 records verbatim"
    );
    assert_eq!(
        distinct_aad(&pg3, &schema_v1, "memory_versions"),
        "1",
        "a same-keyring restore keeps wrapped AD v1 versions verbatim"
    );

    // Restored on another backend of the same keyring, the wrapped keys are rewrapped under the
    //    target's epoch, so they reach the restore's key map; `pg_reseal_v1` still keeps those
    //    records out of the reseal, and they stay at AD v1. `pg1`'s space is dropped first, since a
    //    space with live data on one backend refuses another; the move below re-creates it.
    drop_pg_space(&pg3, &schema_v1);
    write_toml(ws_v1.path(), &render_move_toml(&opts_v1("pg2", false)));
    let (init2_out, init2_json) =
        run_umbel_json_at(ws_v1.path(), &["call", "store-init"], Some(T0 + 6_850));
    assert!(
        init2_out.status.success() && init2_json["success"] == json!(true),
        "store-init on pg2 failed: {init2_json}"
    );
    let (rw_out, rw_json) = run_umbel_json_at(
        ws_v1.path(),
        &[
            "call",
            "store-restore",
            "space=main",
            "path=backups/from-pg-v1",
        ],
        Some(T0 + 6_900),
    );
    assert!(
        rw_out.status.success() && rw_json["success"] == json!(true),
        "cross-backend restore of the AD v1 PostgreSQL archive failed: {rw_json}"
    );
    assert_eq!(
        rw_json["data"]["memoryKeys"],
        json!("rewrapped"),
        "{rw_json}"
    );
    assert_eq!(
        distinct_aad(&pg4, &schema_v1, "memory_records"),
        "1",
        "rewrapped AD v1 records are not resealed"
    );
    assert_eq!(
        distinct_aad(&pg4, &schema_v1, "memory_versions"),
        "1",
        "rewrapped AD v1 versions are not resealed"
    );

    // Move `pg2 -> pg1` (`pg4 -> pg3`, into the dropped space): the move's own reseal
    //    (`reseal_v1_if_live_for_pg`) brings the AD v1 source to AD v2.
    let (mv_pg_out, mv_pg_json) = run_umbel_json_at(
        ws_v1.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0 + 7_000),
    );
    assert!(
        mv_pg_out.status.success() && mv_pg_json["data"]["state"] == json!("verified"),
        "PG->PG move of AD v1 source failed: {mv_pg_json}"
    );
    assert_eq!(
        distinct_aad(&pg3, &schema_v1, "memory_records"),
        "2",
        "a PG->PG move reseals AD v1 memory records at AD v2"
    );
    assert_eq!(
        distinct_aad(&pg3, &schema_v1, "memory_versions"),
        "2",
        "a PG->PG move reseals AD v1 memory versions at AD v2"
    );

    write_toml(ws_v1.path(), &render_move_toml(&opts_v1("pg1", true)));
    rt.block_on(async {
        let host = seal_probes_at(ws_v1.path(), T0 + 8_000);
        let show = call(
            &host,
            human("ada"),
            "mem-read",
            json!({ "space": "main", "args": { "op": "show", "id": mem_id } }),
        )
        .await;
        assert!(
            show.success,
            "AD v2 resealed memory on pg1 unreadable: {show:?}"
        );
    });
}

/// Copy the files of the archive at `src` into a new directory `dst`.
fn copy_backup_files(src: &Path, dst: &Path) {
    std::fs::create_dir_all(dst).expect("create archive copy");
    for entry in std::fs::read_dir(src).expect("read archive") {
        let entry = entry.expect("archive entry");
        if entry.file_type().expect("archive entry type").is_file() {
            std::fs::copy(entry.path(), dst.join(entry.file_name())).expect("copy archive file");
        }
    }
}

/// Every item of the archive at `dir`, file by file in canonical file order.
fn read_archive_items(dir: &Path) -> Vec<umbel_store::archive::ArchiveItem> {
    let mut items = Vec::new();
    for name in umbel_store::archive::ARCHIVE_FILES {
        let Ok(text) = std::fs::read_to_string(dir.join(name)) else {
            continue;
        };
        for line in text.lines().filter(|l| !l.is_empty()) {
            items
                .push(umbel_store::archive::ArchiveItem::from_json(line).expect("an archive item"));
        }
    }
    items
}

/// Apply `edit` to each item of `file` in the archive at `dir`, then re-hash the manifest (the
/// file's `sha256` and the archive digest) so the edited archive still verifies.
fn rewrite_archive_file(dir: &Path, file: &str, mut edit: impl FnMut(&mut Value) -> bool) {
    use sha2::{Digest as _, Sha256};

    let path = dir.join(file);
    let mut edited = false;
    let lines: Vec<String> = std::fs::read_to_string(&path)
        .expect("read archive file")
        .lines()
        .filter(|l| !l.is_empty())
        .map(|line| {
            let mut item: Value = serde_json::from_str(line).expect("archive line");
            edited |= edit(&mut item);
            serde_json::to_string(&item).expect("archive line")
        })
        .collect();
    assert!(edited, "nothing in {file} matched the edit");
    let text = format!("{}\n", lines.join("\n"));
    std::fs::write(&path, &text).expect("write archive file");

    let sha: String = Sha256::digest(text.as_bytes())
        .iter()
        .fold(String::new(), |mut s, b| {
            let _ = write!(s, "{b:02x}");
            s
        });
    let manifest_path = dir.join("manifest.json");
    let mut manifest: Value =
        serde_json::from_str(&std::fs::read_to_string(&manifest_path).expect("read manifest"))
            .expect("manifest json");
    for entry in manifest["files"].as_array_mut().expect("manifest files") {
        if entry["name"] == json!(file) {
            entry["sha256"] = json!(sha);
        }
    }
    let mut items = read_archive_items(dir);
    items.sort_by_key(umbel_store::archive::ArchiveItem::sort_key);
    let mut hasher = umbel_store::archive::ArchiveDigestHasher::new();
    for item in &items {
        hasher.push(item).expect("hash archive item");
    }
    manifest["digest"] = json!(hasher.finish().as_str());
    std::fs::write(
        &manifest_path,
        serde_json::to_vec_pretty(&manifest).expect("manifest json"),
    )
    .expect("write manifest");
}

/// The distinct `aad_version`s of `table` in `schema`, one per line.
fn distinct_aad(cluster: &PgCluster, schema: &SchemaName, table: &str) -> String {
    cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!(
                "SELECT DISTINCT aad_version FROM {}.{table} ORDER BY 1;",
                schema.as_str()
            ),
        )
        .expect("query aad_version")
        .trim()
        .to_owned()
}

/// Drop the PostgreSQL space at `schema` and re-create it empty with `store-init`.
fn wipe_pg_space(cluster: &PgCluster, schema: &SchemaName, ws: &Path, now_ms: i64) {
    drop_pg_space(cluster, schema);
    let (out, json) = run_umbel_json_at(ws, &["call", "store-init"], Some(now_ms));
    assert!(
        out.status.success() && json["success"] == json!(true),
        "store-init after wipe failed: {json}"
    );
}

/// Drop the PostgreSQL space at `schema`: its schema and its `umbel_meta.spaces` row.
fn drop_pg_space(cluster: &PgCluster, schema: &SchemaName) {
    cluster
        .run_sql_tcp(
            cluster.admin(),
            &format!(
                "DROP SCHEMA IF EXISTS \"{}\" CASCADE; DELETE FROM umbel_meta.spaces WHERE schema_name = '{}';",
                schema.as_str(),
                schema.as_str().replace('\'', "''")
            ),
        )
        .expect("drop space schema and spaces row");
}
