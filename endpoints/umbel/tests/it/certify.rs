//! Integration tests for `store-init`, `store-certify`, certification enforcement (`mac`,
//! `STORE_BACKEND_UNCERTIFIED`, D235 `Space` vs `Full` scope), operator-only `workspace-show` and
//! `store-show` backend/horizon fields, and exposure boundaries (phase 6 step 5, #3312).

use std::path::Path;

use afd::{Actor, ActorKind, CommandInterface, CommandResult};
use serde_json::{Value, json};
use umbel::plugins::sdk;
use umbel::{Host, HostBuilder};
use umbel_testkit_pg::PgCluster;

use crate::backends_pg::{
    PgTomlOptions, assert_no_secrets_leaked, collect_secrets, find_check, pg_keyring_fingerprint,
    render_pg_toml, run_umbel_json, run_with_isolated_softhsm, seed_pg_scratch_epochs,
    seed_signed_certification, write_workspace,
};
use crate::support::store::StoreProbe;
use crate::support::{self, Scripted};

const SP_PLUGIN_TOML: &str = r#"[spaces.main.collections.notes]
root = "spaces/main/notes"

[spaces.local.collections.notes]
root = "spaces/local/notes"

[plugins]
enabled = ["sp"]

[plugins.sp]
source = "compiled:sp"

[plugins.sp.grants.content_write]
allow = ["main/*", "local/*"]
[plugins.sp.grants.documents_write]
allow = ["main/*", "local/*"]
[plugins.sp.grants.records_write]
allow = ["main", "local"]
[plugins.sp.grants.index_write]
allow = ["main", "local"]
[plugins.sp.grants.graph_write]
allow = ["main", "local"]
"#;

fn host_with_probe(dir: &Path) -> Host {
    HostBuilder::open(dir)
        .expect("open workspace")
        .with_compiled(sdk(StoreProbe::new()))
        .seal()
        .expect("seal host")
}

async fn cli_probe(dir: &Path, args: &[&str]) -> support::Run {
    support::cli_with(dir, args, Scripted::no_terminal(), |b| {
        b.with_compiled(sdk(StoreProbe::new()))
    })
    .await
}

async fn call_as(
    host: &Host,
    actor: Actor,
    interface: Option<CommandInterface>,
    cmd: &str,
    input: Value,
) -> CommandResult<Value> {
    let mut ctx = host.context(actor);
    if let Some(iface) = interface {
        ctx = ctx.with_interface(iface);
    }
    host.registry().execute(cmd, input, Some(ctx)).await
}

