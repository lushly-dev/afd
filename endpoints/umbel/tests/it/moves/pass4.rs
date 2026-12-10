//! Pass 4 regression tests for space moves (#3319):
//! - Post-switch `store-move-abort` (`SPACE_MOVED`, source keys destroyed, target still serving)
//!   and unfrozen no-orphan abort (`VALIDATION_ERROR`)
//! - Concurrent `store-move` on already-frozen space (`SPACE_MOVING`) in same workspace AND
//!   across two shared workspaces (`deployment.instances = "shared"`)
//! - `Switched` recovery refusing to retire frozen source when target head is missing/replaced
//! - Source-open expiry using `insert_aborted_move_tombstone` against a paused cross-host mover
//! - Orphan `verified` target recovery via `store-move-abort`
//! - Unified expiry rule on target open (expired `verified` auto-aborts) and doctor
//!   (`FrozenTargetingUs` auto-aborts expired freeze after `move-after-freeze`)
//! - Retained embedded `TantivyIndex` failing with `Retired` when `move.json` enters `retiring`
//! - Memory-only embedded checked retirement failing closed on mismatched `expected_store_id`
//! - Empty-target scan refusing lost destination (empty recreated PG schema after completed move)
//!   AND premature config switch from populated unmoved embedded backend (both open and doctor)
//! - End-to-end preservation of empty `record_kinds`, active two-person `memory_erase_requests` /
//!   dry runs, and large multi-hop (`embedded -> pg1 -> pg2 -> embedded`) fixture (>65 docs, >65
//!   graph origins, >65 records, non-ASCII & mixed-case IDs, shared IDs across kinds).

use serde_json::{Value, json};
use umbel_store::lane::{LaneState, Pointer, RecordDecl};
use umbel_store::memory::{
    Erase, EraseDryRun, EraseOutcome, EraseRequest, MemoryClass, MemoryStore, ReadFlags, erase_plan,
};
use umbel_store::{
    DocGraph, Edge, Expect, GraphBatch, IndexFilters, IndexQuery, Node, ReaderFilter, RetiredMark,
    SearchIndex, StoreAdmin, StoreError,
};
use umbel_store_postgres::{FilesKeyring, KeyringBackend, NAMING_KEY, SchemaName};
use umbel_testkit_pg::PgCluster;

use super::pass3::copy_files_keyring;
use super::*;
use crate::backends_pg::{
    SoftHsmEnv, assert_no_secrets_leaked, collect_secrets, run_with_isolated_softhsm, toml_str,
    write_workspace,
};

/// Helper: render a `deployment.instances = "shared"` config with `pg1` (`main` & `deployment.state`),
/// `pg2`, and a PostgreSQL keyring backed by PKCS#11 (`D149`).
fn render_shared_move_toml(
    main_backend: &str,
    pg1: &PgCluster,
    pg2: &PgCluster,
    kr: &PgCluster,
    hsm: &SoftHsmEnv,
    max_freeze_minutes: u32,
    include_probes: bool,
) -> String {
    let mut s = String::from("config_version = 10\ndefault_space = \"main\"\n");
    s.push_str("\n[principal]\nlocal_id = \"corp/ada\"\n");
    s.push_str(
        "\n[http]\nbind = \"127.0.0.1:8443\"\npublic_url = \"https://umbel.example.com/mcp\"\nallowed_hosts = [\"umbel.example.com\"]\n\n[auth]\nmode = \"oauth\"\n[auth.namespaces.corp]\n[auth.issuers.corp-idp]\nissuer = \"https://idp.example.com\"\naccess_tokens = true\nnamespace = \"corp\"\n",
    );
    s.push_str("\n[deployment]\ninstances = \"shared\"\nstate = \"pg1\"\n");
    s.push_str(&format!(
        "\n[store]\nmax_freeze_minutes = {max_freeze_minutes}\n"
    ));
    s.push_str(&format!("\n[spaces.main]\nbackend = \"{main_backend}\"\n"));
    if include_probes {
        s.push_str(
            "[spaces.main.collections.notes]\nroot = \"spaces/main/notes\"\nsource = \"store\"\n",
        );
    }
    for (id, cl) in [("pg1", pg1), ("pg2", pg2)] {
        s.push_str(&format!(
            "\n[backends.{id}]\nkind = \"postgres\"\nhost = {}\nport = {}\ndatabase = {}\nuser = {}\npassword_file = {}\nadmin_user = {}\nadmin_password_file = {}\nca_file = {}\n",
            toml_str(cl.host()),
            cl.port(),
            toml_str(cl.database()),
            toml_str(cl.runtime().user()),
            toml_str(&cl.runtime().password_file().display().to_string()),
            toml_str(cl.admin().user()),
            toml_str(&cl.admin().password_file().display().to_string()),
            toml_str(&cl.tls().ca_file().display().to_string()),
        ));
    }
    s.push_str(&format!(
        "\n[keyring]\nkind = \"postgres\"\nhost = {}\nport = {}\ndatabase = {}\nuser = {}\npassword_file = {}\nadmin_user = {}\nadmin_password_file = {}\nca_file = {}\n\n[keyring.key_service]\nkind = \"pkcs11\"\nmodule = {}\ntoken_label = {}\npin_file = {}\ndeletion_delay_days = 0\n",
        toml_str(kr.host()),
        kr.port(),
        toml_str(kr.database()),
        toml_str(kr.runtime().user()),
        toml_str(&kr.runtime().password_file().display().to_string()),
        toml_str(kr.admin().user()),
        toml_str(&kr.admin().password_file().display().to_string()),
        toml_str(&kr.tls().ca_file().display().to_string()),
        toml_str(&hsm.module_path.display().to_string()),
        toml_str(&hsm.token_label),
        toml_str(&hsm.pin_file.display().to_string()),
    ));
    if include_probes {
        s.push_str(
            r#"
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
"#,
        );
    }
    s
}

