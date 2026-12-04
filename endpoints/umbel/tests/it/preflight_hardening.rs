//! Regression tests for backend command preflight error precedence, live `attest` key
//! invalidation of `VerifiedCertMemo`, and malformed `report_json` precedence over key-load errors.

use std::fmt::Write as _;
use std::path::Path;

use afd::{Actor, ActorKind, CommandInterface, CommandResult};
use serde_json::{Value, json};
use umbel::plugins::sdk;
use umbel::{Host, HostBuilder};
use umbel_store::conformance::CertificationScope;
use umbel_store_postgres::{ATTEST_KEY, KeyringBackend};
use umbel_testkit_pg::PgCluster;

use crate::backends_pg::{
    PgTomlOptions, render_pg_toml, run_umbel_json, run_with_isolated_softhsm,
    seed_signed_certification, toml_str, write_workspace,
};
use crate::support::store::StoreProbe;
use crate::support::{self, Scripted};

const SP_PLUGIN_TOML: &str = r#"[spaces.main.collections.notes]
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

/// Simultaneous failure: `pg` (assigned to `main`) is uncertified AND a second declared but
/// unassigned backend `colocated` shares the keyring cluster. Declared-backend separation MUST
/// run first: non-operators receive sanitized `STORE_UNAVAILABLE` (not `STORE_BACKEND_UNCERTIFIED`)
/// and operators receive the separation diagnostic.
#[test]
fn separation_failure_precedes_uncertified_backend_for_operator_and_non_operator() {
    run_with_isolated_softhsm(
        "preflight_hardening::separation_failure_precedes_uncertified_backend_for_operator_and_non_operator",
        |hsm| {
            let content = PgCluster::start().expect("start content PG cluster");
            let keyring = PgCluster::start().expect("start keyring PG cluster");

            // Initialize `pg` + `keyring` cleanly first (leaving `pg` uncertified).
            let init_toml = render_pg_toml(&PgTomlOptions {
                content: &content,
                pg_keyring: Some((&keyring, &hsm)),
                deletion_delay_days: 7,
                rotate_hours: Some(24),
                recovery_days: Some(30),
                deployment_state: None,
                extra_toml: "",
            });
            let ws_init = write_workspace(&init_toml);
            let (init_out, init_json) = run_umbel_json(ws_init.path(), &["call", "store-init"]);
            assert!(
                init_out.status.success() && init_json["success"] == json!(true),
                "store-init failed: {init_json}"
            );

            // Add an unassigned declared backend `colocated` pointing at the keyring cluster.
            let mut colocated_extra = String::from(SP_PLUGIN_TOML);
            let _ = writeln!(colocated_extra, "\n[backends.colocated]");
            let _ = writeln!(colocated_extra, "kind = \"postgres\"");
            let _ = writeln!(colocated_extra, "host = {}", toml_str(keyring.host()));
            let _ = writeln!(colocated_extra, "port = {}", keyring.port());
            let _ = writeln!(
                colocated_extra,
                "database = {}",
                toml_str(keyring.database())
            );
            let _ = writeln!(
                colocated_extra,
                "user = {}",
                toml_str(keyring.runtime().user())
            );
            let _ = writeln!(
                colocated_extra,
                "password_file = {}",
                toml_str(&keyring.runtime().password_file().display().to_string())
            );
            let _ = writeln!(
                colocated_extra,
                "admin_user = {}",
                toml_str(keyring.admin().user())
            );
            let _ = writeln!(
                colocated_extra,
                "admin_password_file = {}",
                toml_str(&keyring.admin().password_file().display().to_string())
            );
            let _ = writeln!(
                colocated_extra,
                "ca_file = {}",
                toml_str(&keyring.tls().ca_file().display().to_string())
            );

            let full_toml = render_pg_toml(&PgTomlOptions {
                content: &content,
                pg_keyring: Some((&keyring, &hsm)),
                deletion_delay_days: 7,
                rotate_hours: Some(24),
                recovery_days: Some(30),
                deployment_state: None,
                extra_toml: &colocated_extra,
            });
            let ws = write_workspace(&full_toml);
            let host = host_with_probe(ws.path());
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("tokio runtime");

            // Non-operator MUST receive sanitized `STORE_UNAVAILABLE` (NEVER
            // `STORE_BACKEND_UNCERTIFIED`, NO details, NO backend or cluster identifier).
            let agent_res = rt.block_on(call_as(
                &host,
                Actor::new(ActorKind::Agent).with_id("reader-bot"),
                Some(CommandInterface::Mcp),
                "sp-read",
                json!({"space": "main", "op": "doc-list"}),
            ));
            assert!(!agent_res.success);
            let err = agent_res.error.as_ref().expect("agent error");
            assert_eq!(
                err.code, "STORE_UNAVAILABLE",
                "separation failure must precede STORE_BACKEND_UNCERTIFIED for non-operators: {err:?}"
            );
            assert!(
                err.details.is_none(),
                "non-operator separation error must remain sanitized: {err:?}"
            );
            assert!(
                !err.message.contains("system_identifier") && !err.message.contains("colocated"),
                "non-operator error message must not leak cluster/backend details: {}",
                err.message
            );

            // Operator CLI call MUST receive the separation diagnostic rather than
            // `STORE_BACKEND_UNCERTIFIED`.
            let op_run = rt.block_on(cli_probe(
                ws.path(),
                &["call", "sp-read", "space=main", "op=doc-list"],
            ));
            assert_ne!(op_run.code, 0);
            let op_json = op_run.json();
            assert_ne!(
                op_json["error"]["code"],
                json!("STORE_BACKEND_UNCERTIFIED"),
                "operator must see separation failure before uncertified: {op_json}"
            );
            assert!(
                op_json["error"]["message"]
                    .as_str()
                    .is_some_and(|m| m.contains("system_identifier")),
                "operator error must carry separation diagnostic: {op_json}"
            );
        },
    );
}