/// Full end-to-end PostgreSQL + SoftHSM certification test:
/// - `store-init` and `store-certify` CLI-only, operator-only exposure (`COMMAND_NOT_EXPOSED`),
///   including refusal of a posing library caller without the host's sealed CLI mark,
/// - `store-init` idempotence and secret hygiene,
/// - uncertified refusal (`STORE_BACKEND_UNCERTIFIED`: operator details vs non-operator redaction,
///   and uniform `SPACE_NOT_READABLE` for hosted non-readers), while embedded spaces stay usable,
/// - `store-certify` spawning `umbel store certify --child` (38 full groups: 30 space + 8 state,
///   269 cases, 0 skips), scratch schema cleanup, and secret hygiene,
/// - end-to-end reads/writes on certified PG space + embedded space in one workspace,
/// - operator-only backend, certification, epoch, and honest erasure horizon fields in
///   `workspace-show` and `store-show` (hidden from non-operators),
/// - D235 scope enforcement: valid `Space`-scope report satisfies spaces and is REFUSED where
///   `Full` scope is required (`deployment.state = "pg"`),
/// - tampered `mac` and tampered `report_json` refused with `STORE_CORRUPT` and explicit MAC
///   failure in `backends.certified`.
#[test]
fn store_init_certify_scope_tamper_and_exposure_end_to_end() {
    run_with_isolated_softhsm(
        "certify::store_init_certify_scope_tamper_and_exposure_end_to_end",
        |hsm| {
            let [content, keyring] = PgCluster::start_many().expect("start PostgreSQL clusters");
            let secrets = collect_secrets(&content, Some(&keyring), Some(&hsm));

            let cli_toml = render_pg_toml(&PgTomlOptions {
                content: &content,
                pg_keyring: Some((&keyring, &hsm)),
                deletion_delay_days: 7,
                rotate_hours: Some(24),
                recovery_days: Some(30),
                deployment_state: None,
                extra_toml: "",
            });
            let probe_toml = render_pg_toml(&PgTomlOptions {
                content: &content,
                pg_keyring: Some((&keyring, &hsm)),
                deletion_delay_days: 7,
                rotate_hours: Some(24),
                recovery_days: Some(30),
                deployment_state: None,
                extra_toml: SP_PLUGIN_TOML,
            });
            let ws_cli = write_workspace(&cli_toml);
            let ws = write_workspace(&probe_toml);
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("tokio runtime");

            // 1. Exposure checks: CLI-only, operator-only (MCP, Library, and posing Library all
            // refused with `COMMAND_NOT_EXPOSED`).
            {
                let host = host_with_probe(ws.path());
                for (name, sample_input) in [
                    ("store-init", json!({})),
                    ("store-certify", json!({"backend": "pg"})),
                    ("store-move", json!({"state": true, "to": "pg"})),
                    ("store-move-abort", json!({"state": true})),
                    ("store-rebind", json!({"state": true})),
                ] {
                    let def = host
                        .registry()
                        .get(name)
                        .unwrap_or_else(|| panic!("{name} must be registered"));
                    assert!(def.expose.cli, "{name} must be exposed on CLI");
                    assert!(!def.expose.mcp, "{name} must not be exposed on MCP");
                    assert!(!def.expose.agent, "{name} must not be exposed to agents");

                    let mcp_res = rt.block_on(call_as(
                        &host,
                        Actor::new(ActorKind::Agent).with_id("a"),
                        Some(CommandInterface::Mcp),
                        name,
                        sample_input.clone(),
                    ));
                    assert!(!mcp_res.success, "{name} over MCP must fail");
                    assert_eq!(
                        mcp_res.error.as_ref().unwrap().code,
                        "COMMAND_NOT_EXPOSED",
                        "{mcp_res:?}"
                    );
                    assert!(
                        mcp_res.error.as_ref().unwrap().suggestion.is_some(),
                        "{name} error must carry a suggestion"
                    );

                    // Even a library caller posing with CLI interface + process transport lacks the
                    // host's sealed CLI mark and must be refused with `COMMAND_NOT_EXPOSED`.
                    let mut posing = host
                        .context(Actor::new(ActorKind::Human).with_id("local"))
                        .with_interface(CommandInterface::Cli);
                    let mut principal = posing.extra["dev.umbel/principal"].clone();
                    principal["transport"] = json!("cli");
                    principal["authentication"] = json!("process");
                    posing
                        .extra
                        .insert("dev.umbel/principal".to_owned(), principal);
                    let lib_res =
                        rt.block_on(host.registry().execute(name, sample_input, Some(posing)));
                    assert!(
                        !lib_res.success,
                        "{name} for posing library caller must fail"
                    );
                    assert_eq!(
                        lib_res.error.as_ref().unwrap().code,
                        "COMMAND_NOT_EXPOSED",
                        "{lib_res:?}"
                    );
                }
            }

            // 2. `store-init` via real `umbel` binary: succeeds, idempotent, zero leaked secrets.
            let (init_out, init_json) = run_umbel_json(ws_cli.path(), &["call", "store-init"]);
            assert_no_secrets_leaked(&init_out, &secrets);
            assert!(
                init_out.status.success() && init_json["success"] == json!(true),
                "store-init failed: {init_json}"
            );
            assert_eq!(init_json["data"]["keyring"]["kind"], json!("postgres"));
            assert_eq!(init_json["data"]["backends"][0]["id"], json!("pg"));

            // Second call is idempotent.
            let (init2_out, init2_json) = run_umbel_json(ws_cli.path(), &["call", "store-init"]);
            assert_no_secrets_leaked(&init2_out, &secrets);
            assert!(
                init2_out.status.success() && init2_json["success"] == json!(true),
                "second store-init must be idempotent: {init2_json}"
            );
            assert!(
                !ws_cli.path().join("state/keys").exists(),
                "store-init must not create state/keys/ in a fresh PostgreSQL workspace"
            );
            assert!(
                !ws_cli.path().join("state/spaces").exists(),
                "store-init must not create state/spaces/ in a fresh PostgreSQL workspace"
            );

            // 3. Uncertified backend refusal BEFORE `store-certify`.
            {
                let host = host_with_probe(ws.path());

                // Startup check refuses uncertified backend with STORE_BACKEND_UNCERTIFIED.
                let start_err = host
                    .check_backends_at_start()
                    .expect_err("uncertified backend must fail startup check");
                assert_eq!(start_err.code(), "STORE_BACKEND_UNCERTIFIED");

                // Operator CLI call to space `main` fails with STORE_BACKEND_UNCERTIFIED + operator details.
                let op_run = rt.block_on(cli_probe(
                    ws.path(),
                    &["call", "sp-read", "space=main", "op=doc-list"],
                ));
                assert_ne!(
                    op_run.code, 0,
                    "uncertified PG space must refuse operator call"
                );
                let op_err = op_run.json();
                assert_eq!(
                    op_err["error"]["code"],
                    json!("STORE_BACKEND_UNCERTIFIED"),
                    "{op_err}"
                );
                assert!(op_err["error"]["suggestion"].is_string());
                assert_eq!(op_err["error"]["details"]["backend"], json!("pg"));
                assert_eq!(
                    op_err["error"]["details"]["command"],
                    json!("store-certify")
                );

                // Non-operator with read access fails with STORE_BACKEND_UNCERTIFIED, NO details, NO backend name.
                let agent_err = rt.block_on(call_as(
                    &host,
                    Actor::new(ActorKind::Agent).with_id("reader-bot"),
                    Some(CommandInterface::Mcp),
                    "sp-read",
                    json!({"space": "main", "op": "doc-list"}),
                ));
                assert!(
                    !agent_err.success,
                    "uncertified PG space must refuse non-operator call"
                );
                let err = agent_err.error.as_ref().unwrap();
                assert_eq!(err.code, "STORE_BACKEND_UNCERTIFIED", "{agent_err:?}");
                assert!(
                    err.details.is_none(),
                    "non-operator must not receive backend details: {err:?}"
                );
                assert!(
                    !err.message.contains("`pg`"),
                    "non-operator error message must not name backend id: {}",
                    err.message
                );

                // Non-operator library call (`Host::context()`, interface = None) to `store-show`
                // and `store-check` on an UNCERTIFIED readable space MUST return
                // `COMMAND_NOT_EXPOSED` BEFORE any certification check runs!
                for (cmd, args) in [
                    ("store-show", json!({"space": "main"})),
                    ("store-check", json!({"space": "main"})),
                ] {
                    let lib_ctx = host.context(Actor::new(ActorKind::Agent).with_id("reader-bot"));
                    let res = rt.block_on(host.registry().execute(cmd, args, Some(lib_ctx)));
                    assert!(
                        !res.success,
                        "non-operator library {cmd} on uncertified space must fail: {res:?}"
                    );
                    assert_eq!(
                        res.error.as_ref().unwrap().code,
                        afd::error_codes::COMMAND_NOT_EXPOSED,
                        "non-operator library {cmd} must return COMMAND_NOT_EXPOSED before certification: {res:?}"
                    );
                }

                // Embedded space `local` STILL WORKS even while `pg` is uncertified!
                let local_write = rt.block_on(call_as(
                    &host,
                    Actor::new(ActorKind::Agent).with_id("writer"),
                    None,
                    "sp-write",
                    json!({
                        "space": "local",
                        "op": "doc-put",
                        "args": {"id": "notes/embedded-ok", "text": "hello embedded", "access": ["space"]}
                    }),
                ));
                assert!(
                    local_write.success,
                    "embedded space must remain usable when pg is uncertified: {local_write:?}"
                );
            }

            // 3b. Non-operator WITHOUT read access to `main` gets uniform phase 5 §5.4
            // `SPACE_NOT_READABLE` (never `STORE_BACKEND_UNCERTIFIED`, never learning backend exists).
            {
                let restricted_toml = probe_toml.replace(
                    "[spaces.main]\nbackend = \"pg\"",
                    "[spaces.main]\nbackend = \"pg\"\nreaders = [\"human:corp/ada\"]",
                );
                let ws_restricted = write_workspace(&restricted_toml);
                let host = host_with_probe(ws_restricted.path());
                let outsider_res = rt.block_on(call_as(
                    &host,
                    Actor::new(ActorKind::Human).with_id("corp/mallory"),
                    Some(CommandInterface::Mcp),
                    "sp-read",
                    json!({"space": "main", "op": "doc-list"}),
                ));
                assert!(!outsider_res.success);
                assert_eq!(
                    outsider_res.error.as_ref().unwrap().code,
                    "SPACE_NOT_READABLE",
                    "non-reader must get uniform SPACE_NOT_READABLE, not STORE_BACKEND_UNCERTIFIED: {outsider_res:?}"
                );
            }

            // 3c. Seed abandoned scratch schemas under a DIFFERENT backend alias (`old-alias`) +
            // mismatched keyring fingerprint first (must refuse and preserve tracking rows), then
            // update to the live keyring fingerprint (must sweep schemas, `old-alias` epoch key,
            // `certify:<ns>:*` key, and tracking rows).
            let abandoned_space = "us_aaaaaaaaaaaaaaaaaaaaaaaaaa";
            let abandoned_state = "us_bbbbbbbbbbbbbbbbbbbbbbbbbb";
            let abandoned_legacy = "us_cccccccccccccccccccccccccc";
            let interrupted_post_key = "us_dddddddddddddddddddddddddd";
            let interrupted_post_drop = "us_eeeeeeeeeeeeeeeeeeeeeeeeee";
            let admin_user = content.admin().user();
            let real_fp = pg_keyring_fingerprint(&keyring, &hsm);
            content
                .run_sql_socket(
                    content.superuser(),
                    content.database(),
                    &format!(
                        "CREATE SCHEMA {abandoned_space} AUTHORIZATION \"{admin_user}\"; \
                         CREATE SCHEMA {abandoned_state} AUTHORIZATION \"{admin_user}\"; \
                         CREATE SCHEMA {abandoned_legacy} AUTHORIZATION \"{admin_user}\"; \
                         CREATE SCHEMA {interrupted_post_key} AUTHORIZATION \"{admin_user}\"; \
                         INSERT INTO umbel_meta.certify_scratch \
                           (schema_name, is_state, backend_id, keyring_fingerprint, created_at) \
                         VALUES ('{abandoned_space}', false, 'old-alias', 'postgres:wrong', 1), \
                                ('{abandoned_state}', true, 'old-alias', 'postgres:wrong', 2), \
                                ('{abandoned_legacy}', false, '', '', 3), \
                                ('{interrupted_post_key}', false, 'old-alias', 'postgres:wrong', 4), \
                                ('{interrupted_post_drop}', true, 'old-alias', 'postgres:wrong', 5);"
                    ),
                )
                .expect("seed abandoned certify scratch schemas");
            let (_, mismatch_json) =
                run_umbel_json(ws_cli.path(), &["call", "store-certify", "backend=pg"]);
            assert_eq!(
                mismatch_json["success"],
                json!(false),
                "mismatched keyring must refuse (including post-drop absent-schema @state rows)"
            );
            content
                .run_sql_socket(
                    content.superuser(),
                    content.database(),
                    &format!(
                        "UPDATE umbel_meta.certify_scratch SET keyring_fingerprint = '{real_fp}' \
                         WHERE keyring_fingerprint = 'postgres:wrong';"
                    ),
                )
                .expect("bind abandoned scratch rows to live keyring fingerprint");
            // Seed genuine HSM-wrapped scratch epoch keys under `old-alias` so AEAD-authenticated
            // epoch destruction (`destroy_epoch_key`) authenticates and destroys them during cleanup.
            seed_pg_scratch_epochs(
                &keyring,
                &hsm,
                "old-alias",
                &[abandoned_space, abandoned_legacy],
            );
            keyring
                .run_sql_socket(
                    keyring.superuser(),
                    keyring.database(),
                    &format!(
                        "INSERT INTO umbel_keyring.long_lived_keys \
                           (name, version, root_key_handle, wrapped_key, created_at, updated_at) \
                         SELECT 'certify:{abandoned_state}:host:approval', 1, root_key_handle, E'\\\\x00'::bytea, 1, 1 \
                         FROM umbel_keyring.state WHERE id = 1; \
                         INSERT INTO umbel_keyring.long_lived_keys \
                           (name, version, root_key_handle, wrapped_key, created_at, updated_at) \
                         SELECT 'certify:{interrupted_post_drop}:host:approval', 1, root_key_handle, E'\\\\x00'::bytea, 1, 1 \
                         FROM umbel_keyring.state WHERE id = 1;"
                    ),
                )
                .expect("seed abandoned certify keyring long-lived keys");

            // 4. `store-certify` via real `umbel` binary (spawns `umbel store certify --child`).
            let (cert_out, cert_json) =
                run_umbel_json(ws_cli.path(), &["call", "store-certify", "backend=pg"]);
            assert_no_secrets_leaked(&cert_out, &secrets);
            assert!(
                cert_out.status.success() && cert_json["success"] == json!(true),
                "store-certify failed:\nstatus: {}\njson: {cert_json}\nstderr:\n{}",
                cert_out.status,
                String::from_utf8_lossy(&cert_out.stderr)
            );
            assert_eq!(cert_json["data"]["backend"], json!("pg"));
            assert_eq!(cert_json["data"]["scope"], json!("full"));
            assert_eq!(cert_json["data"]["outcome"], json!("passed"));
            let (groups, cases) =
                umbel_store::conformance::CertificationScope::Full.expected_suite_counts();
            assert_eq!(
                (groups, cases),
                (38, 269),
                "the full suite's registry counts"
            );
            assert_eq!(cert_json["data"]["suite"]["cases"], json!(cases));
            assert_eq!(cert_json["data"]["suite"]["groups"], json!(groups));
            assert_eq!(cert_json["data"]["failures"], json!([]));
            assert_eq!(cert_json["data"]["skipped"], json!([]));

            // `store-certify` and its `--child` writer process must leave local state alone (#6258):
            // neither `state/keys/` nor `state/spaces/` may be created.
            assert!(
                !ws_cli.path().join("state/keys").exists(),
                "store-certify must not create state/keys/ in a workspace without local state"
            );
            assert!(
                !ws_cli.path().join("state/spaces").exists(),
                "store-certify must not create state/spaces/ in a workspace without local state"
            );

            // Ordinary CLI `store-certify` records a successful audit entry in `state/journal.jsonl`
            // (Astra Improvement 1).
            let journal_raw = std::fs::read_to_string(ws_cli.path().join("state/journal.jsonl"))
                .expect("read state/journal.jsonl after store-certify");
            assert!(
                journal_raw.lines().any(|line| {
                    serde_json::from_str::<Value>(line).is_ok_and(|entry| {
                        entry["command"] == json!("store-certify")
                            && entry["result"]["success"] == json!(true)
                    })
                }),
                "store-certify must record a successful audit entry in state/journal.jsonl:\n{journal_raw}"
            );

            // Scratch schemas AND scratch epoch keys must all be cleaned up: only `main`'s one
            // `us_*` schema and its epoch key should remain.
            let space_schemas = content
                .run_sql_socket(
                    content.superuser(),
                    content.database(),
                    "SELECT count(*) FROM pg_namespace WHERE nspname LIKE 'us\\_%' ESCAPE '\\'",
                )
                .expect("count space schemas");
            assert_eq!(
                space_schemas.trim(),
                "1",
                "store-certify must clean up all scratch schemas; remaining count: {space_schemas}"
            );
            let live_kr_epochs = keyring
                .run_sql_socket(
                    keyring.superuser(),
                    keyring.database(),
                    "SELECT count(*) FROM umbel_keyring.epoch_keys WHERE state <> 'destroyed'",
                )
                .expect("count live keyring epoch keys");
            assert_eq!(
                live_kr_epochs.trim(),
                "1",
                "store-certify must destroy all scratch epoch keys; remaining live count: {live_kr_epochs}"
            );
            let leftover_certify_ll = keyring
                .run_sql_socket(
                    keyring.superuser(),
                    keyring.database(),
                    "SELECT count(*) FROM umbel_keyring.long_lived_keys WHERE name LIKE 'certify:%'",
                )
                .expect("count leftover certify long-lived keys");
            assert_eq!(
                leftover_certify_ll.trim(),
                "0",
                "store-certify must delete all scratch certify:* long-lived keys; remaining: {leftover_certify_ll}"
            );
            let leftover_scratch_rows = content
                .run_sql_socket(
                    content.superuser(),
                    content.database(),
                    "SELECT count(*) FROM umbel_meta.certify_scratch",
                )
                .expect("count leftover certify_scratch rows");
            assert_eq!(
                leftover_scratch_rows.trim(),
                "0",
                "store-certify must clear umbel_meta.certify_scratch after cleanup; remaining: {leftover_scratch_rows}"
            );

            // 5. After certification: startup check passes, PG space serves reads/writes,
            // and `workspace-show` / `store-show` expose operator-only backend & horizon fields.
            {
                let host = host_with_probe(ws.path());
                host.check_backends_at_start()
                    .expect("certified backend must pass startup check");

                // Write + index + read a document in PG-backed space `main`.
                let put_res = rt.block_on(call_as(
                    &host,
                    Actor::new(ActorKind::Agent).with_id("writer"),
                    None,
                    "sp-write",
                    json!({
                        "space": "main",
                        "op": "doc-put",
                        "args": {"id": "notes/pg-hello", "text": "stored on postgres", "access": ["space"]}
                    }),
                ));
                assert!(put_res.success, "PG doc-put failed: {put_res:?}");

                let idx_res = rt.block_on(call_as(
                    &host,
                    Actor::new(ActorKind::Agent).with_id("writer"),
                    None,
                    "sp-write",
                    json!({
                        "space": "main",
                        "op": "index-replace",
                        "args": {"id": "notes/pg-hello", "text": "stored on postgres", "applied": 1}
                    }),
                ));
                assert!(idx_res.success, "PG index-replace failed: {idx_res:?}");

                let list_res = rt.block_on(call_as(
                    &host,
                    Actor::new(ActorKind::Agent).with_id("reader-bot"),
                    Some(CommandInterface::Mcp),
                    "sp-read",
                    json!({"space": "main", "op": "doc-list"}),
                ));
                assert!(list_res.success, "PG doc-list failed: {list_res:?}");

                // Operator CLI `workspace-show` carries deployment, backends, certification, and honest horizon.
                let op_ws = rt.block_on(cli_probe(ws.path(), &["call", "workspace-show"]));
                assert_eq!(op_ws.code, 0, "{}", op_ws.stdout);
                let op_data = &op_ws.json()["data"];
                assert!(op_data.get("deployment").is_some(), "{op_data}");
                assert!(op_data.get("backends").is_some(), "{op_data}");
                let main_space = op_data["spaces"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|s| s["id"] == "main")
                    .expect("main space in workspace-show");
                assert_eq!(main_space["backend"], json!("pg"));
                assert_eq!(main_space["backendKind"], json!("postgres"));
                let horizon = &main_space["erasureHorizon"];
                assert_eq!(horizon["keyring"], json!("postgres"));
                assert_eq!(horizon["rotateHours"], json!(24));
                assert_eq!(horizon["recoveryDays"], json!(30));
                assert_eq!(horizon["keyServiceDeletionDelayDays"], json!(7));
                assert_eq!(horizon["unboundedFileCopies"], json!(false));
                let statement = horizon["statement"].as_str().unwrap();
                assert!(
                    statement.contains("key-service deletion delay") && statement.contains("7d"),
                    "horizon must state key service delay honestly: {statement}"
                );
                assert!(
                    statement.contains("local index cache"),
                    "horizon must state unbounded copies: {statement}"
                );

                // Non-operator `workspace-show` hides ALL backend/deployment/horizon details!
                let non_op_ws = rt.block_on(call_as(
                    &host,
                    Actor::new(ActorKind::Agent).with_id("reader-bot"),
                    Some(CommandInterface::Mcp),
                    "workspace-show",
                    json!({}),
                ));
                assert!(non_op_ws.success, "{non_op_ws:?}");
                let non_op_data = non_op_ws.data.as_ref().unwrap();
                assert!(
                    non_op_data.get("deployment").is_none(),
                    "non-operator must not see deployment: {non_op_data}"
                );
                assert!(
                    non_op_data.get("backends").is_none(),
                    "non-operator must not see backends: {non_op_data}"
                );
                for sp in non_op_data["spaces"].as_array().unwrap() {
                    assert!(
                        sp.get("backend").is_none(),
                        "non-operator space leaked backend: {sp}"
                    );
                    assert!(
                        sp.get("backendKind").is_none(),
                        "non-operator space leaked backendKind: {sp}"
                    );
                    assert!(
                        sp.get("erasureHorizon").is_none(),
                        "non-operator space leaked erasureHorizon: {sp}"
                    );
                }

                // Operator CLI `store-show` on `main` exposes backendInstance, server, certification, epochs, horizon.
                let store_show =
                    rt.block_on(cli_probe(ws.path(), &["call", "store-show", "space=main"]));
                assert_eq!(
                    store_show.code, 0,
                    "store-show failed: {}",
                    store_show.stdout
                );
                let show_data = &store_show.json()["data"];
                assert_eq!(show_data["backend"], json!("postgres"));
                assert_eq!(show_data["backendInstance"], json!("pg"));
                assert_eq!(show_data["certification"]["scope"], json!("full"));
                assert!(show_data["server"]["major"].as_u64().unwrap_or(0) >= 16);
                assert_eq!(show_data["epochs"]["current"], json!(1));
                assert!(show_data.get("erasureHorizon").is_some());

                // Non-operator `store-show`, `store-check`, and `workspace-doctor` are refused
                // with `COMMAND_NOT_EXPOSED` even in mode `none` whenever PG backends are
                // configured (sections 7.1, 7.3).
                for (cmd, args) in [
                    ("store-show", json!({"space": "main"})),
                    ("store-check", json!({"space": "main"})),
                    ("workspace-doctor", json!({})),
                ] {
                    let refused = rt.block_on(call_as(
                        &host,
                        Actor::new(ActorKind::Agent).with_id("reader-bot"),
                        Some(CommandInterface::Mcp),
                        cmd,
                        args,
                    ));
                    assert!(
                        !refused.success,
                        "non-operator {cmd} must be refused on PG workspace: {refused:?}"
                    );
                    assert_eq!(
                        refused.error.as_ref().unwrap().code,
                        afd::error_codes::COMMAND_NOT_EXPOSED,
                        "non-operator {cmd} must answer COMMAND_NOT_EXPOSED: {refused:?}"
                    );
                }

                // Physical `workspace-backup`, `workspace-restore`, and `store-restore` refuse
                // PostgreSQL spaces with a PostgreSQL-specific error even given a permitted
                // destination inside the workspace and real, valid embedded backup fixtures,
                // placing no files and merging no backup journal entries.
                let pg_backup_target = ws.path().join("backups").join("pg-ws-bak");
                let ws_bak = rt.block_on(cli_probe(
                    ws.path(),
                    &["call", "workspace-backup", "path=backups/pg-ws-bak"],
                ));
                assert_ne!(ws_bak.code, 0, "workspace-backup must refuse PG spaces");
                let ws_bak_json = ws_bak.json();
                let ws_bak_msg = ws_bak_json["error"]["message"].as_str().unwrap_or("");
                assert!(
                    ws_bak_msg.contains("PostgreSQL") && ws_bak_msg.contains("step 6"),
                    "workspace-backup must fail with PG-specific refusal: {ws_bak_json}"
                );
                assert!(
                    !pg_backup_target.exists(),
                    "failed workspace-backup must leave no backup directory"
                );

                // Build real, valid embedded workspace & store backup fixtures from a scratch
                // embedded workspace (with a real document and journal entry).
                let emb_ws = write_workspace(
                    r#"config_version = 10
default_space = "main"

[spaces.main]
title = "Main"

[spaces.main.collections.notes]
root = "spaces/main/notes"

[plugins]
enabled = ["sp"]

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
"#,
                );
                let emb_host = host_with_probe(emb_ws.path());
                let emb_put = rt.block_on(call_as(
                    &emb_host,
                    Actor::new(ActorKind::Agent).with_id("writer"),
                    None,
                    "sp-write",
                    json!({
                        "space": "main",
                        "op": "doc-put",
                        "args": {"id": "notes/emb-fixture", "text": "embedded backup payload", "access": ["space"]}
                    }),
                ));
                assert!(emb_put.success, "seed embedded fixture doc: {emb_put:?}");
                drop(emb_host);
                let make_ws_bak = rt.block_on(cli_probe(
                    emb_ws.path(),
                    &["call", "workspace-backup", "path=backups/ws-fixture"],
                ));
                assert_eq!(
                    make_ws_bak.code,
                    0,
                    "create valid embedded workspace backup: {}",
                    make_ws_bak.json()
                );
                let make_st_bak = rt.block_on(cli_probe(
                    emb_ws.path(),
                    &[
                        "call",
                        "store-backup",
                        "space=main",
                        "path=backups/store-fixture",
                    ],
                ));
                assert_eq!(
                    make_st_bak.code,
                    0,
                    "create valid embedded store backup: {}",
                    make_st_bak.json()
                );
                let ws_fixture_dst = ws.path().join("backups").join("ws-fixture");
                let st_fixture_dst = ws.path().join("backups").join("store-fixture");
                copy_tree(
                    &emb_ws.path().join("backups").join("ws-fixture"),
                    &ws_fixture_dst,
                );
                copy_tree(
                    &emb_ws.path().join("backups").join("store-fixture"),
                    &st_fixture_dst,
                );
                assert!(
                    ws_fixture_dst.join("manifest.json").exists()
                        && st_fixture_dst.join("manifest.json").exists(),
                    "valid embedded backup fixtures must contain manifest.json"
                );
                let journal_path = ws.path().join("state").join("journal.jsonl");
                let emb_journal =
                    std::fs::read_to_string(ws_fixture_dst.join("state").join("journal.jsonl"))
                        .unwrap_or_default();
                assert!(
                    emb_journal.contains("notes/emb-fixture"),
                    "embedded backup fixture should contain its own journal entry"
                );

                let ws_res = rt.block_on(cli_probe(
                    ws.path(),
                    &["call", "workspace-restore", "path=backups/ws-fixture"],
                ));
                assert_ne!(ws_res.code, 0, "workspace-restore must refuse PG spaces");
                let ws_res_json = ws_res.json();
                let ws_res_msg = ws_res_json["error"]["message"].as_str().unwrap_or("");
                assert!(
                    ws_res_msg.contains("PostgreSQL") && ws_res_msg.contains("step 6"),
                    "workspace-restore must fail with PG-specific refusal: {ws_res_json}"
                );

                let st_res = rt.block_on(cli_probe(
                    ws.path(),
                    &[
                        "call",
                        "store-restore",
                        "space=main",
                        "path=backups/store-fixture",
                    ],
                ));
                assert_ne!(
                    st_res.code, 0,
                    "store-restore must refuse non-empty PG destination"
                );
                let st_res_json = st_res.json();
                assert_eq!(
                    st_res_json["error"]["code"], "STORE_RESTORE_INVALID",
                    "store-restore into non-empty PG space must fail with STORE_RESTORE_INVALID: {st_res_json}"
                );
                assert!(
                    !ws.path()
                        .join("state")
                        .join("spaces")
                        .join("main")
                        .join("store")
                        .join("store.sqlite3")
                        .exists(),
                    "refused restores must place no SQLite files under state/spaces/main"
                );
                let journal_after = std::fs::read_to_string(&journal_path).unwrap_or_default();
                assert!(
                    !journal_after.contains("notes/emb-fixture"),
                    "refused restores must not merge backup journal entries"
                );

                // Concurrent `Host` instances use distinct private `inst-*` index cache roots
                // under `state/cache/index/pg/` and clean them up on drop.
                let host2 = host_with_probe(ws.path());
                let list2 = rt.block_on(call_as(
                    &host2,
                    Actor::new(ActorKind::Agent).with_id("reader-bot"),
                    Some(CommandInterface::Mcp),
                    "sp-read",
                    json!({"space": "main", "op": "doc-list"}),
                ));
                assert!(list2.success, "second host PG doc-list failed: {list2:?}");
                let pg_cache_base = ws
                    .path()
                    .join("state")
                    .join("cache")
                    .join("index")
                    .join("pg");
                // An instance is `inst-*` on Unix, `winst-*` beside its `winst-*.lock` on Windows
                // (#4828), so count its directories.
                let instance = |e: &std::fs::DirEntry| {
                    e.file_name()
                        .to_str()
                        .is_some_and(|n| n.starts_with("inst-") || n.starts_with("winst-"))
                };
                let live_inst_dirs: Vec<_> = std::fs::read_dir(&pg_cache_base)
                    .expect("read pg index cache dir")
                    .flatten()
                    .filter(|e| instance(e) && e.path().is_dir())
                    .collect();
                assert_eq!(
                    live_inst_dirs.len(),
                    2,
                    "two live hosts must hold two private inst-* index cache roots: {live_inst_dirs:?}"
                );
                drop(host2);
                drop(host);
                let remaining_inst_dirs: Vec<_> = std::fs::read_dir(&pg_cache_base)
                    .expect("read pg index cache dir after drop")
                    .flatten()
                    .filter(instance)
                    .collect();
                assert!(
                    remaining_inst_dirs.is_empty(),
                    "dropping both hosts must remove their private inst-* cache dirs: {remaining_inst_dirs:?}"
                );
            }

            // 6. D235 scope enforcement (step 9):
            // 6a. The real `Full`-scope certification from `store-certify` (38 groups, 269 cases)
            // NOW SATISFIES `deployment.state = "pg"` at startup, on HTTP/MCP boundaries, and in
            // `workspace-doctor` (`backends.certified`, `backends.rls`, `store.epochs`, `deployment.*`).
            {
                let state_toml = render_pg_toml(&PgTomlOptions {
                    content: &content,
                    pg_keyring: Some((&keyring, &hsm)),
                    deletion_delay_days: 7,
                    rotate_hours: Some(24),
                    recovery_days: Some(30),
                    deployment_state: Some("pg"),
                    extra_toml: "",
                });
                let ws_state = write_workspace(&state_toml);
                let (st_init_out, st_init_json) =
                    run_umbel_json(ws_state.path(), &["call", "store-init"]);
                assert!(
                    st_init_out.status.success() && st_init_json["success"] == json!(true),
                    "store-init with deployment.state failed: {st_init_json}"
                );
                assert!(
                    st_init_json["data"]["backends"][0]["state"]["schema"]
                        .as_str()
                        .is_some_and(|s| s.starts_with("us_")),
                    "store-init must initialize @state schema: {st_init_json}"
                );

                let host = HostBuilder::open(ws_state.path()).unwrap().seal().unwrap();
                host.check_backends_at_start()
                    .expect("Full-scope certification must satisfy deployment.state startup check");

                let (_, doc_json) = run_umbel_json(ws_state.path(), &["call", "workspace-doctor"]);
                assert_eq!(
                    find_check(&doc_json, "backends.certified")["status"],
                    json!("pass"),
                    "Full certification must pass backends.certified for deployment.state: {doc_json}"
                );
                assert_eq!(
                    find_check(&doc_json, "backends.rls")["status"],
                    json!("pass"),
                    "@state RLS must pass: {doc_json}"
                );
                assert_eq!(
                    find_check(&doc_json, "store.epochs")["status"],
                    json!("pass"),
                    "@state epochs must pass: {doc_json}"
                );
                assert_eq!(
                    find_check(&doc_json, "deployment.local_state")["status"],
                    json!("pass"),
                    "{doc_json}"
                );
                assert_eq!(
                    find_check(&doc_json, "deployment.config")["status"],
                    json!("pass"),
                    "{doc_json}"
                );
                assert_eq!(
                    find_check(&doc_json, "deployment.clock")["status"],
                    json!("pass"),
                    "{doc_json}"
                );

                // 6b. Replace the certification row temporarily with a valid MAC-signed
                // `Space`-scope report: it MUST STILL BE REFUSED wherever `Full` scope is
                // required (`deployment.state = "pg"`).
                content
                    .run_sql_socket(
                        content.superuser(),
                        content.database(),
                        "DELETE FROM umbel_meta.certifications",
                    )
                    .expect("clear full cert for space-scope check");
                let now_ms = chrono::Utc::now().timestamp_millis();
                seed_signed_certification(
                    &content,
                    &keyring,
                    &hsm,
                    umbel_store::conformance::CertificationScope::Space,
                    now_ms,
                );

                let start_err = host
                    .check_backends_at_start()
                    .expect_err("Space-scope certification must be refused for deployment.state");
                assert_eq!(
                    start_err.code(),
                    "STORE_BACKEND_UNCERTIFIED",
                    "unexpected error for Space report where Full is required: {start_err:?}"
                );
                assert!(
                    start_err.message().contains("space scope")
                        || start_err.message().contains("full-scope")
                        || start_err.message().contains("Full"),
                    "error should explain scope mismatch: {}",
                    start_err.message()
                );

                let router_err = host
                    .http_router()
                    .expect_err("http_router must enforce Full scope for deployment.state");
                assert_eq!(router_err.code(), "STORE_BACKEND_UNCERTIFIED");
                let http_err = match host.http_server() {
                    Ok(_) => panic!("http_server must enforce Full scope for deployment.state"),
                    Err(err) => err,
                };
                assert_eq!(http_err.code(), "STORE_BACKEND_UNCERTIFIED");
                let mcp_call = rt.block_on(call_as(
                    &host,
                    Actor::new(ActorKind::Agent).with_id("reader-bot"),
                    Some(CommandInterface::Mcp),
                    "space-list",
                    json!({}),
                ));
                assert!(
                    !mcp_call.success,
                    "non-repair command with deployment.state Space-only must fail: {mcp_call:?}"
                );
                assert_eq!(
                    mcp_call.error.as_ref().unwrap().code,
                    "STORE_BACKEND_UNCERTIFIED"
                );

                let (_, doc_json) = run_umbel_json(ws_state.path(), &["call", "workspace-doctor"]);
                let cert_check = find_check(&doc_json, "backends.certified");
                assert_eq!(
                    cert_check["status"],
                    json!("fail"),
                    "backends.certified must fail when deployment.state needs Full: {cert_check}"
                );
                let msg = cert_check["message"].as_str().unwrap_or("");
                assert!(
                    msg.contains("space scope") || msg.contains("full-scope"),
                    "backends.certified should explain scope mismatch: {msg}"
                );

                // Forging a MAC-signed `Space` report's `report_json` from `"space"` -> `"full"`
                // MUST be rejected with `STORE_CORRUPT` and explicit MAC failure (never accepted as
                // Full scope for `deployment.state`).
                content
                    .run_sql_socket(
                        content.superuser(),
                        content.database(),
                        "UPDATE umbel_meta.certifications \
                         SET report_json = convert_to(replace(convert_from(report_json, 'UTF8'), '\"space\"', '\"full\"'), 'UTF8')",
                    )
                    .expect("forge Space->Full report_json");
                let forged_host = host_with_probe(ws_state.path());
                let forged_err = forged_host
                    .check_backends_at_start()
                    .expect_err("forged Space->Full report_json must fail MAC check");
                assert_eq!(forged_err.code(), "STORE_CORRUPT", "{forged_err:?}");
                let (_, forged_doc) =
                    run_umbel_json(ws_state.path(), &["call", "workspace-doctor"]);
                let forged_cert = find_check(&forged_doc, "backends.certified");
                assert_eq!(forged_cert["status"], json!("fail"), "{forged_cert}");
                assert!(
                    forged_cert["message"]
                        .as_str()
                        .unwrap_or("")
                        .contains("MAC verification failed"),
                    "Space->Full forgery must fail MAC verification: {forged_cert}"
                );

                // Restore a valid Full certification row for step 7's tamper checks.
                content
                    .run_sql_socket(
                        content.superuser(),
                        content.database(),
                        "DELETE FROM umbel_meta.certifications",
                    )
                    .expect("clear space cert");
                seed_signed_certification(
                    &content,
                    &keyring,
                    &hsm,
                    umbel_store::conformance::CertificationScope::Full,
                    now_ms + 1_000,
                );
            }

            // 7. Tampered `mac` AND tampered `report_json` refusal (`STORE_CORRUPT` + explicit MAC failure).
            let orig_mac_hex = content
                .run_sql_socket(
                    content.superuser(),
                    content.database(),
                    "SELECT encode(mac, 'hex') FROM umbel_meta.certifications ORDER BY recorded_at DESC LIMIT 1",
                )
                .expect("read original mac")
                .trim()
                .to_owned();
            assert_eq!(
                orig_mac_hex.len(),
                64,
                "expected 32-byte HMAC hex: {orig_mac_hex}"
            );

            let flipped_prefix = if orig_mac_hex.starts_with("ff") {
                "00"
            } else {
                "ff"
            };
            let bad_mac_hex = format!("{flipped_prefix}{}", &orig_mac_hex[2..]);
            content
                .run_sql_socket(
                    content.superuser(),
                    content.database(),
                    &format!(
                        "UPDATE umbel_meta.certifications SET mac = decode('{bad_mac_hex}', 'hex')"
                    ),
                )
                .expect("tamper mac");

            {
                let host = host_with_probe(ws.path());
                let start_err = host
                    .check_backends_at_start()
                    .expect_err("tampered mac must fail startup check");
                assert_eq!(start_err.code(), "STORE_CORRUPT", "{start_err:?}");

                let call_run = rt.block_on(cli_probe(
                    ws.path(),
                    &["call", "sp-read", "space=main", "op=doc-list"],
                ));
                assert_ne!(call_run.code, 0);
                assert_eq!(
                    call_run.json()["error"]["code"],
                    json!("STORE_CORRUPT"),
                    "tampered mac must refuse space call with STORE_CORRUPT: {}",
                    call_run.stdout
                );

                let (_, doc_json) = run_umbel_json(ws_cli.path(), &["call", "workspace-doctor"]);
                let cert_check = find_check(&doc_json, "backends.certified");
                assert_eq!(cert_check["status"], json!("fail"), "{cert_check}");
                assert!(
                    cert_check["message"]
                        .as_str()
                        .unwrap_or("")
                        .contains("MAC verification failed"),
                    "backends.certified must explicitly name MAC failure: {cert_check}"
                );
            }

            // Restore `mac`, then tamper `report_json` (`"full"` -> `"space"`) — MAC must still reject!
            content
                .run_sql_socket(
                    content.superuser(),
                    content.database(),
                    &format!(
                        "UPDATE umbel_meta.certifications \
                         SET mac = decode('{orig_mac_hex}', 'hex'), \
                             report_json = convert_to(replace(convert_from(report_json, 'UTF8'), '\"full\"', '\"space\"'), 'UTF8')"
                    ),
                )
                .expect("tamper report_json scope");
            {
                let host = host_with_probe(ws.path());
                let start_err = host
                    .check_backends_at_start()
                    .expect_err("tampered report_json must fail MAC check");
                assert_eq!(start_err.code(), "STORE_CORRUPT", "{start_err:?}");

                let (_, doc_json) = run_umbel_json(ws_cli.path(), &["call", "workspace-doctor"]);
                let cert_check = find_check(&doc_json, "backends.certified");
                assert_eq!(cert_check["status"], json!("fail"), "{cert_check}");
                assert!(
                    cert_check["message"]
                        .as_str()
                        .unwrap_or("")
                        .contains("MAC verification failed"),
                    "tampered report_json must fail MAC verification: {cert_check}"
                );
            }

            // 8. Plain-column-only tampering (valid `mac` and `report_json` intact, but plain
            // `system_identifier` or `recorded_at` modified) MUST fail closed as `STORE_CORRUPT`.
            let orig_sys_id = content
                .run_sql_socket(
                    content.superuser(),
                    content.database(),
                    "SELECT system_identifier FROM umbel_meta.certifications ORDER BY recorded_at DESC LIMIT 1",
                )
                .expect("read original system_identifier")
                .trim()
                .to_owned();
            // Restore clean `report_json` ("space" -> "full") and tamper ONLY `system_identifier`.
            content
                .run_sql_socket(
                    content.superuser(),
                    content.database(),
                    "UPDATE umbel_meta.certifications \
                     SET report_json = convert_to(replace(convert_from(report_json, 'UTF8'), '\"space\"', '\"full\"'), 'UTF8'), \
                         system_identifier = '0'",
                )
                .expect("tamper plain system_identifier column");
            {
                let host = host_with_probe(ws.path());
                let start_err = host
                    .check_backends_at_start()
                    .expect_err("plain system_identifier tamper must fail startup");
                assert_eq!(start_err.code(), "STORE_CORRUPT", "{start_err:?}");
                let (_, doc_json) = run_umbel_json(ws_cli.path(), &["call", "workspace-doctor"]);
                let cert_check = find_check(&doc_json, "backends.certified");
                assert_eq!(cert_check["status"], json!("fail"), "{cert_check}");
                assert!(
                    cert_check["message"]
                        .as_str()
                        .unwrap_or("")
                        .contains("plain columns disagree"),
                    "doctor must name plain-column disagreement: {cert_check}"
                );
            }
            // Restore `system_identifier`, then tamper ONLY `recorded_at`.
            content
                .run_sql_socket(
                    content.superuser(),
                    content.database(),
                    &format!(
                        "UPDATE umbel_meta.certifications \
                         SET system_identifier = '{orig_sys_id}', \
                             recorded_at = recorded_at + 1000"
                    ),
                )
                .expect("tamper plain recorded_at column");
            {
                let host = host_with_probe(ws.path());
                let start_err = host
                    .check_backends_at_start()
                    .expect_err("plain recorded_at tamper must fail startup");
                assert_eq!(start_err.code(), "STORE_CORRUPT", "{start_err:?}");
            }
        },
    );
}