/// 1. `store-move-abort` on an unfrozen space with no orphan returns `VALIDATION_ERROR`.
/// 2. Concurrent `store-move` on an already-frozen space returns retryable `SPACE_MOVING` in BOTH
///    the same workspace AND a second `deployment.instances = "shared"` workspace (separate
///    `MoveLock`s), while Mover A finishes `verified` with exactly 1 row in `umbel_meta.moves`.
/// 3. Post-switch `store-move-abort` (target `switched`, source still frozen) retires the source
///    keys-first (verified via positive control `load_epoch_key.is_ok()` before abort and `.is_err()`
///    after), answers `SPACE_MOVED`, and leaves the target serving cleanly.
#[test]
fn post_switch_abort_concurrent_movers_and_unfrozen_abort_rejected() {
    run_with_isolated_softhsm(
        "moves::pass4::post_switch_abort_concurrent_movers_and_unfrozen_abort_rejected",
        |hsm| {
            let pg1 = PgCluster::start().expect("start pg1");
            let pg2 = PgCluster::start().expect("start pg2");
            let kr = PgCluster::start().expect("start kr");
            let mut secrets = collect_secrets(&pg1, Some(&kr), Some(&hsm));
            secrets.push(pg2.runtime().password());
            secrets.push(pg2.admin().password());

            let ws1 = write_workspace("");
            let ws2 = write_workspace("");

            let opts_cli = |main_backend: &'static str| MoveTomlOpts {
                main_backend,
                pg1: &pg1,
                pg1_port_override: None,
                pg2: Some(&pg2),
                pg_keyring: Some((&kr, &hsm)),
                max_freeze_minutes: 60,
                include_probes: false,
            };
            let opts_probes = |main_backend: &'static str| MoveTomlOpts {
                include_probes: true,
                ..opts_cli(main_backend)
            };
            init_and_certify_backends(ws1.path(), &opts_cli("pg1"), &["pg1", "pg2"], &secrets);
            // Also certify `pg1` at `Full` scope so `deployment.instances = "shared"`
            // (`state = "pg1"`) passes certification checks.
            let keyring = open_pg_keyring(&kr, &hsm);
            certify_cluster_with_scope(&keyring, &pg1, CertificationScope::Full);

            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("tokio runtime");

            write_toml(ws1.path(), &render_move_toml(&opts_probes("pg1")));
            rt.block_on(async {
                let host = seal_probes_at(ws1.path(), T0);
                let _ = seed_rich_space(&host, "main").await;
            });

            // 1. Unfrozen space with no orphan: `store-move-abort` returns `VALIDATION_ERROR`.
            write_toml(ws1.path(), &render_move_toml(&opts_cli("pg1")));
            let (no_ab_out, no_ab_json) =
                run_umbel_json_at(ws1.path(), &["store", "move-abort", "main"], Some(T0 + 500));
            assert_no_secrets_leaked(&no_ab_out, &secrets);
            assert!(
                !no_ab_out.status.success()
                    && no_ab_json["error"]["code"] == json!("VALIDATION_ERROR"),
                "expected VALIDATION_ERROR on unfrozen space abort: {no_ab_json}"
            );

            // 2. Concurrent `store-move` under `deployment.instances = "shared"` (same workspace
            //    + second workspace with distinct `MoveLock`, sharing the PostgreSQL keyring).
            //    Use clean shared workspaces (no single-mode local `state/` files, #3986) and
            //    provision `@state` idempotently via `store-init`.
            let ws_shared1 = write_workspace("");
            write_toml(
                ws_shared1.path(),
                &render_shared_move_toml("pg1", &pg1, &pg2, &kr, &hsm, 60, false),
            );
            write_toml(
                ws2.path(),
                &render_shared_move_toml("pg1", &pg1, &pg2, &kr, &hsm, 60, false),
            );
            let (sh_init_out, sh_init_json) =
                run_umbel_json_at(ws_shared1.path(), &["call", "store-init"], Some(T0 + 800));
            assert_no_secrets_leaked(&sh_init_out, &secrets);
            assert!(
                sh_init_out.status.success() && sh_init_json["success"] == json!(true),
                "shared store-init failed: {sh_init_json}"
            );
            let pause_dir = tempfile::tempdir().expect("pause dir");
            let (mover_a, go_a) = spawn_umbel_paused(
                ws_shared1.path(),
                &["store", "move", "main", "--to", "pg2"],
                "move-during-copy",
                pause_dir.path(),
                Some(T0 + 1_000),
            );

            // Same workspace second mover -> retryable `SPACE_MOVING`.
            let (same_out, same_json) = run_umbel_json_at(
                ws_shared1.path(),
                &["store", "move", "main", "--to", "pg2"],
                Some(T0 + 1_500),
            );
            assert_no_secrets_leaked(&same_out, &secrets);
            assert!(
                !same_out.status.success()
                    && same_json["error"]["code"] == json!("SPACE_MOVING")
                    && same_json["error"]["retryable"] == json!(true),
                "same-workspace concurrent mover must return retryable SPACE_MOVING: {same_json}"
            );

            // Second shared workspace mover (independent MoveLock!) -> retryable `SPACE_MOVING`.
            let (other_out, other_json) = run_umbel_json_at(
                ws2.path(),
                &["store", "move", "main", "--to", "pg2"],
                Some(T0 + 1_800),
            );
            assert_no_secrets_leaked(&other_out, &secrets);
            assert!(
                !other_out.status.success()
                    && other_json["error"]["code"] == json!("SPACE_MOVING")
                    && other_json["error"]["retryable"] == json!(true),
                "second shared-workspace mover must return retryable SPACE_MOVING: {other_json}"
            );

            // Release Mover A: completes `verified` and `umbel_meta.moves` holds exactly 1 row!
            std::fs::write(&go_a, b"go\n").expect("release mover A");
            let out_a = mover_a.wait_with_output().expect("wait mover A");
            assert_no_secrets_leaked(&out_a, &secrets);
            assert!(
                out_a.status.success(),
                "mover A failed: {}",
                String::from_utf8_lossy(&out_a.stderr)
            );
            let json_a: Value = serde_json::from_slice(&out_a.stdout).expect("parse mover A json");
            assert_eq!(json_a["data"]["state"], json!("verified"));

            let move_rows: i64 = pg2
                .run_sql_socket(
                    pg2.superuser(),
                    pg2.database(),
                    "SELECT COUNT(*) FROM umbel_meta.moves;",
                )
                .unwrap()
                .trim()
                .parse()
                .unwrap();
            assert_eq!(move_rows, 1, "pg2 must hold exactly 1 move row");

            // 3. Post-switch `store-move-abort`: switch `pg2` and crash at `move-after-switched`
            //    so `pg2` is `switched` while `pg1` is still frozen, take positive control on
            //    `pg1` epoch key, revert `umbel.toml` to `pg1`, and run `store move-abort main`!
            let schema_main = space_schema_name(&keyring, "main");
            assert!(
                open_pg_keyring(&kr, &hsm)
                    .epoch_key("pg1", schema_main.as_str(), 1)
                    .is_ok(),
                "positive control: pg1 epoch 1 key must exist before post-switch abort"
            );

            write_toml(ws1.path(), &render_move_toml(&opts_cli("pg2")));
            let _ = spawn_umbel_crash(
                ws1.path(),
                &["call", "store-show", "space=main"],
                "move-after-switched",
                Some(T0 + 2_000),
                &secrets,
            );

            // Revert config to `pg1` and invoke `store-move-abort main`.
            write_toml(ws1.path(), &render_move_toml(&opts_cli("pg1")));
            let (post_ab_out, post_ab_json) = run_umbel_json_at(
                ws1.path(),
                &["store", "move-abort", "main"],
                Some(T0 + 3_000),
            );
            assert_no_secrets_leaked(&post_ab_out, &secrets);
            assert!(
                !post_ab_out.status.success()
                    && post_ab_json["error"]["code"] == json!("SPACE_MOVED"),
                "post-switch abort must answer SPACE_MOVED: {post_ab_json}"
            );
            assert!(
                open_pg_keyring(&kr, &hsm)
                    .epoch_key("pg1", schema_main.as_str(), 1)
                    .is_err(),
                "post-switch abort must destroy pg1 epoch keys"
            );
            let pg2_state = pg2
                .run_sql_socket(
                    pg2.superuser(),
                    pg2.database(),
                    "SELECT state FROM umbel_meta.moves;",
                )
                .unwrap();
            assert_eq!(
                pg2_state.trim(),
                "retired",
                "post-switch abort must advance pg2 move record to retired"
            );

            // Target `pg2` continues serving all data cleanly!
            write_toml(ws1.path(), &render_move_toml(&opts_probes("pg2")));
            rt.block_on(async {
                let host = seal_probes_at(ws1.path(), T0 + 4_000);
                let r = call(
                    &host,
                    human("ada"),
                    "sp-read",
                    json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
                )
                .await;
                assert!(
                    r.success,
                    "target pg2 must keep serving after post-switch abort: {r:?}"
                );
            });
        },
    );
}