/// 1. Rotating `attest` out-of-band MUST invalidate `VerifiedCertMemo` immediately even while the
///    host's 30-second `KeyringCache` is warm.
/// 2. Malformed or non-object `report_json` MUST still return `STORE_CORRUPT` (`CertFailure::Tampered`)
///    even when loading `attest` from the keyring fails.
#[test]
fn cert_memo_invalidates_on_attest_rotation_and_malformed_json_precedes_key_error() {
    run_with_isolated_softhsm(
        "preflight_hardening::cert_memo_invalidates_on_attest_rotation_and_malformed_json_precedes_key_error",
        |hsm| {
            let content = PgCluster::start().expect("start content PG cluster");
            let keyring = PgCluster::start().expect("start keyring PG cluster");

            let toml = render_pg_toml(&PgTomlOptions {
                content: &content,
                pg_keyring: Some((&keyring, &hsm)),
                deletion_delay_days: 7,
                rotate_hours: Some(24),
                recovery_days: Some(30),
                deployment_state: None,
                extra_toml: SP_PLUGIN_TOML,
            });
            let ws = write_workspace(&toml);
            let (init_out, init_json) = run_umbel_json(ws.path(), &["call", "store-init"]);
            assert!(
                init_out.status.success() && init_json["success"] == json!(true),
                "store-init failed: {init_json}"
            );
            seed_signed_certification(
                &content,
                &keyring,
                &hsm,
                CertificationScope::Full,
                1_750_000_000_000,
            );

            let host = host_with_probe(ws.path());
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("tokio runtime");

            // Warm both `VerifiedCertMemo` and the host's 30-second `KeyringCache`.
            let warm_ok = rt.block_on(call_as(
                &host,
                Actor::new(ActorKind::Agent).with_id("reader"),
                Some(CommandInterface::Mcp),
                "sp-read",
                json!({"space": "main", "op": "doc-list"}),
            ));
            assert!(
                warm_ok.success,
                "initial certified call must succeed: {warm_ok:?}"
            );

            // Delete `attest` WITHOUT incrementing `umbel_keyring.state.generation`: the warm
            // host MUST still fail closed immediately rather than serving a memo hit from cached
            // key material within the 30-second verification interval.
            keyring
                .run_sql_socket(
                    keyring.superuser(),
                    keyring.database(),
                    "DELETE FROM umbel_keyring.long_lived_keys WHERE name = 'attest';",
                )
                .expect("delete attest without generation bump");
            let after_del_no_bump = rt.block_on(call_as(
                &host,
                Actor::new(ActorKind::Agent).with_id("reader"),
                Some(CommandInterface::Mcp),
                "sp-read",
                json!({"space": "main", "op": "doc-list"}),
            ));
            assert!(
                !after_del_no_bump.success,
                "warm host must reject certification after attest disappears even without generation bump"
            );
            assert_eq!(
                after_del_no_bump.error.as_ref().expect("err").code,
                "STORE_UNAVAILABLE",
                "missing attest key maps to sanitized STORE_UNAVAILABLE for non-operator: {after_del_no_bump:?}"
            );

            // Mint a replacement `attest` key and verify the warm host rejects the old report as
            // `STORE_CORRUPT` without waiting 30 seconds for `KeyringCache::reload_interval`.
            let kr_pool = crate::backends_pg::runtime_pool(&keyring);
            let ks =
                umbel_store_postgres::Pkcs11KeyService::open(umbel_store_postgres::Pkcs11Config {
                    module_path: hsm.module_path.clone(),
                    token_label: hsm.token_label.clone(),
                    pin: zeroize::Zeroizing::new(hsm.pin.clone()),
                    deletion_delay_days: 7,
                })
                .expect("open pkcs11");
            let pg_kr =
                umbel_store_postgres::PostgresKeyring::new(kr_pool, std::sync::Arc::new(ks));
            let _ = pg_kr
                .get_or_create_long_lived(ATTEST_KEY)
                .expect("mint rotated attest key");

            let after_rot = rt.block_on(call_as(
                &host,
                Actor::new(ActorKind::Agent).with_id("reader"),
                Some(CommandInterface::Mcp),
                "sp-read",
                json!({"space": "main", "op": "doc-list"}),
            ));
            assert!(
                !after_rot.success,
                "rotated attest key must invalidate cert memo"
            );
            assert_eq!(
                after_rot.error.as_ref().expect("err").code,
                "STORE_CORRUPT",
                "rotated attest key must fail closed with STORE_CORRUPT: {after_rot:?}"
            );

            // Delete `attest` WITHOUT incrementing generation while corrupting `report_json` to
            // invalid/non-object JSON: structural `Tampered` (`STORE_CORRUPT`) MUST take
            // precedence over the missing `attest` key error.
            keyring
                .run_sql_socket(
                    keyring.superuser(),
                    keyring.database(),
                    "DELETE FROM umbel_keyring.long_lived_keys WHERE name = 'attest';",
                )
                .expect("remove attest key without generation bump");

            for (label, sql_bytes) in [
                ("malformed JSON", "E'\\\\x7b6e6f742d6a736f6e'::bytea"),
                ("non-object JSON array", "E'\\\\x5b5d'::bytea"),
            ] {
                content
                    .run_sql_socket(
                        content.superuser(),
                        content.database(),
                        &format!("UPDATE umbel_meta.certifications SET report_json = {sql_bytes};"),
                    )
                    .expect("corrupt report_json");
                let res = rt.block_on(call_as(
                    &host,
                    Actor::new(ActorKind::Agent).with_id("reader"),
                    Some(CommandInterface::Mcp),
                    "sp-read",
                    json!({"space": "main", "op": "doc-list"}),
                ));
                assert!(!res.success, "{label}: must fail");
                assert_eq!(
                    res.error.as_ref().expect("err").code,
                    "STORE_CORRUPT",
                    "{label}: malformed/non-object report_json must return STORE_CORRUPT even when attest key is missing: {res:?}"
                );
            }
        },
    );
}