/// `store-certify` refuses an over-privileged runtime role (`BYPASSRLS`, `CREATEROLE`) before
/// writing any certification report, and `files` keyring states the unbounded `state/keys/` horizon.
#[test]
fn store_certify_refuses_over_privileged_runtime_role_and_files_horizon_is_honest() {
    let content = PgCluster::start().expect("start content PG cluster");
    let secrets = collect_secrets(&content, None, None);

    let toml = render_pg_toml(&PgTomlOptions {
        content: &content,
        pg_keyring: None,
        deletion_delay_days: 0,
        rotate_hours: Some(12),
        recovery_days: Some(14),
        deployment_state: None,
        extra_toml: "",
    });
    let ws = write_workspace(&toml);

    // Embedder `JournalPolicy::Required` on `store-init` MUST refuse with `JOURNAL_UNAVAILABLE`
    // before touching the PostgreSQL backend when write-ahead journal storage is unavailable.
    {
        struct AlwaysFailAhead;
        impl umbel::JournalStorage for AlwaysFailAhead {
            fn append_ahead(&self, _line: &[u8]) -> std::io::Result<()> {
                Err(std::io::Error::new(
                    std::io::ErrorKind::StorageFull,
                    "disk full",
                ))
            }
            fn read_ahead(&self) -> std::io::Result<Vec<u8>> {
                Ok(Vec::new())
            }
            fn check_ahead(&self) -> std::io::Result<()> {
                Err(std::io::Error::new(
                    std::io::ErrorKind::StorageFull,
                    "disk full",
                ))
            }
        }
        let mut env = umbel::cli::Environment::from_process();
        env.cwd = ws.path().to_path_buf();
        env.workspace = None;
        let mut out = Vec::new();
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("tokio runtime");
        let code = rt.block_on(umbel::cli::run(
            [
                "umbel",
                "--workspace",
                &ws.path().display().to_string(),
                "store",
                "init",
            ],
            &env,
            &mut out,
            |builder| {
                builder.with_journal_policies(
                    umbel::JournalPolicies::new()
                        .with("store-init", umbel::JournalPolicy::Required)
                        .with_storage(AlwaysFailAhead),
                )
            },
        ));
        assert_eq!(code, 1, "required journal failure must refuse store-init");
        let refused: Value = serde_json::from_slice(&out).expect("JSON refusal");
        assert_eq!(refused["success"], json!(false), "{refused}");
        assert_eq!(
            refused["error"]["code"],
            json!(umbel::JOURNAL_UNAVAILABLE),
            "{refused}"
        );
        // Backend must remain completely uninitialized (`umbel_meta` schema does not exist).
        let meta_exists = content
            .run_sql_socket(
                content.superuser(),
                content.database(),
                "SELECT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'umbel_meta')",
            )
            .expect("check umbel_meta");
        assert_eq!(
            meta_exists.trim(),
            "f",
            "refused store-init must not initialize or mutate PostgreSQL backend"
        );
    }

    let (init_out, init_json) = run_umbel_json(ws.path(), &["call", "store-init"]);
    assert_no_secrets_leaked(&init_out, &secrets);
    assert!(
        init_out.status.success() && init_json["success"] == json!(true),
        "store-init with files keyring failed: {init_json}"
    );
    let journal_text = std::fs::read_to_string(ws.path().join("state/journal.jsonl"))
        .expect("ordinary single-mode store-init must write state/journal.jsonl");
    assert!(
        afd::parse_journal(&journal_text)
            .expect("valid journal.jsonl")
            .iter()
            .any(|entry| entry.command == "store-init" && entry.result.success),
        "ordinary single-mode store-init must record a successful audit entry in state/journal.jsonl"
    );

    let runtime_user = content.runtime().user();

    // Grant BYPASSRLS -> store-certify MUST refuse and write zero certifications.
    content
        .run_sql_socket(
            content.superuser(),
            content.database(),
            &format!("ALTER ROLE \"{runtime_user}\" BYPASSRLS"),
        )
        .expect("grant BYPASSRLS");
    let (bypass_out, bypass_json) =
        run_umbel_json(ws.path(), &["call", "store-certify", "backend=pg"]);
    assert_no_secrets_leaked(&bypass_out, &secrets);
    assert!(
        !bypass_out.status.success() && bypass_json["success"] == json!(false),
        "store-certify must refuse BYPASSRLS runtime role: {bypass_json}"
    );
    assert!(
        bypass_json["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("BYPASSRLS"),
        "error should name BYPASSRLS violation: {bypass_json}"
    );

    // Revoke BYPASSRLS, grant CREATEROLE -> store-certify MUST refuse.
    content
        .run_sql_socket(
            content.superuser(),
            content.database(),
            &format!("ALTER ROLE \"{runtime_user}\" NOBYPASSRLS CREATEROLE"),
        )
        .expect("grant CREATEROLE");
    let (cr_out, cr_json) = run_umbel_json(ws.path(), &["call", "store-certify", "backend=pg"]);
    assert_no_secrets_leaked(&cr_out, &secrets);
    assert!(
        !cr_out.status.success() && cr_json["success"] == json!(false),
        "store-certify must refuse CREATEROLE runtime role: {cr_json}"
    );
    assert!(
        cr_json["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("CREATEROLE"),
        "error should name CREATEROLE violation: {cr_json}"
    );

    // Zero certifications should have been recorded.
    let count = content
        .run_sql_socket(
            content.superuser(),
            content.database(),
            "SELECT count(*) FROM umbel_meta.certifications",
        )
        .expect("count certifications");
    assert_eq!(count.trim(), "0", "failed certify must not write a report");

    // Restore least privilege and check honest `files` keyring erasure horizon in `workspace-show`.
    content
        .run_sql_socket(
            content.superuser(),
            content.database(),
            &format!("ALTER ROLE \"{runtime_user}\" NOCREATEROLE"),
        )
        .expect("revoke CREATEROLE");

    let (_, op_ws) = run_umbel_json(ws.path(), &["call", "workspace-show"]);
    assert_eq!(op_ws["success"], json!(true), "{op_ws}");
    let main_space = op_ws["data"]["spaces"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == "main")
        .expect("main space");
    let horizon = &main_space["erasureHorizon"];
    assert_eq!(horizon["keyring"], json!("files"));
    assert_eq!(horizon["rotateHours"], json!(12));
    assert_eq!(horizon["recoveryDays"], json!(14));
    assert_eq!(horizon["unboundedFileCopies"], json!(true));
    let statement = horizon["statement"].as_str().unwrap();
    assert!(
        statement.contains("state/keys/"),
        "files keyring horizon must name the unbounded state/keys/ caveat: {statement}"
    );

    // Controlled cleanup failure: block dropping scratch `us_*` schemas via an event trigger so
    // `cleanup_scratch()` fails, and assert `store-certify` fails WITHOUT publishing a passing
    // certification report into `umbel_meta.certifications`.
    content
        .run_sql_socket(
            content.superuser(),
            content.database(),
            "CREATE OR REPLACE FUNCTION block_scratch_drop() RETURNS event_trigger LANGUAGE plpgsql AS $$ \
             DECLARE obj record; \
             BEGIN \
               FOR obj IN SELECT * FROM pg_event_trigger_dropped_objects() LOOP \
                 IF obj.object_type = 'schema' AND obj.object_identity LIKE 'us_%' THEN \
                   RAISE EXCEPTION 'controlled scratch schema drop failure: %', obj.object_identity; \
                 END IF; \
               END LOOP; \
             END; \
             $$; \
             CREATE EVENT TRIGGER block_scratch_drop_trig ON sql_drop EXECUTE FUNCTION block_scratch_drop();",
        )
        .expect("install scratch-drop blocking event trigger");

    let (fail_out, fail_json) = run_umbel_json(ws.path(), &["call", "store-certify", "backend=pg"]);
    assert_no_secrets_leaked(&fail_out, &secrets);
    assert!(
        !fail_out.status.success() && fail_json["success"] == json!(false),
        "store-certify must fail when scratch cleanup fails: {fail_json}"
    );
    let fail_msg = fail_json["error"]["message"].as_str().unwrap_or("");
    assert!(
        fail_msg.contains("scratch") || fail_msg.contains("cleanup") || fail_msg.contains("drop"),
        "error should report scratch cleanup failure: {fail_json}"
    );
    let cert_count_after_cleanup_fail = content
        .run_sql_socket(
            content.superuser(),
            content.database(),
            "SELECT count(*) FROM umbel_meta.certifications",
        )
        .expect("count certifications after cleanup failure");
    assert_eq!(
        cert_count_after_cleanup_fail.trim(),
        "0",
        "store-certify must never publish a passing report when scratch cleanup fails"
    );

    // Even when PG schema drop was blocked, files-keyring scratch `certify:*` long-lived keys must
    // have been cleaned up from `state/keys/keyring/long_lived/`.
    let ll_dir = ws.path().join("state/keys/keyring/long_lived");
    if ll_dir.is_dir() {
        let certify_hex_prefix = umbel_store_postgres::encode_hex(b"certify:");
        let leftover: Vec<String> = std::fs::read_dir(&ll_dir)
            .expect("read files keyring long_lived dir")
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with(&certify_hex_prefix))
            .collect();
        assert!(
            leftover.is_empty(),
            "files keyring must clean up scratch certify:* long-lived keys; found: {leftover:?}"
        );
    }

    content
        .run_sql_socket(
            content.superuser(),
            content.database(),
            "DROP EVENT TRIGGER block_scratch_drop_trig; DROP FUNCTION block_scratch_drop();",
        )
        .expect("remove scratch-drop blocking event trigger");
}

/// Regression stress test for #3767 and #3846: repeatedly spawns concurrent
/// `umbel store certify --child` writer processes and one-shot `umbel call store-init` CLI
/// invocations against PostgreSQL + SoftHSM to verify clean `PgRuntime` / SoftHSM teardown with
/// zero heap-corruption aborts on process exit.
#[test]
fn certify_child_and_cli_teardown_under_softhsm() {
    use std::io::Write as _;
    use std::process::{Command, Stdio};
    use umbel_store::conformance::{ENV_COUNT, ENV_ID, ENV_WRITER, WROTE_PREFIX};

    run_with_isolated_softhsm(
        "certify::certify_child_and_cli_teardown_under_softhsm",
        |hsm| {
            let [content, keyring] = PgCluster::start_many().expect("start PostgreSQL clusters");
            let toml = render_pg_toml(&PgTomlOptions {
                content: &content,
                pg_keyring: Some((&keyring, &hsm)),
                deletion_delay_days: 7,
                rotate_hours: Some(24),
                recovery_days: Some(30),
                deployment_state: None,
                extra_toml: "",
            });
            let ws = write_workspace(&toml);

            // Exercise non-`--child` CLI exit (including `wait_for_pg_runtimes_exit`) repeatedly.
            for round in 0..4 {
                let (out, json) = run_umbel_json(ws.path(), &["call", "store-init", "backend=pg"]);
                assert!(
                    out.status.success() && json["success"] == json!(true),
                    "store-init round {round} failed (status={:?}): stdout={} stderr={}",
                    out.status,
                    String::from_utf8_lossy(&out.stdout),
                    String::from_utf8_lossy(&out.stderr),
                );
            }
            assert!(
                !ws.path().join("state/keys").exists(),
                "store-init must not create state/keys/"
            );
            assert!(
                !ws.path().join("state/spaces").exists(),
                "store-init must not create state/spaces/"
            );

            let schema_name = content
                .run_sql_socket(
                    content.superuser(),
                    content.database(),
                    "SELECT schema_name FROM umbel_meta.spaces LIMIT 1",
                )
                .expect("query main space schema")
                .trim()
                .to_owned();
            assert!(
                schema_name.starts_with("us_"),
                "unexpected schema name `{schema_name}`"
            );

            let scratch_dir = tempfile::tempdir().expect("scratch dir");
            let descriptor = json!({
                "workspace": ws.path(),
                "backend_id": "pg",
                "space_id": "main",
                "schema_name": schema_name,
            });
            std::fs::write(
                scratch_dir.path().join("certify-space.json"),
                serde_json::to_vec(&descriptor).expect("serialize descriptor"),
            )
            .expect("write certify-space.json");

            let bin = env!("CARGO_BIN_EXE_umbel");
            // 8 rounds × 2 concurrent writer processes = 16 full child startup + SoftHSM + teardown cycles.
            for round in 0..8 {
                let mut children = Vec::with_capacity(2);
                for side in ["a", "b"] {
                    let mut child = Command::new(bin)
                        .arg("--workspace")
                        .arg(ws.path())
                        .args(["store", "certify", "--child"])
                        .env(ENV_WRITER, scratch_dir.path())
                        .env(ENV_ID, format!("r{round}{side}"))
                        .env(ENV_COUNT, "10")
                        .stdin(Stdio::piped())
                        .stdout(Stdio::piped())
                        .stderr(Stdio::piped())
                        .spawn()
                        .expect("spawn certify child");
                    if let Some(mut stdin) = child.stdin.take() {
                        stdin.write_all(b"go\n").expect("write go");
                    }
                    children.push((side, child));
                }
                for (side, child) in children {
                    let output = child.wait_with_output().expect("wait certify child");
                    let stdout = String::from_utf8_lossy(&output.stdout);
                    let stderr = String::from_utf8_lossy(&output.stderr);
                    assert!(
                        output.status.success(),
                        "certify child round {round}{side} failed (status={:?}): stderr={stderr}",
                        output.status
                    );
                    let wrote = stdout
                        .lines()
                        .filter(|l| l.starts_with(WROTE_PREFIX))
                        .count();
                    assert_eq!(
                        wrote, 10,
                        "certify child round {round}{side} wrote {wrote} lines: stdout={stdout}"
                    );
                }
            }
            assert!(
                !ws.path().join("state/keys").exists(),
                "store certify --child must not create state/keys/"
            );
            assert!(
                !ws.path().join("state/spaces").exists(),
                "store certify --child must not create state/spaces/"
            );
        },
    );
}

fn copy_tree(src: &Path, dst: &Path) {
    std::fs::create_dir_all(dst).expect("create dst dir");
    for entry in std::fs::read_dir(src).expect("read src dir") {
        let entry = entry.expect("dir entry");
        let ty = entry.file_type().expect("file type");
        let target = dst.join(entry.file_name());
        if ty.is_dir() {
            copy_tree(&entry.path(), &target);
        } else if ty.is_file() {
            std::fs::copy(entry.path(), &target).expect("copy file");
        }
    }
}