/// 1. `Switched` recovery refuses to retire the frozen source if the target schema/head is missing
///    or replaced with a different `store_id` (`#95`).
/// 2. Source-open expiry against a paused cross-host mover (`move-before-prepare`) commits an
///    `aborted` tombstone on `pg2` before thawing `pg1` (`#82`/`#96`).
/// 3. Orphan `verified` target (source already thawed) is cleaned up by `store-move-abort` (`#82`).
/// 4. Doctor `FrozenTargetingUs` auto-aborts an expired freeze after `move-after-freeze`, AND
///    opening an expired `verified` target auto-aborts (`SPACE_BACKEND_UNSYNCED`) instead of
///    switching (`#89`/`#101`).
#[test]
fn switched_missing_target_guard_expiry_tombstone_orphan_verified_and_target_expiry() {
    let pg1 = PgCluster::start().expect("start pg1");
    let pg2 = PgCluster::start().expect("start pg2");
    let mut secrets = collect_secrets(&pg1, None, None);
    secrets.push(pg2.runtime().password());
    secrets.push(pg2.admin().password());

    let ws1 = write_workspace("");
    let ws2 = write_workspace("");

    let opts_cli = |main_backend: &'static str, max_min: u64| MoveTomlOpts {
        main_backend,
        pg1: &pg1,
        pg1_port_override: None,
        pg2: Some(&pg2),
        pg_keyring: None,
        max_freeze_minutes: max_min,
        include_probes: false,
    };
    let opts_probes = |main_backend: &'static str, max_min: u64| MoveTomlOpts {
        include_probes: true,
        ..opts_cli(main_backend, max_min)
    };
    init_and_certify_backends(ws1.path(), &opts_cli("pg1", 5), &["pg1", "pg2"], &secrets);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    write_toml(ws1.path(), &render_move_toml(&opts_probes("pg1", 5)));
    rt.block_on(async {
        let host = seal_probes_at(ws1.path(), T0);
        let _ = seed_rich_space(&host, "main").await;
    });
    copy_files_keyring(ws1.path(), ws2.path());

    let files_kr = FilesKeyring::open(ws1.path().join("state/keys/keyring")).expect("open keyring");
    let naming = files_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("naming");
    let schema_main = SchemaName::for_space(&naming, "main");
    assert!(
        files_kr
            .load_epoch_key("pg1", schema_main.as_str(), 1)
            .is_ok(),
        "positive control: pg1 epoch 1 key exists"
    );

    // A. `#82`/`#96`: Two-workspace source-open expiry uses `insert_aborted_move_tombstone`!
    write_toml(ws1.path(), &render_move_toml(&opts_cli("pg1", 5)));
    write_toml(ws2.path(), &render_move_toml(&opts_probes("pg1", 5)));
    let pause_dir = tempfile::tempdir().expect("pause dir");
    let (mut child1, go1) = spawn_umbel_paused(
        ws1.path(),
        &["store", "move", "main", "--to", "pg2"],
        "move-before-prepare",
        pause_dir.path(),
        Some(T0 + 1_000),
    );
    // Capture the exact frozen move_id from `pg1` while `child1` is paused before prepare.
    let frozen_move_id = pg1
        .run_sql_socket(
            pg1.superuser(),
            pg1.database(),
            &format!(
                "SELECT frozen_move_id FROM {}.head WHERE id = 1;",
                schema_main.as_str()
            ),
        )
        .expect("query pg1 frozen_move_id")
        .trim()
        .to_owned();
    assert!(
        !frozen_move_id.is_empty(),
        "pg1 must be frozen before ws2 expiry open"
    );

    // Advance clock past `max_freeze_minutes` (5 min = 300_000 ms) and open `main` from `ws2`!
    rt.block_on(async {
        let host = seal_probes_at(ws2.path(), T0 + 400_000);
        let w = call(
            &host,
            agent("writer"),
            "sp-write",
            json!({
                "space": "main",
                "op": "doc-put",
                "args": { "id": "notes/after-expiry-tombstone", "text": "writable after expiry", "access": ["space"] }
            }),
        )
        .await;
        assert!(w.success, "ws2 open after expiry must thaw pg1: {w:?}");
    });

    // Verify BEFORE releasing `child1` that `ws2`'s expiry open itself wrote the `aborted`
    // tombstone on `pg2` for `frozen_move_id` and cleared both freeze marks on `pg1`.
    let pg2_tombstone_before_release = pg2
        .run_sql_socket(
            pg2.superuser(),
            pg2.database(),
            &format!("SELECT state FROM umbel_meta.moves WHERE move_id = '{frozen_move_id}';"),
        )
        .expect("query pg2 tombstone before release");
    assert_eq!(
        pg2_tombstone_before_release.trim(),
        "aborted",
        "ws2 expiry open must commit aborted tombstone for `{frozen_move_id}` before child1 resumes"
    );
    let pg1_clear_before_release = pg1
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
        .unwrap();
    assert_eq!(
        pg1_clear_before_release.trim(),
        "t",
        "ws2 expiry thaw must clear freeze marks in both head and umbel_meta.spaces before child1 resumes"
    );

    assert!(
        child1.try_wait().expect("poll paused ws1 mover").is_none(),
        "paused ws1 mover exited before release"
    );
    std::fs::write(&go1, b"go\n").expect("release ws1 mover");
    let out1 = child1.wait_with_output().expect("wait ws1 mover");
    let json1: Value = serde_json::from_slice(&out1.stdout).expect("parse ws1 mover json");
    assert!(
        !out1.status.success()
            && json1["success"] == json!(false)
            && json1["error"]["code"] == json!("STORE_BUSY"),
        "paused mover must fail with structured STORE_BUSY against expiry tombstone: {json1}"
    );
    let pg2_state_after_release = pg2
        .run_sql_socket(
            pg2.superuser(),
            pg2.database(),
            &format!("SELECT state FROM umbel_meta.moves WHERE move_id = '{frozen_move_id}';"),
        )
        .unwrap();
    assert_eq!(
        pg2_state_after_release.trim(),
        "aborted",
        "expiry tombstone must remain aborted after paused mover fails"
    );

    // B. `#101`: Doctor `FrozenTargetingUs` before AND after expiry after `move-after-freeze`!
    write_toml(ws1.path(), &render_move_toml(&opts_cli("pg1", 5)));
    let _ = spawn_umbel_crash(
        ws1.path(),
        &["store", "move", "main", "--to", "pg2"],
        "move-after-freeze",
        Some(T0 + 500_000),
        &secrets,
    );
    write_toml(ws1.path(), &render_move_toml(&opts_cli("pg2", 5)));
    let chk_pre = doctor_moves_check(ws1.path(), Some(T0 + 510_000));
    assert_eq!(chk_pre["status"], json!("fail"));
    assert!(
        chk_pre["message"]
            .as_str()
            .unwrap_or("")
            .contains("frozen for move"),
        "expected FrozenTargetingUs fail message: {chk_pre}"
    );
    // Past max_freeze_minutes: doctor MUST auto-abort and thaw `pg1`!
    let chk_exp = doctor_moves_check(ws1.path(), Some(T0 + 900_000));
    assert_eq!(chk_exp["status"], json!("fail"));
    assert!(
        chk_exp["message"]
            .as_str()
            .unwrap_or("")
            .contains("was aborted"),
        "expected doctor FrozenTargetingUs auto-abort message: {chk_exp}"
    );
    let pg1_thawed_by_doc = pg1
        .run_sql_socket(
            pg1.superuser(),
            pg1.database(),
            &format!(
                "SELECT frozen_move_id IS NULL FROM {}.head WHERE id = 1;",
                schema_main.as_str()
            ),
        )
        .unwrap();
    assert_eq!(
        pg1_thawed_by_doc.trim(),
        "t",
        "doctor must thaw expired FrozenTargetingUs source"
    );

    // C. `#89`/`#101`: Target open on an expired `verified` move auto-aborts instead of switching!
    write_toml(ws1.path(), &render_move_toml(&opts_cli("pg1", 5)));
    let (mv_out, mv_json) = run_umbel_json_at(
        ws1.path(),
        &["store", "move", "main", "--to", "pg2"],
        Some(T0 + 1_000_000),
    );
    assert!(mv_out.status.success() && mv_json["data"]["state"] == json!("verified"));
    let exp_move_id = mv_json["data"]["moveId"].as_str().unwrap().to_owned();

    write_toml(ws1.path(), &render_move_toml(&opts_probes("pg2", 5)));
    rt.block_on(async {
        let host = seal_probes_at(ws1.path(), T0 + 1_400_000);
        let r = call(
            &host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
        )
        .await;
        assert!(
            !r.success,
            "expired verified target open must auto-abort rather than switch"
        );
        assert_eq!(r.error.as_ref().unwrap().code, "SPACE_BACKEND_UNSYNCED");
    });
    let exp_target_state = pg2
        .run_sql_socket(
            pg2.superuser(),
            pg2.database(),
            &format!(
                "SELECT (SELECT state FROM umbel_meta.moves WHERE move_id = '{exp_move_id}') || '|' || \
                 (SELECT retired_complete::text FROM {}.head WHERE id = 1);",
                schema_main.as_str()
            ),
        )
        .unwrap();
    assert_eq!(
        exp_target_state.trim(),
        "aborted|true",
        "expired verified target open must mark aborted + retired_complete=true"
    );

    // D. `#82`: Orphan `verified` target recovery via `store-move-abort`:
    write_toml(ws1.path(), &render_move_toml(&opts_cli("pg1", 60)));
    let (mv2_out, mv2_json) = run_umbel_json_at(
        ws1.path(),
        &["store", "move", "main", "--to", "pg2"],
        Some(T0 + 1_500_000),
    );
    assert!(mv2_out.status.success() && mv2_json["data"]["state"] == json!("verified"));
    let orphan_id = mv2_json["data"]["moveId"].as_str().unwrap().to_owned();
    // Simulate a thawed source alongside an orphaned `verified` target on `pg2`.
    pg1.run_sql_socket(
        pg1.superuser(),
        pg1.database(),
        &format!(
            "UPDATE {}.head SET frozen_move_id = NULL, frozen_target = NULL, frozen_at = NULL WHERE id = 1;",
            schema_main.as_str()
        ),
    )
    .expect("clear pg1 freeze");
    let (orph_ab_out, orph_ab_json) = run_umbel_json_at(
        ws1.path(),
        &["store", "move-abort", "main"],
        Some(T0 + 1_505_000),
    );
    assert!(
        orph_ab_out.status.success()
            && orph_ab_json["data"]["state"] == json!("aborted")
            && orph_ab_json["data"]["moveId"] == json!(orphan_id)
            && orph_ab_json["data"]["targetRetired"] == json!(true),
        "store-move-abort must recover orphaned verified target: {orph_ab_json}"
    );

    // E. `#95`: `Switched` recovery refuses to retire frozen source when target head is replaced!
    let (mv3_out, mv3_json) = run_umbel_json_at(
        ws1.path(),
        &["store", "move", "main", "--to", "pg2"],
        Some(T0 + 1_600_000),
    );
    assert!(mv3_out.status.success() && mv3_json["data"]["state"] == json!("verified"));
    write_toml(ws1.path(), &render_move_toml(&opts_cli("pg2", 60)));
    let _ = spawn_umbel_crash(
        ws1.path(),
        &["call", "store-show", "space=main"],
        "move-after-switched",
        Some(T0 + 1_605_000),
        &secrets,
    );
    // Replace `pg2`'s `head.store_id` with an unrelated store id (leaving `umbel_meta.moves` = `switched`!).
    pg2.run_sql_socket(
        pg2.superuser(),
        pg2.database(),
        &format!(
            "UPDATE {}.head SET store_id = 'unrelated-replaced-target-id' WHERE id = 1;",
            schema_main.as_str()
        ),
    )
    .expect("replace pg2 store_id");

    // Target open, source open, AND post-switch abort MUST all fail with `STORE_CORRUPT` and NOT
    // retire `pg1` or destroy `pg1`'s epoch keys!
    write_toml(ws1.path(), &render_move_toml(&opts_probes("pg2", 60)));
    rt.block_on(async {
        let host = seal_probes_at(ws1.path(), T0 + 1_610_000);
        let r = call(
            &host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
        )
        .await;
        assert!(!r.success);
        assert_eq!(r.error.as_ref().unwrap().code, "STORE_CORRUPT");
    });
    write_toml(ws1.path(), &render_move_toml(&opts_cli("pg1", 60)));
    let (ab3_out, ab3_json) = run_umbel_json_at(
        ws1.path(),
        &["store", "move-abort", "main"],
        Some(T0 + 1_615_000),
    );
    assert!(!ab3_out.status.success() && ab3_json["error"]["code"] == json!("STORE_CORRUPT"));
    let pg1_unretired = pg1
        .run_sql_socket(
            pg1.superuser(),
            pg1.database(),
            &format!(
                "SELECT retired_move_id IS NULL FROM {}.head WHERE id = 1;",
                schema_main.as_str()
            ),
        )
        .unwrap();
    assert_eq!(
        pg1_unretired.trim(),
        "t",
        "frozen source pg1 must remain unretired when switched target store_id was replaced"
    );
    assert!(
        files_kr
            .load_epoch_key("pg1", schema_main.as_str(), 1)
            .is_ok(),
        "pg1 epoch 1 key must remain intact when switched target store_id disagrees"
    );
}

/// 1. `#98`: An already-open embedded `TantivyIndex` returns `StoreError::Retired` on `applied()`,
///    `indexed_docs()`, `search()`, and `chunks()` immediately after `move.json` transitions to
///    `retiring` (before `store/` or index files are removed) and before any fresh host runs.
/// 2. `#99`: Checked embedded retirement on a memory-only directory fails closed (`StoreError::Busy`)
///    when `expected_store_id` disagrees, keeping `memory.sqlite3` and `memory.keys` intact.
/// 3. `#100`: Empty-target scan (both ordinary open AND `workspace-doctor`) refuses:
///    (a) premature config switch from populated unmoved embedded space to empty `pg1`, and
///    (b) an empty recreated `pg1` schema after a completed `embedded -> pg1` move.
#[test]
fn embedded_retained_index_at_db_mark_memory_only_checked_retire_and_empty_target_conflicts() {
    let opts = umbel_store_embedded::StoreOptions {
        lock_timeout_ms: 5_000,
    };
    let reader = ReaderFilter::tokens(vec!["space".to_owned()]).expect("reader");

    // 1. `#98`: Open `SqliteStore` + `TantivyIndex`, index a doc, write D240 `retiring`
    //    `move.json`, then call all 4 read methods on the RETAINED `TantivyIndex`!
    {
        let dir = tempfile::tempdir().expect("index retire dir");
        let verifier = test_move_record_verifier();
        let _sqlite = umbel_store_embedded::SqliteStore::open(dir.path(), "main", opts)
            .expect("open sqlite")
            .with_move_record_verifier(verifier.clone());
        let index = umbel_store_embedded::TantivyIndex::open(dir.path(), "main", opts)
            .expect("open tantivy")
            .with_move_record_verifier(verifier);
        let mut w = index.writer().expect("index writer");
        w.replace(
            &"notes/hello".to_owned(),
            vec![umbel_store::conformance::samples::chunk(
                "notes/hello",
                0,
                "Hello",
                "retained index handle body",
                &["space"],
            )],
        )
        .expect("stage chunk");
        w.commit(1).expect("commit index");
        assert_eq!(index.applied().expect("applied before retire"), 1);

        // Simulate D240 `retire-mark`: write `move.json` with `state = "retiring"`
        // WITHOUT removing `store/` or index files!
        let db_path = dir.path().join("store/store.sqlite3");
        let live_sid: String = rusqlite::Connection::open(&db_path)
            .expect("open store.sqlite3")
            .query_row("SELECT value FROM meta WHERE key = 'store_id'", [], |r| {
                r.get(0)
            })
            .expect("read live store_id");
        let move_rec_json = format!(
            r#"{{"id":"mv-db-mark-only","space":"main","state":"switched","from":{{"backend":"embedded","storeId":"{live_sid}"}},"to":{{"backend":"pg1","storeId":"mv:mv-db-mark-only:pg"}}}}"#
        );
        let retired_rec = json!({
            "version": 1,
            "state": "retiring",
            "moveId": "mv-db-mark-only",
            "storeId": live_sid,
            "targetBackend": "pg1",
            "retiredAt": "2026-12-01T12:00:00.000Z",
            "aborted": false,
            "moveRecord": move_rec_json
        });
        std::fs::write(
            dir.path().join("move.json"),
            serde_json::to_vec_pretty(&retired_rec).unwrap(),
        )
        .expect("write retiring move.json");

        assert!(matches!(index.applied(), Err(StoreError::Retired { .. })));
        assert!(matches!(
            index.indexed_docs(&reader),
            Err(StoreError::Retired { .. })
        ));
        assert!(matches!(
            index.chunks("notes/hello", &reader),
            Err(StoreError::Retired { .. })
        ));
        let q = IndexQuery {
            text: "retained".to_owned(),
            filters: IndexFilters::default(),
            limit: 10,
        };
        assert!(matches!(
            index.search(&q, &reader),
            Err(StoreError::Retired { .. })
        ));
    }

    // 2. `#99`: Memory-only directory checked retirement fails closed on wrong `expected_store_id`,
    //    preserving `memory.sqlite3` and `memory.keys`!
    {
        let dir = tempfile::tempdir().expect("mem only dir");
        let mem = umbel_store_embedded::SqliteMemoryStore::open(dir.path(), "main", opts)
            .expect("open memory");
        let mut entry = umbel_store::conformance::samples::memory_entry(
            1,
            "human:ada",
            &["space"],
            "mem-only-subject",
            "memory-only data must survive mismatched retire",
        );
        entry.scope.space = "main".to_owned();
        entry.envelope.space = "main".to_owned();
        entry.class = MemoryClass::Semantic;
        umbel_store::conformance::samples::agree(&mut entry);
        let receipt = mem
            .write(umbel_store::conformance::samples::memory_batch(
                T0,
                vec![entry],
            ))
            .expect("write mem");
        let mem_id = receipt.entries[0].id.clone();
        assert!(!dir.path().join("store/store.sqlite3").exists());
        assert!(dir.path().join("store/memory.sqlite3").is_file());
        assert!(dir.path().join("store/memory.keys").is_file());

        let verifier = test_move_record_verifier();
        let err = umbel_store_embedded::retire_embedded_space_dir_with_record(
            dir.path(),
            "main",
            RetiredMark {
                move_id: "mv-wrong-mem-only".to_owned(),
                target_backend: "pg1".to_owned(),
                retired_at: "2026-12-01T12:00:00.000Z".to_owned(),
                completed: false,
            },
            Some("completely-different-store-id"),
            false,
            Some(r#"{"id":"mv-wrong-mem-only","space":"main","state":"switched","to":{"backend":"pg1","storeId":"mv:mv-wrong-mem-only:pg"}}"#),
            opts,
            None,
            Some(&verifier),
        )
        .expect_err("mismatched store_id must fail closed on memory-only dir");
        assert!(
            matches!(err, StoreError::Busy),
            "expected Busy, got {err:?}"
        );
        assert!(dir.path().join("store/memory.keys").is_file());
        let got = mem
            .get(
                &mem_id,
                umbel_store::memory::AsOf::at(T0),
                ReadFlags::at(T0),
                &ReaderFilter::tokens(vec!["space".to_owned(), "principal:human:ada".to_owned()])
                    .unwrap(),
            )
            .expect("get after refused retire");
        assert!(got.is_some(), "memory-only record must remain readable");
    }

    // 3. `#100`: Empty-target scan conflicts (premature switch from populated unmoved embedded AND
    //    lost/recreated empty PG destination after completed `embedded -> pg1` move).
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

    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0);
        let _ = seed_rich_space(&host, "main").await;
    });

    // (a) Premature config switch from populated unmoved `embedded` to empty `pg1`:
    //     provision `pg1` empty schema first, then point `umbel.toml` at `pg1` WITHOUT running
    //     `store-move`!
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
    let (init_pg1, init_pg1_j) =
        run_umbel_json_at(ws.path(), &["call", "store-init"], Some(T0 + 1_000));
    assert!(
        init_pg1.status.success(),
        "store init pg1 failed: {init_pg1_j}"
    );

    write_toml(ws.path(), &render_move_toml(&opts_probes("pg1")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 2_000);
        let r = call(
            &host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
        )
        .await;
        assert!(!r.success, "premature switch to empty pg1 must be refused");
        assert_eq!(r.error.as_ref().unwrap().code, "SPACE_BACKEND_UNSYNCED");
    });
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
    let chk1 = doctor_moves_check(ws.path(), Some(T0 + 2_500));
    assert_eq!(chk1["status"], json!("fail"));
    assert!(
        chk1["message"].as_str().unwrap_or("").contains("live data"),
        "expected doctor fail naming live data on embedded: {chk1}"
    );

    // (b) Now complete `embedded -> pg1` cleanly, then wipe & recreate `pg1`'s schema empty
    //     (losing `umbel_meta.moves` while embedded `move.json` still names `pg1`)!
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (mv_out, mv_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0 + 3_000),
    );
    assert!(mv_out.status.success() && mv_json["data"]["state"] == json!("verified"));
    write_toml(ws.path(), &render_move_toml(&opts_probes("pg1")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 4_000);
        let r = call(
            &host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
        )
        .await;
        assert!(r.success, "switch to pg1 failed: {r:?}");
    });

    // Wipe `pg1`'s space schema & `umbel_meta.moves`, then re-run `store-init pg1` to recreate an
    // empty schema with NO move record while embedded `move.json` still names `pg1`!
    let files_kr = FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open keyring");
    let naming = files_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("naming");
    let schema_main = SchemaName::for_space(&naming, "main");
    pg1.run_sql_socket(
        pg1.superuser(),
        pg1.database(),
        &format!(
            "DROP SCHEMA {} CASCADE; DELETE FROM umbel_meta.moves; DELETE FROM umbel_meta.spaces WHERE schema_name = '{}';",
            schema_main.as_str(),
            schema_main.as_str()
        ),
    )
    .expect("wipe pg1 schema and moves");
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
    let (reinit, reinit_j) =
        run_umbel_json_at(ws.path(), &["call", "store-init"], Some(T0 + 5_000));
    assert!(
        reinit.status.success(),
        "reinit empty pg1 failed: {reinit_j}"
    );

    write_toml(ws.path(), &render_move_toml(&opts_probes("pg1")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 6_000);
        let r = call(
            &host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
        )
        .await;
        assert!(
            !r.success,
            "lost/recreated empty pg1 destination must be refused"
        );
        assert_eq!(r.error.as_ref().unwrap().code, "SPACE_BACKEND_UNSYNCED");
    });
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
    let chk2 = doctor_moves_check(ws.path(), Some(T0 + 6_500));
    assert_eq!(chk2["status"], json!("fail"));
    assert!(
        chk2["message"]
            .as_str()
            .unwrap_or("")
            .contains("missing its move record"),
        "expected doctor fail naming missing move record: {chk2}"
    );
}

/// End-to-end multi-hop (`embedded -> pg1 -> pg2 -> embedded`) verification of:
/// - `#103`: empty standalone `record_kinds` declaration surviving every hop with identical `lane_state`
/// - `#104`: active two-person `memory_erase_requests` & dry runs created BEFORE move surviving
///   `embedded -> pg1` AND `pg1 -> pg2` so the second approver can complete the erasure AFTER switch
/// - `#93`: large fixture (>65 documents, >65 distinct graph origins, >65 records, non-ASCII and
///   mixed-case IDs, and shared record IDs across kinds) preserving identical content digests across
///   `embedded -> pg1 -> pg2 -> embedded`!
#[test]
fn move_preserves_empty_kinds_active_erase_requests_and_large_roundtrip_parity() {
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
    init_and_certify_backends(ws.path(), &opts_cli("embedded"), &["pg1", "pg2"], &secrets);

    let store_opts = umbel_store_embedded::StoreOptions {
        lock_timeout_ms: 5_000,
    };
    let emb_dir = ws.path().join("state/spaces/main");

    // Seed large fixture directly on `embedded` (>65 docs, >65 graph origins, >65 records,
    // non-ASCII + mixed-case IDs, shared ID across kinds, empty declared `record_kinds`, and a
    // live memory record + unexpired dry run + two-person erase request).
    let empty_decl = RecordDecl {
        kind: "empty-standing".to_owned(),
        standing: true,
        text: vec![Pointer::parse("/headline").unwrap()],
        keys: Vec::new(),
        matched: None,
    };
    let modified_decl = RecordDecl {
        kind: "empty-standing".to_owned(),
        standing: true,
        text: vec![Pointer::parse("/changed").unwrap()],
        keys: Vec::new(),
        matched: None,
    };
    let (pre_move_digest, bob_mem_id, erase_req_id, erase_plan_hash) = {
        let backend =
            umbel_store_embedded::EmbeddedBackend::new(ws.path().join("state/spaces"), store_opts);
        let opened = backend
            .open_space_in(&emb_dir, "main")
            .expect("open embedded space");
        let make_env = |trace: &str| {
            let mut e = umbel_store::conformance::samples::envelope(
                &["space"],
                trace,
                "2026-12-01T10:00:00.000Z",
            );
            e.space = "main".to_owned();
            e.principal = Some("human:ada".to_owned());
            e
        };
        let mut last_rev = 0u64;
        let special_docs = [
            "notes/MixedCase-Alpha",
            "notes/café-Ümlaut-Doc",
            "docs/z-last-99",
        ];
        let mut graph_entries = Vec::new();
        for i in 0..68u32 {
            let doc_id = if (i as usize) < special_docs.len() {
                special_docs[i as usize].to_owned()
            } else {
                format!("notes/doc-{i:03}")
            };
            let mut doc = umbel_store::conformance::samples::document(
                &doc_id,
                &["space"],
                &format!("Body for {doc_id} #{i}"),
                &format!("d-{i}"),
            );
            doc.space = "main".to_owned();
            doc.envelope = make_env(&format!("d-{i}"));
            last_rev = opened
                .handle
                .documents
                .put_document(doc, Expect::Absent)
                .expect("put doc")
                .rev;
            graph_entries.push((
                doc_id.clone(),
                Some(DocGraph {
                    nodes: vec![Node {
                        id: format!("orig-node-{i:03}"),
                        kind: "entity".to_owned(),
                        label: format!("Origin {i}"),
                    }],
                    edges: vec![Edge {
                        from: format!("orig-node-{i:03}"),
                        to: format!("orig-node-{:03}", (i + 1) % 68),
                        kind: "ref".to_owned(),
                        weight: 1,
                    }],
                }),
            ));
        }
        opened
            .handle
            .graph
            .apply(
                GraphBatch {
                    entries: graph_entries,
                },
                last_rev,
            )
            .expect("apply 68 graph origins");

        for i in 0..68u32 {
            opened
                .handle
                .documents
                .put_record(
                    &format!("ns{}", i % 8),
                    &format!("kind{:02}", i / 8),
                    if i < 16 {
                        "shared-rec-id"
                    } else {
                        "item-Rec-Mixed"
                    },
                    json!({ "seq": i, "label": format!("café-{i}") }),
                    make_env(&format!("r-{i}")),
                    Expect::Any,
                )
                .expect("put record");
        }
        opened
            .handle
            .documents
            .reindex_records("ideas", &empty_decl, &|_| Vec::new(), None, false)
            .expect("reindex empty_standing");

        let mut bob_entry = umbel_store::conformance::samples::memory_entry(
            1,
            "human:bob",
            &["space"],
            "bob-secret",
            "must be erasable via pre-move two-person request after switch",
        );
        bob_entry.scope.space = "main".to_owned();
        bob_entry.envelope.space = "main".to_owned();
        bob_entry.class = MemoryClass::Semantic;
        umbel_store::conformance::samples::agree(&mut bob_entry);
        let receipt = opened
            .handle
            .memory
            .write(umbel_store::conformance::samples::memory_batch(
                T0,
                vec![bob_entry],
            ))
            .expect("write bob memory");
        let bob_id = receipt.entries[0].id.clone();

        let targets = opened
            .handle
            .memory
            .erase_targets(&["human:bob".to_owned()], None)
            .expect("erase_targets");
        let plan = erase_plan(&targets);
        opened
            .handle
            .memory
            .erase_dry_run_record(EraseDryRun {
                eraser: "human:approver-1".to_owned(),
                target: "human:bob".to_owned(),
                plan: plan.clone(),
                at: T0 + 100,
                expires_at: T0 + 3_600_000,
            })
            .expect("record dry run");
        let req_id = "x-0123456789abcdef0123".to_owned();
        opened
            .handle
            .memory
            .erase_request_create(
                EraseRequest {
                    id: req_id.clone(),
                    target: "human:bob".to_owned(),
                    plan: plan.clone(),
                    first: "human:approver-1".to_owned(),
                    at: T0 + 200,
                    expires_at: T0 + 3_600_000,
                },
                T0 + 200,
            )
            .expect("record erase request");

        let d = opened.admin.digest().expect("embedded digest").content;
        (d, bob_id, req_id, plan)
    };

    // Hop 1: `embedded -> pg1` -> switch!
    let (mv1, mv1_j) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0 + 1_000),
    );
    assert!(mv1.status.success() && mv1_j["data"]["state"] == json!("verified"));
    assert_eq!(
        mv1_j["data"]["digest"].as_str(),
        Some(pre_move_digest.as_str()),
        "hop 1 digest mismatch"
    );
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
    let (show1, _) = run_umbel_json_at(
        ws.path(),
        &["call", "store-show", "space=main"],
        Some(T0 + 2_000),
    );
    assert!(show1.status.success(), "switch to pg1 failed");

    // Hop 2: `pg1 -> pg2` -> switch!
    let (mv2, mv2_j) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg2"],
        Some(T0 + 3_000),
    );
    assert!(mv2.status.success() && mv2_j["data"]["state"] == json!("verified"));
    assert_eq!(
        mv2_j["data"]["digest"].as_str(),
        Some(pre_move_digest.as_str()),
        "hop 2 digest mismatch"
    );
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg2")));
    let (show2, _) = run_umbel_json_at(
        ws.path(),
        &["call", "store-show", "space=main"],
        Some(T0 + 4_000),
    );
    assert!(show2.status.success(), "switch to pg2 failed");

    // Hop 3: `pg2 -> embedded` -> switch!
    let (mv3, mv3_j) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "embedded"],
        Some(T0 + 5_000),
    );
    assert!(mv3.status.success() && mv3_j["data"]["state"] == json!("verified"));
    assert_eq!(
        mv3_j["data"]["digest"].as_str(),
        Some(pre_move_digest.as_str()),
        "hop 3 digest mismatch"
    );
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (show3, _) = run_umbel_json_at(
        ws.path(),
        &["call", "store-show", "space=main"],
        Some(T0 + 6_000),
    );
    assert!(show3.status.success(), "switch back to embedded failed");

    // Verify AFTER ALL 3 HOPS (`embedded -> pg1 -> pg2 -> embedded`):
    // 1. Exact digest match,
    // 2. Empty `record_kinds` preserves `Ready` for `empty_decl` and `Stale` for `modified_decl`,
    // 3. Second approver can complete the pre-move two-person `memory-erase` using `erase_req_id`!
    let backend =
        umbel_store_embedded::EmbeddedBackend::new(ws.path().join("state/spaces"), store_opts)
            .with_move_record_verifier(test_move_record_verifier());
    let final_space = backend
        .open_space_in(&emb_dir, "main")
        .expect("open final embedded space");
    assert_eq!(
        final_space.admin.digest().expect("final digest").content,
        pre_move_digest
    );
    assert_eq!(
        final_space
            .handle
            .documents
            .lane_state("ideas", &empty_decl)
            .expect("final lane_state"),
        LaneState::Ready
    );
    assert_eq!(
        final_space
            .handle
            .documents
            .lane_state("ideas", &modified_decl)
            .expect("final modified lane_state"),
        LaneState::Stale
    );
    // Verify the dry run survived all 3 hops AND the pre-move erase request completes!
    assert!(
        final_space
            .handle
            .memory
            .erase_dry_run(
                "human:approver-1",
                "human:bob",
                &erase_plan_hash,
                T0 + 9_000,
                true,
            )
            .expect("take dry run after 3 hops"),
        "pre-move erase dry run must survive embedded -> pg1 -> pg2 -> embedded"
    );
    let outcome = final_space
        .handle
        .memory
        .erase(Erase {
            owners: vec!["human:bob".to_owned()],
            ids: None,
            plan: erase_plan_hash,
            request: Some(erase_req_id),
            at: T0 + 10_000,
            trace_id: Some("erase-after-3-hops".to_owned()),
        })
        .expect("pre-move two-person erase request must succeed after 3 backend moves!");
    match outcome {
        EraseOutcome::Erased(rec) => {
            assert_eq!(rec.erased, 1);
            assert!(
                final_space
                    .handle
                    .memory
                    .get(
                        &bob_mem_id,
                        umbel_store::memory::AsOf::at(T0 + 10_000),
                        ReadFlags::at(T0 + 10_000),
                        &ReaderFilter::tokens(vec![
                            "space".to_owned(),
                            "principal:human:bob".to_owned()
                        ])
                        .unwrap()
                    )
                    .expect("get bob after erase")
                    .is_none()
            );
        }
        other => panic!("expected EraseOutcome::Erased, got {other:?}"),
    }
}
