//! Integration tests for phase 6 step 9 (#3317): shared deployments (`deployment.instances =
//! "shared"`), multi-instance startup guards (`deployment.local_state`, `deployment.config` config
//! digest & minor-version compatibility, `deployment.clock` skew warning), in-memory host keys
//! without `state/keys/`, cross-instance `@state` sharing (events, cursors, nonces, limits,
//! person, tasks, usage), and `store-move --state --to <backend>` end-to-end with secret hygiene.

use std::fmt::Write as _;
use std::path::Path;
use std::sync::Arc;

use afd::{Actor, ActorKind, CommandInterface, fixed_clock};
use serde_json::{Map, Value, json};
use umbel::plugins::sdk;
use umbel::{Host, HostBuilder};
use umbel_store::conformance::CertificationScope;
use umbel_store::state::{
    LimitStore as _, NewDecision, NewLogin, NonceStore as _, PersonActorRef, PersonDecisionFor,
    PersonStore as _, Readable, TaskLimits, TaskRecord, TaskStatus, TaskStore as _, UsageQuery,
    UsageStore as _,
};
use umbel_store_embedded::state::{
    SqliteLimits, SqliteNonces, SqlitePerson, SqliteTasks, SqliteUsage,
};
use umbel_store_postgres::{
    Keyring, NAMING_KEY, PgStateContext, PgStateStores, Pkcs11Config, Pkcs11KeyService,
    PostgresKeyring, STATE_SPACE_NAME, SchemaName, encode_hex,
};
use umbel_testkit_pg::PgCluster;
use zeroize::Zeroizing;

use crate::backends_pg::{
    SoftHsmEnv, assert_no_secrets_leaked, collect_secrets, find_check, run_umbel_json,
    run_with_isolated_softhsm, runtime_pool, seed_signed_certification,
    seed_signed_certification_for_version, toml_str, write_workspace,
};
use crate::support::store::StoreProbe;
use crate::support::{self, Scripted};

fn render_shared_toml(
    content: &PgCluster,
    keyring: &PgCluster,
    hsm: &SoftHsmEnv,
    instances: &str,
    rotate_hours: u64,
    with_probe: bool,
) -> String {
    let mut s = String::new();
    let _ = writeln!(s, "config_version = 10");
    let _ = writeln!(s, "default_space = \"main\"");
    let _ = writeln!(s, "\n[principal]");
    let _ = writeln!(s, "local_id = \"corp/ops\"");
    let _ = writeln!(s, "\n[http]");
    let _ = writeln!(s, "bind = \"127.0.0.1:0\"");
    let _ = writeln!(s, "public_url = \"https://umbel.example.com/mcp\"");
    let _ = writeln!(s, "allowed_hosts = [\"umbel.example.com\"]");
    let _ = writeln!(s, "\n[auth]");
    let _ = writeln!(s, "mode = \"oauth\"");
    let _ = writeln!(s, "\n[auth.namespaces.corp]");
    let _ = writeln!(s, "\n[auth.issuers.corp-idp]");
    let _ = writeln!(s, "issuer = \"https://idp.example.com\"");
    let _ = writeln!(s, "access_tokens = true");
    let _ = writeln!(s, "namespace = \"corp\"");
    let _ = writeln!(s, "\n[deployment]");
    let _ = writeln!(s, "instances = {}", toml_str(instances));
    let _ = writeln!(s, "state = \"pg\"");
    let _ = writeln!(s, "\n[spaces.main]");
    let _ = writeln!(s, "backend = \"pg\"");
    if with_probe {
        let _ = writeln!(s, "\n[spaces.main.collections.notes]");
        let _ = writeln!(s, "root = \"spaces/main/notes\"");
        let _ = writeln!(s, "source = \"store\"");
    }
    let _ = writeln!(s, "\n[backends.pg]");
    let _ = writeln!(s, "kind = \"postgres\"");
    let _ = writeln!(s, "host = {}", toml_str(content.host()));
    let _ = writeln!(s, "port = {}", content.port());
    let _ = writeln!(s, "database = {}", toml_str(content.database()));
    let _ = writeln!(s, "user = {}", toml_str(content.runtime().user()));
    let _ = writeln!(
        s,
        "password_file = {}",
        toml_str(&content.runtime().password_file().display().to_string())
    );
    let _ = writeln!(s, "admin_user = {}", toml_str(content.admin().user()));
    let _ = writeln!(
        s,
        "admin_password_file = {}",
        toml_str(&content.admin().password_file().display().to_string())
    );
    let _ = writeln!(
        s,
        "ca_file = {}",
        toml_str(&content.tls().ca_file().display().to_string())
    );
    let _ = writeln!(s, "\n[backends.pg.epochs]");
    let _ = writeln!(s, "rotate_hours = {rotate_hours}");
    let _ = writeln!(s, "recovery_days = 30");

    let _ = writeln!(s, "\n[keyring]");
    let _ = writeln!(s, "kind = \"postgres\"");
    let _ = writeln!(s, "host = {}", toml_str(keyring.host()));
    let _ = writeln!(s, "port = {}", keyring.port());
    let _ = writeln!(s, "database = {}", toml_str(keyring.database()));
    let _ = writeln!(s, "user = {}", toml_str(keyring.runtime().user()));
    let _ = writeln!(
        s,
        "password_file = {}",
        toml_str(&keyring.runtime().password_file().display().to_string())
    );
    let _ = writeln!(s, "admin_user = {}", toml_str(keyring.admin().user()));
    let _ = writeln!(
        s,
        "admin_password_file = {}",
        toml_str(&keyring.admin().password_file().display().to_string())
    );
    let _ = writeln!(
        s,
        "ca_file = {}",
        toml_str(&keyring.tls().ca_file().display().to_string())
    );
    let _ = writeln!(s, "\n[keyring.key_service]");
    let _ = writeln!(s, "kind = \"pkcs11\"");
    let _ = writeln!(
        s,
        "module = {}",
        toml_str(&hsm.module_path.display().to_string())
    );
    let _ = writeln!(s, "token_label = {}", toml_str(&hsm.token_label));
    let _ = writeln!(
        s,
        "pin_file = {}",
        toml_str(&hsm.pin_file.display().to_string())
    );
    let _ = writeln!(s, "deletion_delay_days = 7");

    if with_probe {
        let _ = writeln!(
            s,
            r#"
[plugins]
enabled = ["sp"]

[plugins.sp]
source = "compiled:sp"

[plugins.sp.grants.documents_write]
allow = ["main/*"]
[plugins.sp.grants.records_write]
allow = ["main"]
"#
        );
    }
    s
}

fn assert_no_local_state_files(root: &Path) {
    let state = root.join("state");
    for rel in [
        "keys",
        "shared",
        "usage",
        "journal",
        "journal.jsonl",
        "spaces",
        "moved.json",
    ] {
        let p = state.join(rel);
        assert!(
            !p.exists(),
            "shared deployment must not create local state path {}",
            p.display()
        );
    }
}

fn doc_probe() -> StoreProbe {
    StoreProbe::with_grants(
        &["documents", "documents_write", "records", "records_write"],
        true,
    )
}

fn host_with_probe(dir: &Path) -> Host {
    HostBuilder::open(dir)
        .expect("open workspace")
        .with_compiled(sdk(doc_probe()))
        .seal()
        .expect("seal host")
}

fn bump_minor(version: &str, delta: u64) -> String {
    let core = version.split(['-', '+']).next().unwrap_or(version);
    let mut parts = core.split('.');
    let major: u64 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    let minor: u64 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    format!("{major}.{}.0", minor + delta)
}

/// Multi-instance `deployment.instances = "shared"` end-to-end test:
/// - `store-init` works via CLI on a brand-new `shared` workspace before `seal` can open `@state`;
/// - two separate workspace directories share one PostgreSQL `@state` + keyring with ZERO local
///   state files (`state/keys/`, `state/shared/`, `state/usage/`, `state/journal.jsonl`,
///   `state/spaces/`) ever created on either host;
/// - both hosts load identical in-memory 32-byte host keys (`approval`, `confirmation`, `limits`,
///   `cursor`, `person`, `relay`);
/// - multi-instance startup guards: identical config & +1 minor version admitted, +2 minor version
///   refused (`deployment.config`), mismatched config digest refused (`deployment.config`),
///   leftover local state file refused (`deployment.local_state`);
/// - doctor checks: `deployment.local_state`, `deployment.config`, `deployment.clock` (pass when
///   aligned, warn when skewed > 5s), `@state` RLS in `backends.rls`, `@state` epoch in
///   `store.epochs`;
/// - cross-instance shared journal + events + cursors: write on instance A -> read and acknowledge
///   on instance B -> instance A sees B's acknowledged cursor.
#[test]
fn shared_deployment_multi_instance_startup_guards_and_doctor() {
    run_with_isolated_softhsm(
        "deployment::shared_deployment_multi_instance_startup_guards_and_doctor",
        |hsm| {
            let [content, keyring] = PgCluster::start_many().expect("start PostgreSQL clusters");
            let secrets = collect_secrets(&content, Some(&keyring), Some(&hsm));

            let shared_toml = render_shared_toml(&content, &keyring, &hsm, "shared", 24, true);
            let ws_a = write_workspace(&shared_toml);
            let ws_b = write_workspace(&shared_toml);
            std::fs::create_dir_all(ws_a.path().join("spaces/main/notes")).unwrap();
            std::fs::create_dir_all(ws_b.path().join("spaces/main/notes")).unwrap();

            // 1. CLI `store-init` works on an uninitialized `shared` workspace before `seal` can
            //    open `@state`, creates both `main` and `@state`, and leaks no secrets.
            let (init_out, init_json) = run_umbel_json(ws_a.path(), &["call", "store-init"]);
            assert_no_secrets_leaked(&init_out, &secrets);
            assert!(
                init_out.status.success() && init_json["success"] == json!(true),
                "shared store-init failed: {init_json}"
            );
            let state_schema = init_json["data"]["backends"][0]["state"]["schema"]
                .as_str()
                .expect("shared store-init must provision @state schema")
                .to_owned();
            assert!(
                state_schema.starts_with("us_"),
                "shared store-init must provision @state: {init_json}"
            );

            // Before Full certification, sealing a `shared` workspace fails closed.
            let uncert_err = match HostBuilder::open(ws_a.path())
                .unwrap()
                .with_compiled(sdk(doc_probe()))
                .seal()
            {
                Ok(_) => panic!("uncertified shared host must refuse to seal"),
                Err(err) => err,
            };
            assert_eq!(uncert_err.code(), "STORE_BACKEND_UNCERTIFIED");

            // Seed a valid MAC-signed `Full` certification report.
            let now_ms = chrono::Utc::now().timestamp_millis();
            seed_signed_certification(&content, &keyring, &hsm, CertificationScope::Full, now_ms);

            // 2. Seal two separate hosts (`ws_a`, `ws_b`): ZERO local state files, identical 6 keys.
            let host_a = host_with_probe(ws_a.path());
            let host_b = host_with_probe(ws_b.path());
            assert_no_local_state_files(ws_a.path());
            assert_no_local_state_files(ws_b.path());

            assert_eq!(
                host_a.workspace().approval_key().unwrap(),
                host_b.workspace().approval_key().unwrap()
            );
            assert_eq!(
                host_a.workspace().confirmation_key().unwrap(),
                host_b.workspace().confirmation_key().unwrap()
            );
            assert_eq!(
                host_a.workspace().limits_key().unwrap(),
                host_b.workspace().limits_key().unwrap()
            );
            assert_eq!(
                host_a.workspace().cursor_key().unwrap(),
                host_b.workspace().cursor_key().unwrap()
            );
            assert_eq!(
                host_a.workspace().person_key().unwrap(),
                host_b.workspace().person_key().unwrap()
            );
            assert_eq!(
                host_a.workspace().relay_key().unwrap(),
                host_b.workspace().relay_key().unwrap()
            );
            assert_eq!(host_a.workspace().approval_key().unwrap().len(), 32);

            // 3. Multi-instance startup guards (`deployment.config`, `deployment.local_state`).
            // Preflight `check_backends_at_start()` checks compatibility without registering;
            // building and dropping an unserved `HttpServer` leaves zero live instances.
            host_a
                .check_backends_at_start()
                .expect("instance A startup preflight must pass");
            {
                let unserved = host_a.http_server().expect("build unserved server");
                drop(unserved);
            }
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("tokio runtime");
            let server_a = host_a.http_server().expect("build live http_server for A");
            let (stop_a_tx, stop_a_rx) = tokio::sync::oneshot::channel::<()>();
            let listener = rt
                .block_on(tokio::net::TcpListener::bind("127.0.0.1:0"))
                .unwrap();
            let handle_a = rt.spawn(async move {
                server_a
                    .serve(listener, async move {
                        let _ = stop_a_rx.await;
                    })
                    .await
            });
            // Poll with a bounded timeout until `server_a.serve()` has registered its live lease.
            let plus2_ver = bump_minor(env!("CARGO_PKG_VERSION"), 2);
            let host_plus2 = HostBuilder::open(ws_b.path())
                .unwrap()
                .with_compiled(sdk(doc_probe()))
                .with_binary_version(&plus2_ver)
                .seal()
                .unwrap();
            let reg_deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            let ver_err = loop {
                if let Err(err) = host_plus2.check_backends_at_start() {
                    break err;
                }
                assert!(
                    std::time::Instant::now() < reg_deadline,
                    "timed out waiting for server_a to register its shared serving lease"
                );
                rt.block_on(async {
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                });
            };
            assert!(
                ver_err.message().contains("deployment.config"),
                "version refusal must name deployment.config: {ver_err}"
            );

            host_b
                .check_backends_at_start()
                .expect("instance B with identical config must pass alongside live instance A");

            // +1 minor release is accepted (rolling upgrade window).
            let plus1_ver = bump_minor(env!("CARGO_PKG_VERSION"), 1);
            let host_plus1 = HostBuilder::open(ws_b.path())
                .unwrap()
                .with_compiled(sdk(doc_probe()))
                .with_binary_version(&plus1_ver)
                .seal()
                .unwrap();
            host_plus1
                .check_backends_at_start()
                .expect("+1 minor release must be compatible with live peers");

            // Astra B1: Seed a pending key destruction (`state = 'destroying'`) in the keyring and
            // prove an incompatible peer (`rotate_hours = 48` vs `24`) running the full seal ->
            // preflight -> http_server path is REFUSED naming `deployment.config` WITHOUT resuming
            // or mutating the pending destruction!
            keyring
                .run_sql_socket(
                    keyring.superuser(),
                    keyring.database(),
                    "INSERT INTO umbel_keyring.period_keys (backend_id, period_id, key_handle, state, created_at) \
                     VALUES ('pg', 99999, 'umbel-p-pending-guard-test', 'destroying', 1000);",
                )
                .expect("seed pending destruction guard row");
            let bad_cfg_toml = render_shared_toml(&content, &keyring, &hsm, "shared", 48, true);
            let ws_bad_cfg = write_workspace(&bad_cfg_toml);
            std::fs::create_dir_all(ws_bad_cfg.path().join("spaces/main/notes")).unwrap();
            let host_bad_cfg = host_with_probe(ws_bad_cfg.path());
            let cfg_err = host_bad_cfg
                .check_backends_at_start()
                .expect_err("mismatched config digest must be refused at start");
            assert!(
                cfg_err.message().contains("deployment.config"),
                "config refusal must name deployment.config: {cfg_err}"
            );
            assert!(
                host_bad_cfg.http_server().is_err(),
                "incompatible peer http_server() must also fail closed"
            );
            let pending_state = keyring
                .run_sql_socket(
                    keyring.superuser(),
                    keyring.database(),
                    "SELECT state FROM umbel_keyring.period_keys WHERE backend_id = 'pg' AND period_id = 99999;",
                )
                .expect("query pending destruction guard row");
            assert_eq!(
                pending_state.trim(),
                "destroying",
                "incompatible peer MUST NOT resume pending key destructions during seal or refused startup"
            );
            keyring
                .run_sql_socket(
                    keyring.superuser(),
                    keyring.database(),
                    "DELETE FROM umbel_keyring.period_keys WHERE backend_id = 'pg' AND period_id = 99999;",
                )
                .expect("clean up pending destruction guard row");

            // Mismatched `principal.local_id`, `mcp.instructions`, and `mcp.tools_list_ttl_ms`
            // are each reflected in `deployment_config_digest` and REFUSED at start.
            for (label, peer_toml) in [
                (
                    "principal.local_id",
                    shared_toml.replace("local_id = \"corp/ops\"", "local_id = \"corp/other\""),
                ),
                (
                    "mcp.instructions",
                    format!(
                        "{shared_toml}\n[mcp]\ninstructions = \"peer-specific instructions\"\n"
                    ),
                ),
                (
                    "mcp.tools_list_ttl_ms",
                    format!("{shared_toml}\n[mcp]\ntools_list_ttl_ms = 60000\n"),
                ),
            ] {
                let ws_peer = write_workspace(&peer_toml);
                std::fs::create_dir_all(ws_peer.path().join("spaces/main/notes")).unwrap();
                let host_peer = host_with_probe(ws_peer.path());
                let err = host_peer
                    .check_backends_at_start()
                    .expect_err(&format!("mismatched {label} must be refused at start"));
                assert!(
                    err.message().contains("deployment.config"),
                    "{label} refusal must name deployment.config: {err}"
                );
            }

            // Leftover local state file is REFUSED at start AND fails doctor `deployment.local_state`.
            let ws_dirty = write_workspace(&shared_toml);
            std::fs::create_dir_all(ws_dirty.path().join("spaces/main/notes")).unwrap();
            std::fs::create_dir_all(ws_dirty.path().join("state/keys")).unwrap();
            std::fs::write(
                ws_dirty.path().join("state/keys/approval.key"),
                [0x5au8; 32],
            )
            .unwrap();
            let dirty_err = HostBuilder::open(ws_dirty.path())
                .unwrap()
                .with_compiled(sdk(doc_probe()))
                .seal()
                .err()
                .expect("leftover local state must fail seal()");
            assert!(
                dirty_err.message().contains("deployment.local_state"),
                "local-state refusal must name deployment.local_state: {dirty_err}"
            );

            // 4. Doctor checks on clean `ws_a` (pass), `ws_dirty` (fail local_state), and skewed
            //    clock (warn `deployment.clock`).
            let doc_clean = rt
                .block_on(support::cli_with(
                    ws_a.path(),
                    &["call", "workspace-doctor"],
                    Scripted::no_terminal(),
                    |b| b.with_compiled(sdk(doc_probe())),
                ))
                .json();
            let _ = stop_a_tx.send(());
            rt.block_on(async {
                handle_a.await.unwrap().expect("clean shutdown of server_a");
            });
            assert_eq!(
                find_check(&doc_clean, "deployment.local_state")["status"],
                json!("pass")
            );
            assert_eq!(
                find_check(&doc_clean, "deployment.config")["status"],
                json!("pass")
            );
            assert_eq!(
                find_check(&doc_clean, "deployment.clock")["status"],
                json!("pass")
            );
            assert_eq!(
                find_check(&doc_clean, "backends.rls")["status"],
                json!("pass")
            );
            assert_eq!(
                find_check(&doc_clean, "store.epochs")["status"],
                json!("pass")
            );
            assert_eq!(
                find_check(&doc_clean, "backends.certified")["status"],
                json!("pass")
            );

            let doc_dirty = rt
                .block_on(support::cli_with(
                    ws_dirty.path(),
                    &["call", "workspace-doctor"],
                    Scripted::no_terminal(),
                    |b| b.with_compiled(sdk(doc_probe())),
                ))
                .json();
            assert_eq!(
                find_check(&doc_dirty, "deployment.local_state")["status"],
                json!("fail")
            );

            // Clock skewed by +30 seconds warns `deployment.clock`.
            let skewed_now = chrono::Utc::now().timestamp_millis() + 30_000;
            let doc_skewed = rt
                .block_on(support::cli_with(
                    ws_a.path(),
                    &["call", "workspace-doctor"],
                    Scripted::no_terminal(),
                    |b| {
                        b.with_compiled(sdk(doc_probe()))
                            .with_clock(fixed_clock(skewed_now))
                    },
                ))
                .json();
            assert_eq!(
                find_check(&doc_skewed, "deployment.clock")["status"],
                json!("warn"),
                "30s clock skew must warn deployment.clock: {doc_skewed}"
            );

            // 5. Cross-instance host state: write on instance A -> read & ack event on instance B
            //    -> instance A sees B's acknowledged cursor!
            let writer = Actor::new(ActorKind::Human).with_id("corp/ada");
            let put = rt.block_on(host_a.registry().execute(
                "sp-write",
                json!({
                    "space": "main",
                    "op": "doc-put",
                    "args": {"id": "notes/shared-doc", "text": "written on instance A", "access": ["space"]}
                }),
                Some(host_a.context(writer.clone()).with_interface(CommandInterface::Mcp)),
            ));
            assert!(put.success, "sp-write on instance A failed: {put:?}");

            let listed_b = rt.block_on(host_b.registry().execute(
                "event-list",
                json!({"space": "main"}),
                Some(host_b.context(writer.clone())),
            ));
            assert!(
                listed_b.success,
                "event-list on instance B failed: {listed_b:?}"
            );
            let b_data = listed_b.data.as_ref().unwrap();
            let events = b_data["events"].as_array().unwrap();
            assert_eq!(events.len(), 1, "instance B must see A's event: {b_data}");
            let cursor_b = b_data["cursor"].as_str().unwrap().to_owned();

            let ack_b = rt.block_on(host_b.registry().execute(
                "event-ack",
                json!({"space": "main", "cursor": cursor_b}),
                Some(host_b.context(writer.clone())),
            ));
            assert!(ack_b.success, "event-ack on instance B failed: {ack_b:?}");

            let listed_a = rt.block_on(host_a.registry().execute(
                "event-list",
                json!({"space": "main"}),
                Some(host_a.context(writer.clone())),
            ));
            assert!(
                listed_a.success,
                "event-list on instance A failed: {listed_a:?}"
            );
            let a_data = listed_a.data.as_ref().unwrap();
            assert_eq!(
                a_data["acknowledged"].as_str(),
                Some(cursor_b.as_str()),
                "instance A must see instance B's acknowledged cursor: {a_data}"
            );
            assert_eq!(a_data["events"].as_array().unwrap().len(), 0);

            // Astra B6 (round 10): `event-ack` MUST fail closed on a damaged sealed cursor row in
            // shared PostgreSQL `@state` instead of discarding the read error with `.ok()`,
            // substituting cursor 0, and overwriting tamper evidence!
            {
                let before_mirror = content
                    .run_sql_socket(
                        content.superuser(),
                        content.database(),
                        &format!(
                            "SELECT encode(sealed_mirror, 'hex') FROM {s}.cursors LIMIT 1;",
                            s = state_schema.as_str()
                        ),
                    )
                    .expect("snapshot cursor sealed_mirror");
                assert!(
                    !before_mirror.trim().is_empty(),
                    "expected stored cursor row in @state.cursors"
                );
                content
                    .run_sql_socket(
                        content.superuser(),
                        content.database(),
                        &format!(
                            "UPDATE {s}.cursors \
                             SET sealed_mirror = set_byte(sealed_mirror, 0, get_byte(sealed_mirror, 0) # 255);",
                            s = state_schema.as_str()
                        ),
                    )
                    .expect("tamper sealed_mirror in @state.cursors");
                let tampered_hex = content
                    .run_sql_socket(
                        content.superuser(),
                        content.database(),
                        &format!(
                            "SELECT encode(sealed_mirror, 'hex') FROM {s}.cursors LIMIT 1;",
                            s = state_schema.as_str()
                        ),
                    )
                    .expect("read tampered sealed_mirror");
                let damaged_list = rt.block_on(host_a.registry().execute(
                    "event-list",
                    json!({"space": "main"}),
                    Some(host_a.context(writer.clone())),
                ));
                assert_eq!(
                    damaged_list.error.as_ref().map(|e| e.code.as_str()),
                    Some("WORKSPACE_UNHEALTHY"),
                    "event-list must report damaged shared state: {damaged_list:?}"
                );
                let damaged_ack = rt.block_on(host_b.registry().execute(
                    "event-ack",
                    json!({"space": "main", "cursor": cursor_b}),
                    Some(host_b.context(writer.clone())),
                ));
                assert!(
                    !damaged_ack.success,
                    "event-ack MUST fail closed on a damaged sealed cursor: {damaged_ack:?}"
                );
                assert_eq!(
                    damaged_ack.error.as_ref().map(|e| e.code.as_str()),
                    Some("WORKSPACE_UNHEALTHY"),
                    "expected WORKSPACE_UNHEALTHY on damaged sealed cursor: {damaged_ack:?}"
                );
                assert!(
                    damaged_ack.error.as_ref().is_some_and(
                        |e| e.message.contains("damaged") || e.message.contains("sealed")
                    ),
                    "damaged sealed cursor refusal must describe corruption: {damaged_ack:?}"
                );
                for result in [&damaged_list, &damaged_ack] {
                    let error = result.error.as_ref().unwrap();
                    assert!(error.suggestion.as_deref().is_some_and(|hint| {
                        hint.contains("operator") && !hint.contains("event-ack")
                    }));
                    let public = serde_json::to_string(error).unwrap();
                    for private in ["sealed_mirror", "cursors/", "v2:", "authentication"] {
                        assert!(!public.contains(private), "leaked {private}: {public}");
                    }
                }
                let after_hex = content
                    .run_sql_socket(
                        content.superuser(),
                        content.database(),
                        &format!(
                            "SELECT encode(sealed_mirror, 'hex') FROM {s}.cursors LIMIT 1;",
                            s = state_schema.as_str()
                        ),
                    )
                    .expect("read sealed_mirror after refused event-ack");
                assert_eq!(
                    after_hex.trim(),
                    tampered_hex.trim(),
                    "refused event-ack MUST NOT overwrite damaged sealed cursor evidence"
                );
                // Restore original sealed_mirror cleanly.
                content
                    .run_sql_socket(
                        content.superuser(),
                        content.database(),
                        &format!(
                            "UPDATE {s}.cursors SET sealed_mirror = decode('{}', 'hex');",
                            before_mirror.trim(),
                            s = state_schema.as_str()
                        ),
                    )
                    .expect("restore sealed_mirror in @state.cursors");
            }

            // Claude B1 (round 10): non-operator `store-rebind` returns `COMMAND_NOT_EXPOSED`.
            let non_op_rebind = rt.block_on(host_a.registry().execute(
                "store-rebind",
                json!({"state": true}),
                Some(host_a.context(writer).with_interface(CommandInterface::Mcp)),
            ));
            assert!(
                !non_op_rebind.success
                    && non_op_rebind.error.as_ref().map(|e| e.code.as_str())
                        == Some(afd::error_codes::COMMAND_NOT_EXPOSED),
                "non-operator store-rebind must return COMMAND_NOT_EXPOSED: {non_op_rebind:?}"
            );

            // Still zero local state files created anywhere on either host.
            assert_no_local_state_files(ws_a.path());
            assert_no_local_state_files(ws_b.path());

            host_a.deregister_shared_instance().unwrap();
            host_b.deregister_shared_instance().unwrap();

            // Claude B1 (round 10): simulate HA standby promotion (timeline bump) -> shared host
            // startup fails closed pointing operators at `umbel store rebind --state`; running
            // `umbel store rebind --state` without `[keyring] admin_user` fails with actionable
            // guidance; configuring `[keyring] admin_user` and running `umbel store rebind --state`
            // rebinds cleanly and restores shared host startup!
            {
                keyring
                    .run_sql_socket(
                        keyring.superuser(),
                        keyring.database(),
                        "UPDATE umbel_keyring.state_binding SET state_timeline_id = state_timeline_id + 1 WHERE id = 1;",
                    )
                    .expect("simulate HA failover timeline change");
                let post_failover_err = HostBuilder::open(ws_a.path())
                    .expect("open ws_a after failover")
                    .with_compiled(sdk(doc_probe()))
                    .seal()
                    .err()
                    .expect("shared startup must fail closed after failover timeline mismatch");
                assert!(
                    post_failover_err.message().contains("rebind")
                        || post_failover_err.message().contains("timeline"),
                    "failover startup error should guide operator to rebind: {post_failover_err:?}"
                );
                let orig_toml = std::fs::read_to_string(ws_a.path().join("umbel.toml")).unwrap();
                let no_admin_toml: String = orig_toml
                    .lines()
                    .filter(|l| {
                        !l.trim_start().starts_with("admin_user")
                            && !l.trim_start().starts_with("admin_password_")
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
                    + "\n";
                std::fs::write(ws_a.path().join("umbel.toml"), &no_admin_toml).unwrap();
                let (no_admin_out, no_admin_json) =
                    run_umbel_json(ws_a.path(), &["store", "rebind", "--state"]);
                std::fs::write(ws_a.path().join("umbel.toml"), &orig_toml).unwrap();
                assert!(
                    !no_admin_out.status.success(),
                    "store rebind without [keyring] admin_user must fail: {no_admin_json}"
                );
                assert!(
                    no_admin_json["error"]["message"]
                        .as_str()
                        .unwrap_or("")
                        .contains("admin_user"),
                    "store rebind without admin_user should name admin_user: {no_admin_json}"
                );
                let (rebind_out, rebind_json) =
                    run_umbel_json(ws_a.path(), &["store", "rebind", "--state"]);
                assert!(
                    rebind_out.status.success() && rebind_json["success"] == json!(true),
                    "umbel store rebind --state failed: {rebind_json}"
                );
                assert_eq!(rebind_json["data"]["rebound"], json!(true));
                let recovered = HostBuilder::open(ws_a.path())
                    .expect("open ws_a after store rebind")
                    .with_compiled(sdk(doc_probe()))
                    .seal()
                    .expect("shared host startup must succeed after `umbel store rebind --state`");
                recovered.deregister_shared_instance().unwrap();
            }
        },
    );
}

/// Regression suite covering review findings on shared-deployment guards, `HttpServer` lease
/// lifecycle, `store-move --state` inventory/resumability/usage-seq/drop-bucket verification,
/// CLI batch refusal, and `host:*` key non-creation on refused shared startup.
#[test]
fn deployment_guards_http_server_lease_and_shared_edge_cases() {
    run_with_isolated_softhsm(
        "deployment::deployment_guards_http_server_lease_and_shared_edge_cases",
        |hsm| {
            let [content, keyring] = PgCluster::start_many().expect("start PostgreSQL clusters");

            // 1. Missing `@state` schema before `store-init` returns `STORE_SCHEMA_OUTDATED`
            //    (never `STORE_IO`) with a suggestion naming `store-init`.
            let shared_toml = render_shared_toml(&content, &keyring, &hsm, "shared", 24, false);
            let single_toml = render_shared_toml(&content, &keyring, &hsm, "single", 24, false);
            let ws_uninit = write_workspace(&shared_toml);
            // Bootstrap keyring & space meta WITHOUT `@state` by running store-init in single
            // mode on a workspace that has no deployment.state, OR test missing @state directly
            // after dropping the `@state` schema.
            let ws_single = write_workspace(&single_toml);
            std::fs::create_dir_all(ws_single.path().join("spaces/main/notes")).unwrap();
            let (init_out, init_json) = run_umbel_json(ws_single.path(), &["call", "store-init"]);
            assert!(
                init_out.status.success() && init_json["success"] == json!(true),
                "store-init failed: {init_json}"
            );
            let now_ms = chrono::Utc::now().timestamp_millis();
            seed_signed_certification(&content, &keyring, &hsm, CertificationScope::Full, now_ms);

            // Drop `@state` schema temporarily to verify missing-`@state` error code/suggestion.
            let state_schema = {
                let k_pool = runtime_pool(&keyring);
                let ks = Pkcs11KeyService::open(Pkcs11Config {
                    module_path: hsm.module_path.clone(),
                    token_label: hsm.token_label.clone(),
                    pin: Zeroizing::new(hsm.pin.clone()),
                    deletion_delay_days: 7,
                })
                .expect("open pkcs11");
                let kr = Keyring::new(Arc::new(PostgresKeyring::new(k_pool, Arc::new(ks))));
                let nk = kr.load_long_lived_key(NAMING_KEY).unwrap();
                SchemaName::for_space(&nk, STATE_SPACE_NAME)
            };
            content
                .run_sql_socket(
                    content.superuser(),
                    content.database(),
                    &format!("DROP SCHEMA {} CASCADE", state_schema.as_str()),
                )
                .expect("drop @state temporarily");
            keyring
                .run_sql_socket(
                    keyring.superuser(),
                    keyring.database(),
                    "DELETE FROM umbel_keyring.state_binding;",
                )
                .expect(
                    "clear state_binding alongside dropped @state for uninitialized simulation",
                );
            let uninit_err = HostBuilder::open(ws_uninit.path())
                .expect("open uninit ws")
                .seal()
                .err()
                .expect("shared host without @state schema must fail");
            assert_eq!(
                uninit_err.code(),
                "STORE_SCHEMA_OUTDATED",
                "missing @state must report STORE_SCHEMA_OUTDATED, got: {uninit_err:?}"
            );
            assert!(
                uninit_err.suggestion().contains("store-init"),
                "suggestion must mention store-init: {uninit_err:?}"
            );
            // Recreate `@state` via store-init.
            let (reinit_out, reinit_json) =
                run_umbel_json(ws_single.path(), &["call", "store-init"]);
            assert!(
                reinit_out.status.success() && reinit_json["success"] == json!(true),
                "re-init failed: {reinit_json}"
            );

            // 2. Empty `state/keys/` directory, `state/journal.ahead.jsonl`, and
            //    `state/projection.pending` are each rejected at `seal()`, and ZERO `host:*` keys
            //    are created in the PostgreSQL keyring on refusal!
            let ws_dirty = write_workspace(&shared_toml);
            std::fs::create_dir_all(ws_dirty.path().join("state/keys")).unwrap();
            let err = HostBuilder::open(ws_dirty.path())
                .unwrap()
                .seal()
                .err()
                .expect("empty state/keys/ must be refused in shared mode");
            assert!(
                err.message().contains("state/keys"),
                "expected state/keys in refusal: {err:?}"
            );
            let host_keys_count = keyring
                .run_sql_socket(
                    keyring.superuser(),
                    keyring.database(),
                    "SELECT count(*) FROM umbel_keyring.long_lived_keys WHERE name LIKE 'host:%'",
                )
                .expect("count host keys");
            assert_eq!(
                host_keys_count.trim(),
                "0",
                "refused shared startup must NEVER mint host:* keys in keyring"
            );

            std::fs::remove_dir(ws_dirty.path().join("state/keys")).unwrap();
            std::fs::write(ws_dirty.path().join("state/journal.ahead.jsonl"), "").unwrap();
            let err = HostBuilder::open(ws_dirty.path())
                .unwrap()
                .seal()
                .err()
                .expect("state/journal.ahead.jsonl must be refused in shared mode");
            assert!(err.message().contains("journal.ahead.jsonl"), "{err:?}");
            std::fs::remove_file(ws_dirty.path().join("state/journal.ahead.jsonl")).unwrap();

            std::fs::write(ws_dirty.path().join("state/projection.pending"), "").unwrap();
            let err = HostBuilder::open(ws_dirty.path())
                .unwrap()
                .seal()
                .err()
                .expect("state/projection.pending must be refused in shared mode");
            assert!(err.message().contains("projection.pending"), "{err:?}");
            std::fs::remove_file(ws_dirty.path().join("state/projection.pending")).unwrap();

            // 3. CLI `batch` rejects `store-rebind` before opening a sealed host (creating no journal).
            let ws_batch = write_workspace(&single_toml);
            let batch_input = serde_json::json!({
                "commands": [
                    { "command": "store-rebind", "input": { "state": true } }
                ]
            })
            .to_string();
            let mut cmd = std::process::Command::new(env!("CARGO_BIN_EXE_umbel"));
            cmd.current_dir(ws_batch.path())
                .args(["--json", "batch", &batch_input]);
            let batch_out = cmd.output().expect("run umbel batch");
            assert!(
                !batch_out.status.success(),
                "batch with store-rebind must fail: {}",
                String::from_utf8_lossy(&batch_out.stdout)
            );
            assert!(
                !ws_batch.path().join("state/journal.jsonl").exists(),
                "rejected batch store-rebind must not create state/journal.jsonl"
            );

            // 6. Access-group, `[usage]`, and `[plugins.<id>]` policy differences MUST produce
            //    different `deployment.config` digests; `HttpServer::serve()` registers on serve,
            //    dropping an unserved second `HttpServer` does NOT deregister the active listener,
            //    and clean shutdown deregisters!
            let shared_access_a = format!(
                "{shared_toml}\n[access.groups.eng]\nmembers = [\"human:corp/ada\"]\n[usage]\nreaders = [\"human:corp/ada\"]\n"
            );
            let shared_access_b = format!(
                "{shared_toml}\n[access.groups.eng]\nmembers = [\"human:corp/bob\"]\n[usage]\nreaders = [\"human:corp/ada\"]\n"
            );
            let shared_usage_b = format!(
                "{shared_toml}\n[access.groups.eng]\nmembers = [\"human:corp/ada\"]\n[usage]\nreaders = [\"human:corp/bob\"]\n"
            );
            let shared_journal_b = format!("{shared_access_a}\n[journal]\nreads = \"all\"\n");
            let shared_http_b = shared_access_a.replace(
                "allowed_hosts = [\"umbel.example.com\"]",
                "allowed_hosts = [\"umbel.example.com\"]\nallowed_origins = [\"https://app.example.com\"]",
            );
            let shared_col_a = format!(
                "{shared_access_a}\n[spaces.main.collections.docs]\nroot = \"spaces/main/docs\"\nsource = \"store\"\nsensitivity = \"internal\"\n"
            );
            let shared_col_b = format!(
                "{shared_access_a}\n[spaces.main.collections.docs]\nroot = \"spaces/main/docs\"\nsource = \"store\"\nsensitivity = \"restricted\"\n"
            );
            let ws_a = write_workspace(&shared_access_a);
            let ws_b = write_workspace(&shared_access_b);
            let ws_usage_b = write_workspace(&shared_usage_b);
            let ws_journal_b = write_workspace(&shared_journal_b);
            let ws_http_b = write_workspace(&shared_http_b);
            let ws_col_a = write_workspace(&shared_col_a);
            let ws_col_b = write_workspace(&shared_col_b);
            std::fs::create_dir_all(ws_col_a.path().join("spaces/main/docs")).unwrap();
            std::fs::create_dir_all(ws_col_b.path().join("spaces/main/docs")).unwrap();

            // Unsealed `Workspace::journal_sink()` in `shared` mode must refuse local disk writes!
            let make_journal_record = |trace: &str| afd::JournalRecord {
                timestamp: "2026-12-01T00:00:00.000Z".to_owned(),
                trace_id: Some(trace.to_owned()),
                idempotency_key: None,
                command: "workspace-info".to_owned(),
                input: json!({}),
                actor: None,
                context_digest: afd::JournalContextDigest {
                    hash: "sha256:00".to_owned(),
                    interface: None,
                },
                context: None,
                context_omitted: None,
                output_budget: None,
                result: afd::success(json!({ "ok": true })),
                duration_ms: 0.0,
                tape: None,
            };
            let unsealed_ws = umbel::Workspace::open(ws_a.path()).expect("open unsealed ws");
            let unsealed_sink = unsealed_ws.journal_sink();
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let unsealed_err = rt.block_on(async {
                use afd::JournalSink as _;
                unsealed_sink
                    .append(make_journal_record("trace-unsealed"))
                    .await
            });
            assert!(
                unsealed_err.is_err(),
                "unsealed shared Workspace::journal_sink must refuse local disk writes"
            );
            assert!(
                !ws_a.path().join("state/journal.jsonl").exists(),
                "unsealed shared journal_sink must not create state/journal.jsonl"
            );

            let host_a = HostBuilder::open(ws_a.path())
                .unwrap()
                .seal()
                .expect("seal host_a");
            let host_b = HostBuilder::open(ws_b.path())
                .unwrap()
                .seal()
                .expect("seal host_b");
            let host_usage_b = HostBuilder::open(ws_usage_b.path())
                .unwrap()
                .seal()
                .expect("seal host_usage_b");
            let host_journal_b = HostBuilder::open(ws_journal_b.path())
                .unwrap()
                .seal()
                .expect("seal host_journal_b");
            let host_http_b = HostBuilder::open(ws_http_b.path())
                .unwrap()
                .seal()
                .expect("seal host_http_b");
            let host_col_a = HostBuilder::open(ws_col_a.path())
                .unwrap()
                .seal()
                .expect("seal host_col_a");
            let host_col_b = HostBuilder::open(ws_col_b.path())
                .unwrap()
                .seal()
                .expect("seal host_col_b");

            // Sealed `Workspace::journal_sink()` routes directly to PostgreSQL `@state` without
            // creating `state/journal.jsonl`, and `workspace-doctor` + `store-check` inspect `@state`!
            rt.block_on(async {
                use afd::JournalSink as _;
                host_a
                    .workspace()
                    .journal_sink()
                    .append(make_journal_record("trace-shared-sink"))
                    .await
                    .expect("sealed shared journal_sink append to @state");
            });
            assert!(
                !ws_a.path().join("state/journal.jsonl").exists(),
                "sealed shared journal_sink must not create local state/journal.jsonl"
            );
            let (_doc_out, doc_json) = run_umbel_json(ws_a.path(), &["call", "workspace-doctor"]);
            let journal_check = find_check(&doc_json, "journal.readable");
            assert_eq!(
                journal_check["status"],
                json!("pass"),
                "shared journal.readable check failed: {journal_check}"
            );
            assert!(
                journal_check["message"]
                    .as_str()
                    .unwrap_or("")
                    .contains("shared PostgreSQL journal"),
                "journal.readable must inspect PostgreSQL @state: {journal_check}"
            );
            let events_check = find_check(&doc_json, "events.consistent");
            assert_eq!(
                events_check["status"],
                json!("pass"),
                "shared events.consistent check failed: {events_check}"
            );
            let (chk_out, chk_json) = run_umbel_json(ws_a.path(), &["call", "store-check"]);
            assert!(
                chk_out.status.success() && chk_json["success"] == json!(true),
                "shared store-check failed: {chk_json}"
            );

            let server_a = host_a.http_server().expect("build http_server for host_a");

            // Start serving `server_a`, wait until registered in PostgreSQL, prove:
            // (a) building and dropping an unserved second `HttpServer` does NOT deregister `server_a`,
            // (b) `host_b` (different access.groups) AND `host_usage_b` (different `[usage].readers`)
            //     are BOTH refused by `deployment.config`,
            // (c) shutting down `server_a` cleanly deregisters the instance.
            rt.block_on(async {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let (tx, rx) = tokio::sync::oneshot::channel::<()>();
                let handle = tokio::spawn(async move {
                    server_a
                        .serve(listener, async move {
                            let _ = rx.await;
                        })
                        .await
                });

                // Yield/poll briefly until `server_a.serve()` acquires its serving lease.
                let mut registered = false;
                for _ in 0..50 {
                    if host_b.check_backends_at_start().is_err() {
                        registered = true;
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
                assert!(
                    registered,
                    "server_a did not register serving lease in time"
                );

                // Dropping an unserved second HttpServer on `host_a` must NOT deregister `server_a`!
                {
                    let unserved = host_a.http_server().expect("build unserved second server");
                    drop(unserved);
                }

                let err_access = host_b.check_backends_at_start().expect_err(
                    "different access.groups must fail deployment.config while server_a serves",
                );
                assert!(
                    err_access.message().contains("deployment.config"),
                    "expected deployment.config mismatch (access): {err_access:?}"
                );
                let err_usage = host_usage_b.check_backends_at_start().expect_err(
                    "different [usage].readers must fail deployment.config while server_a serves",
                );
                assert!(
                    err_usage.message().contains("deployment.config"),
                    "expected deployment.config mismatch (usage): {err_usage:?}"
                );
                let err_journal = host_journal_b.check_backends_at_start().expect_err(
                    "different [journal].reads must fail deployment.config while server_a serves",
                );
                assert!(
                    err_journal.message().contains("deployment.config"),
                    "expected deployment.config mismatch (journal): {err_journal:?}"
                );
                let err_http = host_http_b.check_backends_at_start().expect_err(
                    "different [http].allowed_origins must fail deployment.config while server_a serves",
                );
                assert!(
                    err_http.message().contains("deployment.config"),
                    "expected deployment.config mismatch (http): {err_http:?}"
                );
                let err_col = host_col_b.check_backends_at_start().expect_err(
                    "different collection sensitivity must fail deployment.config while server_a serves",
                );
                assert!(
                    err_col.message().contains("deployment.config"),
                    "expected deployment.config mismatch (collection): {err_col:?}"
                );

                let _ = tx.send(());
                handle.await.unwrap().expect("http_server clean shutdown");

                // Also prove `host_col_a` vs `host_col_b` (differing ONLY in collection
                // `sensitivity`) refuse each other when `host_col_a` serves!
                let server_col_a = host_col_a
                    .http_server()
                    .expect("build http_server for host_col_a");
                let col_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let (col_tx, col_rx) = tokio::sync::oneshot::channel::<()>();
                let col_handle = tokio::spawn(async move {
                    server_col_a
                        .serve(col_listener, async move {
                            let _ = col_rx.await;
                        })
                        .await
                });
                let mut col_registered = false;
                for _ in 0..50 {
                    if host_col_b.check_backends_at_start().is_err() {
                        col_registered = true;
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
                assert!(
                    col_registered,
                    "host_col_a vs host_col_b (collection sensitivity only) must fail deployment.config"
                );
                let _ = col_tx.send(());
                col_handle
                    .await
                    .unwrap()
                    .expect("host_col_a clean shutdown");
            });

            // Now zero live instances remain in `<state>.deployment_instances`!
            umbel_store::blocking::in_blocking(|| {
                let c_pool = runtime_pool(&content);
                let k_pool = runtime_pool(&keyring);
                let ks = Pkcs11KeyService::open(Pkcs11Config {
                    module_path: hsm.module_path.clone(),
                    token_label: hsm.token_label.clone(),
                    pin: Zeroizing::new(hsm.pin.clone()),
                    deletion_delay_days: 7,
                })
                .expect("open pkcs11");
                let kr = Arc::new(Keyring::new(Arc::new(PostgresKeyring::new(
                    k_pool,
                    Arc::new(ks),
                ))));
                let ctx =
                    PgStateContext::new(c_pool, kr, "pg".to_owned(), state_schema.clone(), 24);
                let live = ctx
                    .deployment_registry()
                    .list_live_instances(umbel_store_postgres::DEFAULT_INSTANCE_LIVE_TTL_MS)
                    .unwrap();
                assert!(
                    live.is_empty(),
                    "HttpServer::serve shutdown must deregister shared instance; still live: {live:?}"
                );
            });

            // ─── Stdio shared-lease drain across compiled SDK task (#138/#151/#154/#162) & inline abort (#139/#166) ─
            // Prove against real PostgreSQL `<state>.deployment_instances` that:
            //   1. A real compiled `umbel_sdk::Plugin` (`SdkHandler` -> `CompiledGate` ->
            //      `store_blocking`, the exact path `knowledge-index` runs on) started as an MCP
            //      task over stdio keeps the shared instance registered across normal stdio
            //      shutdown even AFTER the AFD task runner deterministically records terminal
            //      `TaskChange::Cancelled` and exits, until the detached `store_blocking` worker
            //      returns and drops its cloned lifecycle guard.
            //   2. Aborting the serving future while an INLINE compiled SDK plugin call is blocked
            //      inside `store_blocking` (`TrackedServerHandler::call_tool` ->
            //      `scope_lifecycle_guard` -> `CompiledGate` -> `store_blocking`) closes admission
            //      immediately but does NOT deregister the shared instance until that blocking
            //      worker returns and drops its guard.
            {
                use tokio::io::{AsyncBufReadExt, AsyncWriteExt};

                struct SlowSdkPlugin {
                    task_started: Arc<tokio::sync::Notify>,
                    task_release: Arc<std::sync::atomic::AtomicBool>,
                    task_finished: Arc<std::sync::atomic::AtomicBool>,
                    inline_started: Arc<tokio::sync::Notify>,
                    inline_release: Arc<std::sync::atomic::AtomicBool>,
                    inline_finished: Arc<std::sync::atomic::AtomicBool>,
                }
                impl umbel_sdk::Plugin for SlowSdkPlugin {
                    fn manifest(&self) -> &'static str {
                        r#"manifest_version = 9
protocol = 1

[plugin]
id = "slowsdk"
title = "Slow SDK"
version = "1.0.0"
description = "Compiled SDK plugin exercising SdkHandler + store_blocking lifecycle guard."
kind = "compiled"
domains = ["slowsdk"]

[[commands]]
name = "slowsdk-index"
description = "Blocking SDK task-backed mutation."
effects = ["plugin-state"]
input_schema = { type = "object", properties = {}, additionalProperties = false }
task = "optional"

[[commands]]
name = "slowsdk-inline"
description = "Blocking SDK inline call."
effects = ["inspect"]
input_schema = { type = "object", properties = {}, additionalProperties = false }
"#
                    }

                    fn handle(
                        &self,
                        name: &str,
                        _input: Value,
                        _cx: &mut umbel_sdk::Cx,
                    ) -> umbel_sdk::Outcome {
                        // Runs inside `SdkHandler`'s `store_blocking` worker thread (separate from
                        // both the AFD task runner future and the inline `CompiledGate` task).
                        let (started, release, finished) = if name == "slowsdk-inline" {
                            (
                                &self.inline_started,
                                &self.inline_release,
                                &self.inline_finished,
                            )
                        } else {
                            (&self.task_started, &self.task_release, &self.task_finished)
                        };
                        started.notify_one();
                        while !release.load(std::sync::atomic::Ordering::SeqCst) {
                            std::thread::sleep(std::time::Duration::from_millis(5));
                        }
                        finished.store(true, std::sync::atomic::Ordering::SeqCst);
                        umbel_sdk::success(json!({ "ok": true }))
                    }
                }

                struct ObservingTaskStore {
                    inner: afd::server::InMemoryTaskStore,
                    cancelled: Arc<tokio::sync::Notify>,
                }
                #[async_trait::async_trait]
                impl afd::server::TaskStore for ObservingTaskStore {
                    async fn create(
                        &self,
                        record: afd::server::TaskRecord,
                    ) -> Result<(), afd::server::TaskStoreError> {
                        self.inner.create(record).await
                    }
                    async fn create_for(
                        &self,
                        record: afd::server::TaskRecord,
                        call: afd::server::TaskCall<'_>,
                    ) -> Result<(), afd::server::TaskStoreError> {
                        self.inner.create_for(record, call).await
                    }
                    async fn get(
                        &self,
                        id: &str,
                        owner: &afd::server::TaskOwner,
                    ) -> Result<Option<afd::server::TaskRecord>, afd::server::TaskStoreError>
                    {
                        self.inner.get(id, owner).await
                    }
                    async fn update(
                        &self,
                        id: &str,
                        owner: &afd::server::TaskOwner,
                        change: afd::server::TaskChange,
                    ) -> Result<(), afd::server::TaskStoreError> {
                        let is_cancelled =
                            matches!(change, afd::server::TaskChange::Cancelled { .. });
                        let res = self.inner.update(id, owner, change).await;
                        if is_cancelled {
                            self.cancelled.notify_one();
                        }
                        res
                    }
                    async fn expire(&self, now: i64) -> Result<u64, afd::server::TaskStoreError> {
                        self.inner.expire(now).await
                    }
                }

                struct ReleaseOnDrop(Arc<std::sync::atomic::AtomicBool>);
                impl Drop for ReleaseOnDrop {
                    fn drop(&mut self) {
                        self.0.store(true, std::sync::atomic::Ordering::SeqCst);
                    }
                }

                let task_started = Arc::new(tokio::sync::Notify::new());
                let task_release = Arc::new(std::sync::atomic::AtomicBool::new(false));
                let task_finished = Arc::new(std::sync::atomic::AtomicBool::new(false));
                let inline_started = Arc::new(tokio::sync::Notify::new());
                let inline_release = Arc::new(std::sync::atomic::AtomicBool::new(false));
                let inline_finished = Arc::new(std::sync::atomic::AtomicBool::new(false));

                let stdio_toml = format!(
                    "{shared_toml}\n[limits]\ncompiled_timeout_ms = 250\n\n[plugins]\nenabled = [\"slowsdk\"]\n\n[plugins.slowsdk]\nsource = \"compiled:slowsdk\"\n"
                );
                let stdio_ws = write_workspace(&stdio_toml);
                let stdio_host = Arc::new(
                    HostBuilder::open(stdio_ws.path())
                        .expect("open stdio shared host")
                        .with_compiled(sdk(SlowSdkPlugin {
                            task_started: Arc::clone(&task_started),
                            task_release: Arc::clone(&task_release),
                            task_finished: Arc::clone(&task_finished),
                            inline_started: Arc::clone(&inline_started),
                            inline_release: Arc::clone(&inline_release),
                            inline_finished: Arc::clone(&inline_finished),
                        }))
                        .seal()
                        .expect("seal stdio shared host"),
                );

                let live_count = || -> usize {
                    umbel_store::blocking::in_blocking(|| {
                        let c_pool = runtime_pool(&content);
                        let k_pool = runtime_pool(&keyring);
                        let ks = Pkcs11KeyService::open(Pkcs11Config {
                            module_path: hsm.module_path.clone(),
                            token_label: hsm.token_label.clone(),
                            pin: Zeroizing::new(hsm.pin.clone()),
                            deletion_delay_days: 7,
                        })
                        .expect("open pkcs11");
                        let kr = Arc::new(Keyring::new(Arc::new(PostgresKeyring::new(
                            k_pool,
                            Arc::new(ks),
                        ))));
                        let ctx = PgStateContext::new(
                            c_pool,
                            kr,
                            "pg".to_owned(),
                            state_schema.clone(),
                            24,
                        );
                        ctx.deployment_registry()
                            .list_live_instances(umbel_store_postgres::DEFAULT_INSTANCE_LIVE_TTL_MS)
                            .unwrap()
                            .len()
                    })
                };

                let rt_stdio = tokio::runtime::Builder::new_multi_thread()
                    .worker_threads(2)
                    .enable_all()
                    .build()
                    .unwrap();
                // Declared AFTER `rt_stdio` so on any assertion panic they drop first and
                // unblock `store_blocking` workers before `rt_stdio::drop` waits for workers.
                let _release_task_guard = ReleaseOnDrop(Arc::clone(&task_release));
                let _release_inline_guard = ReleaseOnDrop(Arc::clone(&inline_release));

                // 1) Compiled SDK task-backed mutation keeps the shared instance registered across
                //    stdio shutdown + terminal task runner cancellation until its `store_blocking`
                //    worker actually returns.
                let runner_cancelled = Arc::new(tokio::sync::Notify::new());
                let obs_store = ObservingTaskStore {
                    inner: afd::server::InMemoryTaskStore::new(),
                    cancelled: Arc::clone(&runner_cancelled),
                };
                let (client_io, server_io) = tokio::io::duplex(16_384);
                let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
                let h = Arc::clone(&stdio_host);
                let serve_task = rt_stdio.spawn(async move {
                    h.serve_stdio_on_duplex_with_task_store(server_io, obs_store, async move {
                        let _ = stop_rx.await;
                    })
                    .await
                });
                let (w_client, mut r_client) = rt_stdio.block_on(async {
                    let (r_half, mut w_half) = tokio::io::split(client_io);
                    let mut reader = tokio::io::BufReader::new(r_half);
                    let init_req = json!({
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "initialize",
                        "params": {
                            "protocolVersion": "2026-07-28",
                            "capabilities": {
                                "extensions": { "io.modelcontextprotocol/tasks": {} }
                            },
                            "clientInfo": { "name": "test", "version": "1.0" }
                        }
                    });
                    let mut line = serde_json::to_string(&init_req).unwrap();
                    line.push('\n');
                    w_half.write_all(line.as_bytes()).await.unwrap();
                    w_half.flush().await.unwrap();
                    let mut resp = String::new();
                    reader.read_line(&mut resp).await.unwrap();

                    let note = json!({
                        "jsonrpc": "2.0",
                        "method": "notifications/initialized"
                    });
                    let mut line = serde_json::to_string(&note).unwrap();
                    line.push('\n');
                    w_half.write_all(line.as_bytes()).await.unwrap();

                    let call_req = json!({
                        "jsonrpc": "2.0",
                        "id": 2,
                        "method": "tools/call",
                        "params": {
                            "name": "afd-call",
                            "arguments": { "command": "slowsdk-index", "input": {} },
                            "_meta": {
                                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                                "io.modelcontextprotocol/clientCapabilities": {
                                    "extensions": { "io.modelcontextprotocol/tasks": {} }
                                }
                            }
                        }
                    });
                    let mut line = serde_json::to_string(&call_req).unwrap();
                    line.push('\n');
                    w_half.write_all(line.as_bytes()).await.unwrap();
                    w_half.flush().await.unwrap();
                    resp.clear();
                    tokio::time::timeout(
                        std::time::Duration::from_secs(2),
                        reader.read_line(&mut resp),
                    )
                    .await
                    .expect("task creation response must arrive promptly")
                    .unwrap();
                    let parsed: Value = serde_json::from_str(&resp).unwrap();
                    assert_eq!(
                        parsed["result"]["resultType"], "task",
                        "expected task creation response: {parsed}"
                    );
                    assert!(
                        parsed["result"]["taskId"].is_string(),
                        "expected taskId in task creation response: {parsed}"
                    );
                    tokio::time::timeout(
                        std::time::Duration::from_secs(2),
                        task_started.notified(),
                    )
                    .await
                    .expect("slowsdk-index blocking worker must start promptly");
                    (w_half, reader)
                });
                assert_eq!(live_count(), 1, "shared instance must be registered");
                // Trigger shutdown while `SdkHandler`'s `store_blocking` worker is blocked, then
                // wait deterministically for BOTH transport EOF AND the AFD task runner recording
                // terminal `TaskChange::Cancelled` (proving the runner itself exited).
                let _ = stop_tx.send(());
                let mut serve_task = Box::pin(serve_task);
                rt_stdio.block_on(async {
                    let mut eof_buf = String::new();
                    let n = tokio::time::timeout(
                        std::time::Duration::from_secs(2),
                        r_client.read_line(&mut eof_buf),
                    )
                    .await
                    .expect("server must close stdio transport promptly on shutdown")
                    .expect("read eof");
                    assert_eq!(
                        n, 0,
                        "expected EOF on closed stdio transport, got {eof_buf:?}"
                    );
                    tokio::time::timeout(
                        std::time::Duration::from_secs(2),
                        runner_cancelled.notified(),
                    )
                    .await
                    .expect(
                        "AFD task runner must record terminal TaskChange::Cancelled while worker is blocked",
                    );
                    // Bounded wait expecting timeout: gives `run(job, task_guard)` and
                    // `ServeScopeGuard::finish` 300ms to finish and deregister if the blocked
                    // `store_blocking` worker did not retain the lifecycle guard.
                    assert!(
                        tokio::time::timeout(
                            std::time::Duration::from_millis(300),
                            &mut serve_task,
                        )
                        .await
                        .is_err(),
                        "serve_stdio_on_duplex must wait for SdkHandler's store_blocking worker to return"
                    );
                });
                assert!(
                    !task_finished.load(std::sync::atomic::Ordering::SeqCst),
                    "blocking worker must still be running before release"
                );
                assert_eq!(
                    live_count(),
                    1,
                    "shared instance must stay registered until SdkHandler's store_blocking worker exits"
                );
                // Release the compiled plugin's blocking worker; shutdown now completes and
                // deregisters strictly after the worker finishes.
                task_release.store(true, std::sync::atomic::Ordering::SeqCst);
                rt_stdio.block_on(async {
                    drop(w_client);
                    drop(r_client);
                    tokio::time::timeout(std::time::Duration::from_secs(5), serve_task)
                        .await
                        .expect("stdio serve finishes after blocking SDK worker returns")
                        .expect("join serve_task")
                        .expect("stdio serve clean ok");
                });
                assert!(
                    task_finished.load(std::sync::atomic::Ordering::SeqCst),
                    "blocking worker must have finished before stdio serve completed"
                );
                assert_eq!(
                    live_count(),
                    0,
                    "shared instance must deregister once blocking SDK worker returns"
                );

                // 2) An INLINE compiled SDK plugin call hits its 250ms `CompiledGate` deadline and
                //    returns `OUTCOME_UNKNOWN` (dropping `TrackedServerHandler::call_tool`'s own
                //    guard!) while its detached `store_blocking` worker keeps running. Aborting
                //    `serve_abort` afterwards must STILL leave the shared instance registered
                //    solely because `scope_lifecycle_guard` -> `CompiledGate` -> `store_blocking`
                //    propagated the guard onto the blocking worker; releasing the worker then
                //    deregisters.
                let (client_io2, server_io2) = tokio::io::duplex(16_384);
                let h2 = Arc::clone(&stdio_host);
                let serve_abort = rt_stdio.spawn(async move {
                    h2.serve_stdio_on_duplex(server_io2, std::future::pending())
                        .await
                });
                let (_w2, _r2) = rt_stdio.block_on(async {
                    let (r_half, mut w_half) = tokio::io::split(client_io2);
                    let mut reader = tokio::io::BufReader::new(r_half);
                    let init_req = json!({
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "initialize",
                        "params": {
                            "protocolVersion": "2025-03-26",
                            "capabilities": {},
                            "clientInfo": { "name": "test", "version": "1.0" }
                        }
                    });
                    let mut line = serde_json::to_string(&init_req).unwrap();
                    line.push('\n');
                    w_half.write_all(line.as_bytes()).await.unwrap();
                    w_half.flush().await.unwrap();
                    let mut resp = String::new();
                    reader.read_line(&mut resp).await.unwrap();

                    let note = json!({
                        "jsonrpc": "2.0",
                        "method": "notifications/initialized"
                    });
                    let mut line = serde_json::to_string(&note).unwrap();
                    line.push('\n');
                    w_half.write_all(line.as_bytes()).await.unwrap();

                    let call_req = json!({
                        "jsonrpc": "2.0",
                        "id": 2,
                        "method": "tools/call",
                        "params": {
                            "name": "afd-call",
                            "arguments": { "command": "slowsdk-inline", "input": {} }
                        }
                    });
                    let mut line = serde_json::to_string(&call_req).unwrap();
                    line.push('\n');
                    w_half.write_all(line.as_bytes()).await.unwrap();
                    w_half.flush().await.unwrap();
                    tokio::time::timeout(
                        std::time::Duration::from_secs(2),
                        inline_started.notified(),
                    )
                    .await
                    .expect("slowsdk-inline blocking worker must start promptly");
                    // Wait for `CompiledGate`'s 250ms deadline to abort the inline call and return
                    // `OUTCOME_UNKNOWN`, proving `TrackedServerHandler::call_tool` has exited and
                    // dropped its own guard while the `store_blocking` worker is still blocked.
                    resp.clear();
                    tokio::time::timeout(
                        std::time::Duration::from_secs(2),
                        reader.read_line(&mut resp),
                    )
                    .await
                    .expect("inline call must return OUTCOME_UNKNOWN after compiled_timeout_ms")
                    .unwrap();
                    let parsed: Value = serde_json::from_str(&resp).unwrap();
                    assert_eq!(
                        parsed["result"]["structuredContent"]["error"]["code"], "OUTCOME_UNKNOWN",
                        "expected OUTCOME_UNKNOWN after CompiledGate deadline: {parsed}"
                    );
                    (w_half, reader)
                });
                assert_eq!(live_count(), 1, "shared instance must be registered");
                // Abort the serving future AFTER `call_tool` already returned `OUTCOME_UNKNOWN`;
                // wait 300ms so any unintended immediate deregistration would be observed.
                serve_abort.abort();
                let join_err = rt_stdio
                    .block_on(serve_abort)
                    .expect_err("aborted serve task must return JoinError");
                assert!(
                    join_err.is_cancelled(),
                    "expected cancelled join error: {join_err}"
                );
                std::thread::sleep(std::time::Duration::from_millis(300));
                assert!(
                    !inline_finished.load(std::sync::atomic::Ordering::SeqCst),
                    "inline blocking worker must still be running before release"
                );
                assert_eq!(
                    live_count(),
                    1,
                    "aborting serve_stdio future after inline OUTCOME_UNKNOWN while store_blocking worker runs must NOT deregister"
                );
                // Resume the inline blocking worker; dropping its captured lifecycle guard
                // releases the last Arc of the lease holder and deregisters the shared instance.
                inline_release.store(true, std::sync::atomic::Ordering::SeqCst);
                let mut deregistered = false;
                for _ in 0..60 {
                    if live_count() == 0 {
                        deregistered = true;
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(50));
                }
                assert!(
                    inline_finished.load(std::sync::atomic::Ordering::SeqCst),
                    "inline blocking worker must have finished"
                );
                assert!(
                    deregistered,
                    "shared instance must deregister once inline store_blocking worker finishes after abort"
                );
            }
        },
    );
}

/// Regression tests for Blockers 4, 5, and 6:
/// - **Blocker 4 (HTTP lifecycle):** `HttpServer::serve` rejects new HTTP requests with `503
///   SERVER_SHUTTING_DOWN` once shutdown begins and keeps the shared PostgreSQL serving lease
///   registered until every admitted HTTP handler and its detached `store_blocking` worker finish.
/// - **Blocker 5 (Backend identity in `deployment_config_digest`):** two shared peers whose same
///   backend alias points to different PostgreSQL databases fail `deployment.config`.
/// - **Blocker 6 (Gateway JWKS & plugin digest in `deployment_config_digest`):** two shared peers
///   with identical `umbel.toml` but different pinned gateway JWKS files fail `deployment.config`,
///   and two peers with different compiled plugin manifests fail `deployment.config`.
#[test]
fn shared_http_lifecycle_and_peer_digest_identity_guards() {
    run_with_isolated_softhsm(
        "deployment::shared_http_lifecycle_and_peer_digest_identity_guards",
        |hsm| {
            let [content, keyring] = PgCluster::start_many().expect("start PostgreSQL clusters");

            // Create a second database inside the same content cluster to prove Blocker 5 catches
            // same-alias peers pointing at different databases even on the same system_identifier.
            let alt_db = "umbel_alt";
            content
                .run_sql_socket(
                    content.superuser(),
                    "postgres",
                    &format!("CREATE DATABASE {alt_db}"),
                )
                .expect("create alt database");
            content
                .run_sql_socket(
                    content.superuser(),
                    alt_db,
                    &format!(
                        "GRANT CONNECT ON DATABASE {alt_db} TO \"{rt}\", \"{adm}\"; \
                         GRANT CREATE ON DATABASE {alt_db} TO \"{adm}\";",
                        rt = content.runtime().user(),
                        adm = content.admin().user()
                    ),
                )
                .expect("grant alt database privileges");

            let rt = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .expect("build tokio runtime");
            let kit_a = rt
                .block_on(umbel_testkit_idp::TestIdp::start())
                .expect("start kit_a");
            let kit_b = rt
                .block_on(umbel_testkit_idp::TestIdp::start())
                .expect("start kit_b");
            let gateway_toml = |issuer: &str, db_extra: Option<&str>| -> String {
                let mut s = String::new();
                let _ = writeln!(s, "config_version = 10");
                let _ = writeln!(s, "default_space = \"main\"");
                let _ = writeln!(s, "\n[principal]");
                let _ = writeln!(s, "local_id = \"corp/ops\"");
                let _ = writeln!(s, "\n[http]");
                let _ = writeln!(s, "bind = \"127.0.0.1:0\"");
                let _ = writeln!(s, "public_url = \"https://127.0.0.1/mcp\"");
                let _ = writeln!(s, "allowed_hosts = [\"127.0.0.1\"]");
                let _ = writeln!(s, "\n[auth]");
                let _ = writeln!(s, "mode = \"gateway\"");
                let _ = writeln!(s, "\n[auth.namespaces.corp]");
                let _ = writeln!(s, "\n[auth.gateway]");
                let _ = writeln!(s, "alias = \"edge\"");
                let _ = writeln!(s, "namespace = \"corp\"");
                let _ = writeln!(s, "issuer = {}", toml_str(issuer));
                let _ = writeln!(s, "keys = \"gateway/jwks.json\"");
                let _ = writeln!(s, "max_scopes = [\"umbel:read\", \"umbel:write\"]");
                let _ = writeln!(s, "\n[deployment]");
                let _ = writeln!(s, "instances = \"shared\"");
                let _ = writeln!(s, "state = \"pg\"");
                let _ = writeln!(s, "\n[spaces.main]");
                let _ = writeln!(s, "backend = \"pg\"");
                if db_extra.is_some() {
                    let _ = writeln!(s, "\n[spaces.extra]");
                    let _ = writeln!(s, "backend = \"extra\"");
                }
                let _ = writeln!(s, "\n[backends.pg]");
                let _ = writeln!(s, "kind = \"postgres\"");
                let _ = writeln!(s, "host = {}", toml_str(content.host()));
                let _ = writeln!(s, "port = {}", content.port());
                let _ = writeln!(s, "database = {}", toml_str(content.database()));
                let _ = writeln!(s, "user = {}", toml_str(content.runtime().user()));
                let _ = writeln!(
                    s,
                    "password_file = {}",
                    toml_str(&content.runtime().password_file().display().to_string())
                );
                let _ = writeln!(s, "admin_user = {}", toml_str(content.admin().user()));
                let _ = writeln!(
                    s,
                    "admin_password_file = {}",
                    toml_str(&content.admin().password_file().display().to_string())
                );
                let _ = writeln!(
                    s,
                    "ca_file = {}",
                    toml_str(&content.tls().ca_file().display().to_string())
                );
                let _ = writeln!(s, "\n[backends.pg.epochs]");
                let _ = writeln!(s, "rotate_hours = 24");
                let _ = writeln!(s, "recovery_days = 30");
                if let Some(extra_db_name) = db_extra {
                    let _ = writeln!(s, "\n[backends.extra]");
                    let _ = writeln!(s, "kind = \"postgres\"");
                    let _ = writeln!(s, "host = {}", toml_str(content.host()));
                    let _ = writeln!(s, "port = {}", content.port());
                    let _ = writeln!(s, "database = {}", toml_str(extra_db_name));
                    let _ = writeln!(s, "user = {}", toml_str(content.runtime().user()));
                    let _ = writeln!(
                        s,
                        "password_file = {}",
                        toml_str(&content.runtime().password_file().display().to_string())
                    );
                    let _ = writeln!(s, "admin_user = {}", toml_str(content.admin().user()));
                    let _ = writeln!(
                        s,
                        "admin_password_file = {}",
                        toml_str(&content.admin().password_file().display().to_string())
                    );
                    let _ = writeln!(
                        s,
                        "ca_file = {}",
                        toml_str(&content.tls().ca_file().display().to_string())
                    );
                    let _ = writeln!(s, "\n[backends.extra.epochs]");
                    let _ = writeln!(s, "rotate_hours = 24");
                    let _ = writeln!(s, "recovery_days = 30");
                }
                let _ = writeln!(s, "\n[keyring]");
                let _ = writeln!(s, "kind = \"postgres\"");
                let _ = writeln!(s, "host = {}", toml_str(keyring.host()));
                let _ = writeln!(s, "port = {}", keyring.port());
                let _ = writeln!(s, "database = {}", toml_str(keyring.database()));
                let _ = writeln!(s, "user = {}", toml_str(keyring.runtime().user()));
                let _ = writeln!(
                    s,
                    "password_file = {}",
                    toml_str(&keyring.runtime().password_file().display().to_string())
                );
                let _ = writeln!(s, "admin_user = {}", toml_str(keyring.admin().user()));
                let _ = writeln!(
                    s,
                    "admin_password_file = {}",
                    toml_str(&keyring.admin().password_file().display().to_string())
                );
                let _ = writeln!(
                    s,
                    "ca_file = {}",
                    toml_str(&keyring.tls().ca_file().display().to_string())
                );
                let _ = writeln!(s, "\n[keyring.key_service]");
                let _ = writeln!(s, "kind = \"pkcs11\"");
                let _ = writeln!(
                    s,
                    "module = {}",
                    toml_str(&hsm.module_path.display().to_string())
                );
                let _ = writeln!(s, "token_label = {}", toml_str(&hsm.token_label));
                let _ = writeln!(
                    s,
                    "pin_file = {}",
                    toml_str(&hsm.pin_file.display().to_string())
                );
                let _ = writeln!(s, "deletion_delay_days = 7");
                s
            };

            let ws_a = write_workspace(&gateway_toml(kit_a.gateway().issuer(), None));
            crate::support::gateway::write_keys(ws_a.path(), &kit_a);

            // Initialize `@state` + `main` and seed Full certification on `pg`.
            let (init_out, init_json) =
                run_umbel_json(ws_a.path(), &["call", "store-init", "backend=pg"]);
            assert!(
                init_out.status.success(),
                "store-init pg failed: {init_json}"
            );
            let now_ms = chrono::Utc::now().timestamp_millis();
            seed_signed_certification(&content, &keyring, &hsm, CertificationScope::Full, now_ms);

            // Helper to query live `deployment_instances` count on `@state`.
            let live_count = || -> usize {
                umbel_store::blocking::in_blocking(|| {
                    let c_pool = runtime_pool(&content);
                    let k_pool = runtime_pool(&keyring);
                    let ks = Pkcs11KeyService::open(Pkcs11Config {
                        module_path: hsm.module_path.clone(),
                        token_label: hsm.token_label.clone(),
                        pin: Zeroizing::new(hsm.pin.clone()),
                        deletion_delay_days: 7,
                    })
                    .expect("open pkcs11");
                    let kr = Arc::new(Keyring::new(Arc::new(PostgresKeyring::new(
                        k_pool,
                        Arc::new(ks),
                    ))));
                    let naming = kr.load_long_lived_key(NAMING_KEY).expect("naming key");
                    let schema = SchemaName::for_space(&naming, STATE_SPACE_NAME);
                    let ctx = PgStateContext::new(c_pool, kr, "pg".to_owned(), schema, 24);
                    ctx.deployment_registry()
                        .list_live_instances(120_000)
                        .expect("list live instances")
                        .len()
                })
            };

            // ---- Blocker 6a: Same `umbel.toml`, DIFFERENT pinned gateway JWKS key set ----
            let ws_jwks_b = write_workspace(&gateway_toml(kit_a.gateway().issuer(), None));
            crate::support::gateway::write_keys(ws_jwks_b.path(), &kit_b);

            let host_a = HostBuilder::open(ws_a.path())
                .expect("open ws_a")
                .seal()
                .expect("seal host_a");
            let host_jwks_b = HostBuilder::open(ws_jwks_b.path())
                .expect("open ws_jwks_b")
                .seal()
                .expect("seal host_jwks_b");

            // ---- Opus I2: Incompatible peer refused at admission MUST NOT drain shared erasures;
            //      compatible peer drains the queued erasure once after admission succeeds! ----
            {
                use umbel_store::MemoryStore as _;
                use umbel_store::conformance::samples;
                use umbel_store::memory::{Erase, erase_plan};
                use umbel_store_postgres::{PgMemoryStore, PgSpaceContext};

                let open_main_memory = || {
                    let c_pool = runtime_pool(&content);
                    let k_pool = runtime_pool(&keyring);
                    let ks = Pkcs11KeyService::open(Pkcs11Config {
                        module_path: hsm.module_path.clone(),
                        token_label: hsm.token_label.clone(),
                        pin: Zeroizing::new(hsm.pin.clone()),
                        deletion_delay_days: 7,
                    })
                    .expect("open pkcs11");
                    let kr = Arc::new(Keyring::new(Arc::new(PostgresKeyring::new(
                        k_pool,
                        Arc::new(ks),
                    ))));
                    let naming = kr.load_long_lived_key(NAMING_KEY).expect("naming key");
                    let main_schema = SchemaName::for_space(&naming, "main");
                    let space_ctx = PgSpaceContext::new(
                        c_pool,
                        kr,
                        "pg".to_owned(),
                        "main".to_owned(),
                        main_schema,
                        24,
                    );
                    PgMemoryStore::new(space_ctx)
                };

                // Seed one pending erasure notice in `main`'s PostgreSQL memory erasure outbox.
                umbel_store::blocking::in_blocking(|| {
                    let mem = open_main_memory();
                    let owner = "human:deferred-erasure-owner";
                    let mut entry = samples::memory_entry(
                        1,
                        owner,
                        &[&format!("principal:{owner}")],
                        "erasure-subject",
                        "erasure-text",
                    );
                    entry.scope.space = "main".to_owned();
                    entry.envelope.space = "main".to_owned();
                    samples::agree(&mut entry);
                    mem.write(samples::memory_batch(
                        samples::MEMORY_AT + 1_000,
                        vec![entry],
                    ))
                    .expect("seed memory record for erasure test");
                    let targets = mem
                        .erase_targets(&[owner.to_owned()], None)
                        .expect("erase_targets");
                    mem.erase(Erase {
                        owners: vec![owner.to_owned()],
                        ids: None,
                        plan: erase_plan(&targets),
                        request: None,
                        at: samples::MEMORY_AT + 2_000,
                        trace_id: Some("trace-deferred-erasure".to_owned()),
                    })
                    .expect("erase memory record to queue erasure notice");
                    assert!(
                        !mem.erasures_after("knowledge", 10)
                            .expect("erasures_after")
                            .is_empty(),
                        "erasure outbox must hold a pending notice before startup"
                    );
                });

                let sweeper_toml = format!(
                    "{}\n[plugins]\nenabled = [\"knowledge\"]\n\n[plugins.knowledge]\nsource = \"compiled:knowledge\"\n[plugins.knowledge.grants.records_write]\nallow = [\"main\"]\n",
                    gateway_toml(kit_a.gateway().issuer(), None)
                );
                let ws_bad_sw = write_workspace(&sweeper_toml);
                crate::support::gateway::write_keys(ws_bad_sw.path(), &kit_b);
                let bad_sweeper = crate::support::sweeper::Sweeper::new();
                let host_bad_sw = HostBuilder::open(ws_bad_sw.path())
                    .expect("open ws_bad_sw")
                    .with_compiled(sdk(bad_sweeper.clone()))
                    .seal()
                    .expect("seal host_bad_sw");
                assert!(
                    bad_sweeper.seen().is_empty(),
                    "shared HostBuilder::seal MUST NOT drain erasures before peer admission!"
                );

                rt.block_on(async {
                    // Build `server_bad` BEFORE `host_a` registers so `server_bad.serve()` reaches
                    // `SharedStateHub::acquire_serving_lease()` while `host_a` is live and fails at
                    // serving lease admission (proving post-admission maintenance does NOT run).
                    let server_bad = host_bad_sw.http_server().expect("http_server bad_sw");
                    let server_a = host_a.http_server().expect("http_server a");
                    let listener_a = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                    let (tx_a, rx_a) = tokio::sync::oneshot::channel::<()>();
                    let handle_a = tokio::spawn(async move {
                        server_a
                            .serve(listener_a, async move {
                                let _ = rx_a.await;
                            })
                            .await
                    });
                    for _ in 0..50 {
                        if live_count() == 1 {
                            break;
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    }
                    assert_eq!(live_count(), 1, "host_a must hold live lease");

                    let listener_bad = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                    let err = server_bad
                        .serve(listener_bad, std::future::pending::<()>())
                        .await
                        .expect_err("incompatible peer with kit_b MUST be refused at admission");
                    assert!(
                        err.to_string().contains("deployment.config"),
                        "expected deployment.config refusal, got {err}"
                    );
                    assert!(
                        bad_sweeper.seen().is_empty(),
                        "refused incompatible peer MUST NOT drain shared erasure queue!"
                    );

                    let _ = tx_a.send(());
                    handle_a.await.unwrap().expect("clean shutdown host_a");
                });

                // Confirm the erasure notice is still untouched in PostgreSQL!
                umbel_store::blocking::in_blocking(|| {
                    let mem = open_main_memory();
                    assert!(
                        !mem.erasures_after("knowledge", 10)
                            .expect("erasures_after after refused peer")
                            .is_empty(),
                        "pending erasure notice MUST remain untouched after incompatible peer refusal"
                    );
                });

                // Now start a COMPATIBLE sweeper peer (no incompatible peer live) and prove
                // post-admission maintenance DOES drain the erasure notice once!
                let ws_good_sw = write_workspace(&sweeper_toml);
                crate::support::gateway::write_keys(ws_good_sw.path(), &kit_a);
                let good_sweeper = crate::support::sweeper::Sweeper::new();
                let host_good_sw = HostBuilder::open(ws_good_sw.path())
                    .expect("open ws_good_sw")
                    .with_compiled(sdk(good_sweeper.clone()))
                    .seal()
                    .expect("seal host_good_sw");
                rt.block_on(async {
                    let server_good = host_good_sw.http_server().expect("http_server good_sw");
                    let listener_good = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                    let (tx_g, rx_g) = tokio::sync::oneshot::channel::<()>();
                    let handle_g = tokio::spawn(async move {
                        server_good
                            .serve(listener_good, async move {
                                let _ = rx_g.await;
                            })
                            .await
                    });
                    for _ in 0..50 {
                        if !good_sweeper.seen().is_empty() {
                            break;
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    }
                    assert!(
                        !good_sweeper.seen().is_empty(),
                        "compatible peer MUST drain queued erasure after admission succeeds"
                    );
                    let _ = tx_g.send(());
                    handle_g
                        .await
                        .unwrap()
                        .expect("clean shutdown host_good_sw");
                });
                umbel_store::blocking::in_blocking(|| {
                    let mem = open_main_memory();
                    assert!(
                        mem.erasures_after("knowledge", 10)
                            .expect("erasures_after after compatible peer")
                            .is_empty(),
                        "compatible peer must have drained and checkpointed the pending erasure"
                    );
                });
            }

            // ---- Blocker 6b: Same `umbel.toml` + JWKS, DIFFERENT compiled plugin manifest ----
            struct VerPluginA;
            impl umbel_sdk::Plugin for VerPluginA {
                fn manifest(&self) -> &'static str {
                    r#"manifest_version = 9
protocol = 1

[plugin]
id = "peercheck"
title = "Peer Check"
version = "0.1.0"
description = "peercheck 0.1.0"
kind = "compiled"
domains = ["peercheck"]

[[commands]]
name = "peercheck-ping"
description = "ping"
effects = ["inspect"]
input_schema = { type = "object", properties = {}, additionalProperties = false }
"#
                }
                fn handle(
                    &self,
                    _name: &str,
                    _input: Value,
                    _cx: &mut umbel_sdk::Cx,
                ) -> umbel_sdk::Outcome {
                    umbel_sdk::success(json!({"ok": true}))
                }
            }
            struct VerPluginB;
            impl umbel_sdk::Plugin for VerPluginB {
                fn manifest(&self) -> &'static str {
                    r#"manifest_version = 9
protocol = 1

[plugin]
id = "peercheck"
title = "Peer Check"
version = "0.2.0"
description = "peercheck 0.2.0"
kind = "compiled"
domains = ["peercheck"]

[[commands]]
name = "peercheck-ping"
description = "ping"
effects = ["inspect"]
input_schema = { type = "object", properties = {}, additionalProperties = false }
"#
                }
                fn handle(
                    &self,
                    _name: &str,
                    _input: Value,
                    _cx: &mut umbel_sdk::Cx,
                ) -> umbel_sdk::Outcome {
                    umbel_sdk::success(json!({"ok": true}))
                }
            }
            let plug_toml = format!(
                "{}\n[plugins]\nenabled = [\"peercheck\"]\n\n[plugins.peercheck]\nsource = \"compiled:peercheck\"\n",
                gateway_toml(kit_a.gateway().issuer(), None)
            );
            let ws_plug_a = write_workspace(&plug_toml);
            crate::support::gateway::write_keys(ws_plug_a.path(), &kit_a);
            let ws_plug_b = write_workspace(&plug_toml);
            crate::support::gateway::write_keys(ws_plug_b.path(), &kit_a);
            let host_plug_a = HostBuilder::open(ws_plug_a.path())
                .expect("open ws_plug_a")
                .with_compiled(sdk(VerPluginA))
                .seal()
                .expect("seal host_plug_a");
            let host_plug_b = HostBuilder::open(ws_plug_b.path())
                .expect("open ws_plug_b")
                .with_compiled(sdk(VerPluginB))
                .seal()
                .expect("seal host_plug_b");

            rt.block_on(async {
                let server_a = host_a.http_server().expect("http_server host_a");
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let (tx, rx) = tokio::sync::oneshot::channel::<()>();
                let handle = tokio::spawn(async move {
                    server_a
                        .serve(listener, async move {
                            let _ = rx.await;
                        })
                        .await
                });
                let mut reg = false;
                for _ in 0..50 {
                    if host_jwks_b.check_backends_at_start().is_err() {
                        reg = true;
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
                assert!(
                    reg,
                    "different gateway JWKS key set MUST fail deployment.config against live peer"
                );
                let err_jwks = host_jwks_b.check_backends_at_start().unwrap_err();
                assert!(
                    err_jwks.message().contains("deployment.config"),
                    "expected deployment.config mismatch for JWKS drift: {err_jwks:?}"
                );
                let err_plug = host_plug_a.check_backends_at_start().unwrap_err();
                assert!(
                    err_plug.message().contains("deployment.config"),
                    "expected deployment.config mismatch for added plugin: {err_plug:?}"
                );
                let _ = tx.send(());
                handle.await.unwrap().expect("clean shutdown host_a");

                // Now serve `host_plug_a` (0.1.0) and verify `host_plug_b` (0.2.0) is refused!
                let server_pa = host_plug_a.http_server().expect("http_server plug_a");
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let (tx, rx) = tokio::sync::oneshot::channel::<()>();
                let handle = tokio::spawn(async move {
                    server_pa
                        .serve(listener, async move {
                            let _ = rx.await;
                        })
                        .await
                });
                let mut reg = false;
                for _ in 0..50 {
                    if host_plug_b.check_backends_at_start().is_err() {
                        reg = true;
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
                assert!(
                    reg,
                    "different plugin manifest version MUST fail deployment.config"
                );
                let _ = tx.send(());
                handle.await.unwrap().expect("clean shutdown plug_a");
            });

            // ---- Astra #7: Identical compiled manifest text, DIFFERENT `Plugin::assets()` schema ----
            const ASSET_SCHEMA_A: &[umbel_sdk::Asset] = &[umbel_sdk::Asset {
                path: "schemas/ping.json",
                bytes: br#"{"type":"object","properties":{"mode":{"type":"string"}},"additionalProperties":false}"#,
            }];
            const ASSET_SCHEMA_B: &[umbel_sdk::Asset] = &[umbel_sdk::Asset {
                path: "schemas/ping.json",
                bytes: br#"{"type":"object","properties":{"count":{"type":"integer"}},"additionalProperties":false}"#,
            }];
            const ASSET_PLUGIN_MANIFEST: &str = r#"manifest_version = 9
protocol = 1

[plugin]
id = "peercheck"
title = "Peer Check"
version = "0.1.0"
description = "peercheck with asset schema"
kind = "compiled"
domains = ["peercheck"]

[[commands]]
name = "peercheck-ping"
description = "ping"
effects = ["inspect"]
input_schema = "schemas/ping.json"
"#;
            struct AssetPluginA;
            impl umbel_sdk::Plugin for AssetPluginA {
                fn manifest(&self) -> &'static str {
                    ASSET_PLUGIN_MANIFEST
                }
                fn assets(&self) -> &'static [umbel_sdk::Asset] {
                    ASSET_SCHEMA_A
                }
                fn handle(
                    &self,
                    _name: &str,
                    _input: Value,
                    _cx: &mut umbel_sdk::Cx,
                ) -> umbel_sdk::Outcome {
                    umbel_sdk::success(json!({"ok": true}))
                }
            }
            struct AssetPluginB;
            impl umbel_sdk::Plugin for AssetPluginB {
                fn manifest(&self) -> &'static str {
                    ASSET_PLUGIN_MANIFEST
                }
                fn assets(&self) -> &'static [umbel_sdk::Asset] {
                    ASSET_SCHEMA_B
                }
                fn handle(
                    &self,
                    _name: &str,
                    _input: Value,
                    _cx: &mut umbel_sdk::Cx,
                ) -> umbel_sdk::Outcome {
                    umbel_sdk::success(json!({"ok": true}))
                }
            }
            let host_asset_a = HostBuilder::open(ws_plug_a.path())
                .expect("open ws_plug_a for assets")
                .with_compiled(sdk(AssetPluginA))
                .seal()
                .expect("seal host_asset_a");
            let host_asset_b = HostBuilder::open(ws_plug_b.path())
                .expect("open ws_plug_b for assets")
                .with_compiled(sdk(AssetPluginB))
                .seal()
                .expect("seal host_asset_b");
            rt.block_on(async {
                let server_aa = host_asset_a.http_server().expect("http_server asset_a");
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let (tx, rx) = tokio::sync::oneshot::channel::<()>();
                let handle = tokio::spawn(async move {
                    server_aa
                        .serve(listener, async move {
                            let _ = rx.await;
                        })
                        .await
                });
                let mut reg = false;
                for _ in 0..50 {
                    if host_asset_b.check_backends_at_start().is_err() {
                        reg = true;
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
                assert!(
                    reg,
                    "different compiled Plugin::assets() schema bytes MUST fail deployment.config"
                );
                let err_asset = host_asset_b.check_backends_at_start().unwrap_err();
                assert!(
                    err_asset.message().contains("deployment.config"),
                    "expected deployment.config mismatch for asset schema drift: {err_asset:?}"
                );
                let _ = tx.send(());
                handle.await.unwrap().expect("clean shutdown asset_a");
            });

            // ---- Blocker 5: Same backend alias (`extra`) pointing to DIFFERENT PG databases ----
            let ws_db_a = write_workspace(&gateway_toml(
                kit_a.gateway().issuer(),
                Some(content.database()),
            ));
            crate::support::gateway::write_keys(ws_db_a.path(), &kit_a);
            let ws_db_b = write_workspace(&gateway_toml(kit_a.gateway().issuer(), Some(alt_db)));
            crate::support::gateway::write_keys(ws_db_b.path(), &kit_a);

            // Init & certify `extra` on both databases so both hosts can seal cleanly!
            let (out_ea, json_ea) =
                run_umbel_json(ws_db_a.path(), &["call", "store-init", "backend=extra"]);
            assert!(
                out_ea.status.success(),
                "store-init extra on primary db failed: {json_ea}"
            );
            let (out_eb, json_eb) =
                run_umbel_json(ws_db_b.path(), &["call", "store-init", "backend=extra"]);
            assert!(
                out_eb.status.success(),
                "store-init extra on alt db failed: {json_eb}"
            );
            // Seed Space certification on `alt_db` by copying the signed cert row from `content`.
            let cert_sql = content
                .run_sql_socket(
                    content.superuser(),
                    content.database(),
                    "SELECT format(\
                        'INSERT INTO umbel_meta.certifications \
                         (crate_name, crate_version, schema_version, server_product, server_major, \
                          suite_version, system_identifier, outcome, report_json, mac, recorded_at) \
                         VALUES (%L, %L, %s, %L, %s, %s, %L, %L, decode(%L, ''hex''), decode(%L, ''hex''), %s);', \
                        crate_name, crate_version, schema_version, server_product, server_major, \
                        suite_version, system_identifier, outcome, encode(report_json, 'hex'), \
                        encode(mac, 'hex'), recorded_at) \
                     FROM umbel_meta.certifications ORDER BY recorded_at DESC LIMIT 1",
                )
                .expect("export cert insert");
            content
                .run_sql_socket(content.superuser(), alt_db, cert_sql.trim())
                .expect("seed cert on alt_db");

            let host_db_a = HostBuilder::open(ws_db_a.path())
                .expect("open ws_db_a")
                .seal()
                .expect("seal host_db_a");
            let host_db_b = HostBuilder::open(ws_db_b.path())
                .expect("open ws_db_b")
                .seal()
                .expect("seal host_db_b");

            rt.block_on(async {
                let server_db_a = host_db_a.http_server().expect("http_server db_a");
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let (tx, rx) = tokio::sync::oneshot::channel::<()>();
                let handle = tokio::spawn(async move {
                    server_db_a
                        .serve(listener, async move {
                            let _ = rx.await;
                        })
                        .await
                });
                let mut reg = false;
                for _ in 0..50 {
                    if host_db_b.check_backends_at_start().is_err() {
                        reg = true;
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
                assert!(
                    reg,
                    "same backend alias pointing to different PG database MUST fail deployment.config"
                );
                let err_db = host_db_b.check_backends_at_start().unwrap_err();
                assert!(
                    err_db.message().contains("deployment.config"),
                    "expected deployment.config mismatch for backend db drift: {err_db:?}"
                );
                let _ = tx.send(());
                handle.await.unwrap().expect("clean shutdown db_a");
            });

            // ---- Blocker 4: HTTP shutdown admission (503) + work-lifetime lease guard ----
            struct ReleaseOnDrop(Arc<std::sync::atomic::AtomicBool>);
            impl Drop for ReleaseOnDrop {
                fn drop(&mut self) {
                    self.0.store(true, std::sync::atomic::Ordering::SeqCst);
                }
            }
            let started = Arc::new(tokio::sync::Notify::new());
            let release = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let finished = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let _release_guard = ReleaseOnDrop(Arc::clone(&release));
            struct SlowHttpPlugin {
                started: Arc<tokio::sync::Notify>,
                release: Arc<std::sync::atomic::AtomicBool>,
                finished: Arc<std::sync::atomic::AtomicBool>,
            }
            impl umbel_sdk::Plugin for SlowHttpPlugin {
                fn manifest(&self) -> &'static str {
                    r#"manifest_version = 9
protocol = 1

[plugin]
id = "slowhttp"
title = "Slow HTTP"
version = "0.1.0"
description = "blocking HTTP test plugin"
kind = "compiled"
domains = ["slowhttp"]

[[commands]]
name = "slowhttp-write"
description = "blocking write"
effects = ["plugin-state"]
input_schema = { type = "object", properties = {}, additionalProperties = false }
"#
                }
                fn handle(
                    &self,
                    _name: &str,
                    _input: Value,
                    _cx: &mut umbel_sdk::Cx,
                ) -> umbel_sdk::Outcome {
                    self.started.notify_waiters();
                    while !self.release.load(std::sync::atomic::Ordering::SeqCst) {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    self.finished
                        .store(true, std::sync::atomic::Ordering::SeqCst);
                    umbel_sdk::success(json!({"written": true}))
                }
            }
            let ws_http = write_workspace(&format!(
                "{}\n[limits]\ncompiled_timeout_ms = 250\n\n[plugins]\nenabled = [\"slowhttp\"]\n\n[plugins.slowhttp]\nsource = \"compiled:slowhttp\"\n",
                gateway_toml(kit_a.gateway().issuer(), None)
            ));
            crate::support::gateway::write_keys(ws_http.path(), &kit_a);
            let host_http = HostBuilder::open(ws_http.path())
                .expect("open ws_http")
                .with_compiled(sdk(SlowHttpPlugin {
                    started: Arc::clone(&started),
                    release: Arc::clone(&release),
                    finished: Arc::clone(&finished),
                }))
                .seal()
                .expect("seal host_http");

            assert_eq!(live_count(), 0, "no live instances before HTTP serve");
            let server_http = host_http.http_server().expect("build http_server");
            let (addr, shutdown_tx, serve_handle) = rt.block_on(async {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let addr = listener.local_addr().unwrap();
                let (tx, rx) = tokio::sync::oneshot::channel::<()>();
                let handle = tokio::spawn(async move {
                    server_http
                        .serve(listener, async move {
                            let _ = rx.await;
                        })
                        .await
                });
                (addr, tx, handle)
            });

            // Wait for serving lease registration.
            let mut reg = false;
            for _ in 0..50 {
                if live_count() == 1 {
                    reg = true;
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            assert!(reg, "HTTP server must register shared lease");

            // Send an authenticated gateway MCP `tools/call` for `slowhttp-write`; it hits the
            // 250ms compiled timeout and returns `OUTCOME_UNKNOWN` while its detached
            // `store_blocking` worker is still running!
            let http_client = reqwest::Client::builder()
                .no_proxy()
                .build()
                .expect("build reqwest client");
            let mcp_url = format!("http://{addr}/mcp");
            let sign_post = || {
                kit_a
                    .gateway()
                    .assertion("https://127.0.0.1/mcp", "POST")
                    .claim("scope", json!("umbel:read umbel:write"))
                    .sign()
            };
            rt.block_on(async {
                // 1. Initialize MCP session.
                let init_resp = http_client
                    .post(&mcp_url)
                    .header("host", "127.0.0.1")
                    .header("accept", "application/json, text/event-stream")
                    .header("umbel-gateway-assertion", sign_post())
                    .json(&json!({
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "initialize",
                        "params": {
                            "protocolVersion": "2025-03-26",
                            "capabilities": {},
                            "clientInfo": { "name": "test", "version": "1.0" }
                        }
                    }))
                    .send()
                    .await
                    .expect("MCP initialize");
                assert_eq!(init_resp.status(), reqwest::StatusCode::OK);
                let session_id = init_resp
                    .headers()
                    .get("mcp-session-id")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned);

                // 2. Call `slowhttp-write` over HTTP; wait for its blocking worker to enter AND
                //    observe `OUTCOME_UNKNOWN` (meaning the HTTP handler exited!).
                let mut req = http_client
                    .post(&mcp_url)
                    .header("host", "127.0.0.1")
                    .header("accept", "application/json, text/event-stream")
                    .header("umbel-gateway-assertion", sign_post());
                if let Some(sid) = session_id {
                    req = req.header("mcp-session-id", sid);
                }
                let call_fut = req
                    .json(&json!({
                        "jsonrpc": "2.0",
                        "id": 2,
                        "method": "tools/call",
                        "params": {
                            "name": "afd-call",
                            "arguments": { "command": "slowhttp-write", "input": {} }
                        }
                    }))
                    .send();
                let (call_resp, ()) = tokio::join!(call_fut, started.notified());
                let call_resp = call_resp.expect("tools/call response");
                assert_eq!(call_resp.status(), reqwest::StatusCode::OK);
                let body = call_resp.text().await.expect("read tools/call body");
                assert!(
                    body.contains("OUTCOME_UNKNOWN"),
                    "expected OUTCOME_UNKNOWN after compiled_timeout_ms: {body}"
                );
            });

            // 3. Trigger HTTP shutdown while the detached `store_blocking` worker is STILL running!
            let _ = shutdown_tx.send(());
            std::thread::sleep(std::time::Duration::from_millis(250));
            assert!(
                !finished.load(std::sync::atomic::Ordering::SeqCst),
                "HTTP blocking worker must still be running before release"
            );
            assert_eq!(
                live_count(),
                1,
                "HTTP server MUST NOT deregister shared lease while detached store_blocking worker is still running"
            );

            // 4. Release the blocking worker -> HTTP serve finishes cleanly and deregisters!
            release.store(true, std::sync::atomic::Ordering::SeqCst);
            rt.block_on(async {
                tokio::time::timeout(std::time::Duration::from_secs(5), serve_handle)
                    .await
                    .expect("HTTP serve must finish promptly once blocking worker returns")
                    .expect("join HTTP serve")
                    .expect("HTTP serve clean ok");
            });
            assert!(
                finished.load(std::sync::atomic::Ordering::SeqCst),
                "blocking worker must have completed before HTTP serve exited"
            );
            assert_eq!(
                live_count(),
                0,
                "HTTP server must deregister once all admitted work completes"
            );

            // ---- Astra B1: Deferred usage writer (no purge outside lease) + stalled usage drain ----
            let (old_usage_id, db_now_ms) = umbel_store::blocking::in_blocking(|| {
                let c_pool = runtime_pool(&content);
                let k_pool = runtime_pool(&keyring);
                let ks = Pkcs11KeyService::open(Pkcs11Config {
                    module_path: hsm.module_path.clone(),
                    token_label: hsm.token_label.clone(),
                    pin: Zeroizing::new(hsm.pin.clone()),
                    deletion_delay_days: 7,
                })
                .expect("open pkcs11");
                let kr = Arc::new(Keyring::new(Arc::new(PostgresKeyring::new(
                    k_pool,
                    Arc::new(ks),
                ))));
                let naming = kr.load_long_lived_key(NAMING_KEY).expect("naming key");
                let schema = SchemaName::for_space(&naming, STATE_SPACE_NAME);
                let ctx = PgStateContext::new(c_pool, kr, "pg".to_owned(), schema, 24);
                let db_now = ctx.query_db_clock_ms().expect("db clock");
                let pg = PgStateStores::new(ctx, umbel_store::conformance::suite_projection());
                let old_ms = db_now - 400 * 86_400_000;
                let old_iso = umbel_store::memory::format_instant(old_ms);
                let old_id = "unserved-http-must-not-purge-1";
                pg.usage
                    .import_record_with_seq(
                        9_999,
                        &json!({
                            "v": 1,
                            "id": old_id,
                            "at": old_iso,
                            "transport": "http",
                            "method": "tools/call",
                            "command": "workspace-status",
                            "space": null,
                            "task": null,
                            "principal": "human:test",
                            "actor": "human:test",
                            "agent": null,
                            "onBehalfOf": null,
                            "outcome": "ok",
                            "code": null,
                            "durationMs": 1,
                            "requestBytes": 16,
                            "responseBytes": 16
                        }),
                    )
                    .expect("import old usage record");
                (old_id.to_owned(), db_now)
            });

            // Build `HttpServer` and DROP it without calling `.serve()` -> MUST NOT purge PG!
            {
                let unserved = host_http.http_server().expect("build unserved http_server");
                drop(unserved);
            }
            std::thread::sleep(std::time::Duration::from_millis(150));
            let usage_snapshot = || {
                umbel_store::blocking::in_blocking(|| {
                    let c_pool = runtime_pool(&content);
                    let k_pool = runtime_pool(&keyring);
                    let ks = Pkcs11KeyService::open(Pkcs11Config {
                        module_path: hsm.module_path.clone(),
                        token_label: hsm.token_label.clone(),
                        pin: Zeroizing::new(hsm.pin.clone()),
                        deletion_delay_days: 7,
                    })
                    .expect("open pkcs11");
                    let kr = Arc::new(Keyring::new(Arc::new(PostgresKeyring::new(
                        k_pool,
                        Arc::new(ks),
                    ))));
                    let naming = kr.load_long_lived_key(NAMING_KEY).expect("naming key");
                    let schema = SchemaName::for_space(&naming, STATE_SPACE_NAME);
                    let ctx = PgStateContext::new(c_pool, kr, "pg".to_owned(), schema, 24);
                    let pg = PgStateStores::new(ctx, umbel_store::conformance::suite_projection());
                    pg.usage.snapshot_records().expect("snapshot usage")
                })
            };
            assert!(
                usage_snapshot()
                    .iter()
                    .any(|(_, rec)| rec["id"] == json!(old_usage_id)),
                "unserved HttpServer MUST NOT start usage writer or purge @state outside a lease"
            );

            // ---- Astra B1 (stalled usage drain) + Astra B8 (JWKS TOCTOU) + Astra B12 (DB clock) ----
            let usage_stalled = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let usage_release = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let _usage_rel_guard = ReleaseOnDrop(Arc::clone(&usage_release));
            let us_flag = Arc::clone(&usage_stalled);
            let ur_flag = Arc::clone(&usage_release);

            let ws_gw_hard = write_workspace(&format!(
                "{}\n[usage]\nenabled = true\nretention_days = 90\n",
                gateway_toml(kit_a.gateway().issuer(), None)
            ));
            crate::support::gateway::write_keys(ws_gw_hard.path(), &kit_a);
            // Skew local auth clock by +10 minutes so local-clock validation would reject a
            // fresh `db_now` assertion as expired; PostgreSQL `clock_timestamp()` MUST admit it!
            let host_gw_fast = HostBuilder::open(ws_gw_hard.path())
                .expect("open ws_gw_hard")
                .with_auth_clock(afd::fixed_clock(db_now_ms + 600_000))
                .with_usage_stall(move |_n| {
                    us_flag.store(true, std::sync::atomic::Ordering::SeqCst);
                    while !ur_flag.load(std::sync::atomic::Ordering::SeqCst) {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    Ok(())
                })
                .seal()
                .expect("seal host_gw_fast");
            // Astra B8: Overwrite `gateway.jwks.json` on disk with `kit_b` AFTER `seal()` and
            // BEFORE `http_server()` -> live verifier MUST still serve `kit_a` (zero TOCTOU)!
            crate::support::gateway::write_keys(ws_gw_hard.path(), &kit_b);
            let server_gw_fast = host_gw_fast
                .http_server()
                .expect("build gw_fast http_server");

            let (gw_addr, gw_stop_tx, gw_serve) = rt.block_on(async {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let addr = listener.local_addr().unwrap();
                let (tx, rx) = tokio::sync::oneshot::channel::<()>();
                let handle = tokio::spawn(async move {
                    server_gw_fast
                        .serve(listener, async move {
                            let _ = rx.await;
                        })
                        .await
                });
                (addr, tx, handle)
            });
            for _ in 0..50 {
                if live_count() == 1 {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            assert_eq!(live_count(), 1, "gw_fast must register shared lease");

            let gw_url = format!("http://{gw_addr}/mcp");
            // Assertion signed by overwritten disk key `kit_b` MUST be rejected (401)!
            let kit_b_jwt = kit_b
                .gateway()
                .assertion("https://127.0.0.1/mcp", "POST")
                .claim("scope", json!("umbel:read"))
                .sign();
            // Assertion signed by originally fingerprinted `kit_a` (issued at `db_now`, valid 30s)
            // MUST succeed despite +10m local clock skew AND trigger a usage append!
            let kit_a_jwt = kit_a
                .gateway()
                .assertion("https://127.0.0.1/mcp", "POST")
                .claim("scope", json!("umbel:read"))
                .sign();
            rt.block_on(async {
                let bad_resp = http_client
                    .post(&gw_url)
                    .header("Host", "127.0.0.1")
                    .header("Umbel-Gateway-Assertion", &kit_b_jwt)
                    .header("Accept", "application/json, text/event-stream")
                    .json(&json!({
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "initialize",
                        "params": {
                            "protocolVersion": "2025-03-26",
                            "capabilities": {},
                            "clientInfo": { "name": "test", "version": "0.1" }
                        }
                    }))
                    .send()
                    .await
                    .expect("send kit_b assertion");
                assert_eq!(
                    bad_resp.status(),
                    reqwest::StatusCode::UNAUTHORIZED,
                    "overwritten disk JWKS must NOT replace preloaded fingerprinted keys"
                );

                let ok_resp = http_client
                    .post(&gw_url)
                    .header("Host", "127.0.0.1")
                    .header("Umbel-Gateway-Assertion", &kit_a_jwt)
                    .header("Accept", "application/json, text/event-stream")
                    .json(&json!({
                        "jsonrpc": "2.0",
                        "id": 2,
                        "method": "initialize",
                        "params": {
                            "protocolVersion": "2025-03-26",
                            "capabilities": {},
                            "clientInfo": { "name": "test", "version": "0.1" }
                        }
                    }))
                    .send()
                    .await
                    .expect("send kit_a assertion under +10m local clock skew");
                assert_eq!(
                    ok_resp.status(),
                    reqwest::StatusCode::OK,
                    "gateway verifier must validate assertion against PostgreSQL clock_timestamp(), not +10m skewed local clock"
                );
                let _ = ok_resp.text().await;

                // Send `tools/list` (which is metered by `usage::observe`) to enter the usage stall!
                let list_jwt = kit_a
                    .gateway()
                    .assertion("https://127.0.0.1/mcp", "POST")
                    .claim("scope", json!("umbel:read"))
                    .sign();
                let list_resp = http_client
                    .post(&gw_url)
                    .header("Host", "127.0.0.1")
                    .header("Umbel-Gateway-Assertion", &list_jwt)
                    .header("Accept", "application/json, text/event-stream")
                    .json(&json!({
                        "jsonrpc": "2.0",
                        "id": 3,
                        "method": "tools/list",
                        "params": {}
                    }))
                    .send()
                    .await
                    .expect("send tools/list for usage stall");
                assert_eq!(list_resp.status(), reqwest::StatusCode::OK);
                let _ = list_resp.text().await;
            });

            // Wait for the usage writer thread to enter the stall hook, then trigger HTTP shutdown.
            for _ in 0..80 {
                if usage_stalled.load(std::sync::atomic::Ordering::SeqCst) {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
            assert!(
                usage_stalled.load(std::sync::atomic::Ordering::SeqCst),
                "usage writer must enter stall before shutdown test"
            );
            let _ = gw_stop_tx.send(());
            std::thread::sleep(std::time::Duration::from_millis(250));
            assert_eq!(
                live_count(),
                1,
                "HTTP server MUST NOT deregister shared lease while usage writer append is stalled"
            );
            usage_release.store(true, std::sync::atomic::Ordering::SeqCst);
            rt.block_on(async {
                tokio::time::timeout(std::time::Duration::from_secs(5), gw_serve)
                    .await
                    .expect("gw_fast serve must finish once usage stall releases")
                    .expect("join gw_fast serve")
                    .expect("gw_fast serve clean ok");
            });
            assert_eq!(
                live_count(),
                0,
                "gw_fast must deregister after usage writer finishes"
            );
            // Verify the usage writer purged the 400-day-old record AND appended the new one!
            let post_usage = usage_snapshot();
            assert!(
                !post_usage
                    .iter()
                    .any(|(_, rec)| rec["id"] == json!(old_usage_id)),
                "started usage writer must purge expired records under serving lease"
            );
            assert!(
                !post_usage.is_empty(),
                "queued usage record must be persisted before deregistration"
            );

            // Replay of the EXACT same `kit_a_jwt` on a `-10m`-skewed peer MUST be rejected (401)!
            crate::support::gateway::write_keys(ws_gw_hard.path(), &kit_a);
            let host_gw_slow = HostBuilder::open(ws_gw_hard.path())
                .expect("open ws_gw_hard for replay")
                .with_auth_clock(afd::fixed_clock(db_now_ms - 600_000))
                .seal()
                .expect("seal host_gw_slow");
            let server_gw_slow = host_gw_slow
                .http_server()
                .expect("build gw_slow http_server");
            rt.block_on(async {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let slow_addr = listener.local_addr().unwrap();
                let (tx, rx) = tokio::sync::oneshot::channel::<()>();
                let handle = tokio::spawn(async move {
                    server_gw_slow
                        .serve(listener, async move {
                            let _ = rx.await;
                        })
                        .await
                });
                for _ in 0..50 {
                    if live_count() == 1 {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
                let replay_resp = http_client
                    .post(format!("http://{slow_addr}/mcp"))
                    .header("Host", "127.0.0.1")
                    .header("Umbel-Gateway-Assertion", &kit_a_jwt)
                    .header("Accept", "application/json, text/event-stream")
                    .json(&json!({
                        "jsonrpc": "2.0",
                        "id": 3,
                        "method": "initialize",
                        "params": {
                            "protocolVersion": "2025-03-26",
                            "capabilities": {},
                            "clientInfo": { "name": "test", "version": "0.1" }
                        }
                    }))
                    .send()
                    .await
                    .expect("send replay assertion");
                assert_eq!(
                    replay_resp.status(),
                    reqwest::StatusCode::UNAUTHORIZED,
                    "replayed gateway assertion must be rejected by -10m skewed peer"
                );
                let _ = tx.send(());
                handle.await.unwrap().expect("gw_slow clean shutdown");
            });

            // ---- Astra B7: Directory plugin file-backed schema edit changes deployment.config ----
            let write_dir_plugin = |root: &std::path::Path, schema_desc: &str| {
                let pdir = root.join("plugins/schema-check");
                std::fs::create_dir_all(pdir.join("schemas")).unwrap();
                std::fs::create_dir_all(pdir.join("packs/voice")).unwrap();
                std::fs::write(
                    pdir.join("packs/voice/pack.toml"),
                    "pack_version = 1\nid = \"voice\"\nplugin = \"schemacheck\"\nversion = \"1.0.0\"\ntitle = \"Voice\"\ndescription = \"d\"\n",
                )
                .unwrap();
                std::fs::write(
                    pdir.join("umbel-plugin.toml"),
                    r#"manifest_version = 9
protocol = 1

[plugin]
id = "schemacheck"
title = "Schema Check"
version = "0.1.0"
description = "directory plugin with file-backed schema"
kind = "pack"

[config]
schema = "schemas/config.json"

[[packs]]
id = "voice"
path = "packs/voice"
"#,
                )
                .unwrap();
                std::fs::write(
                    pdir.join("schemas/config.json"),
                    serde_json::to_string(&json!({
                        "type": "object",
                        "description": schema_desc,
                        "properties": {},
                        "additionalProperties": false
                    }))
                    .unwrap(),
                )
                .unwrap();
            };
            let schema_toml_opt = format!(
                "{}\n[plugins]\nenabled = [\"schemacheck\"]\n\n[plugins.schemacheck]\nsource = \"plugins/schema-check\"\n",
                gateway_toml(kit_a.gateway().issuer(), None)
            );
            let ws_sc_a = write_workspace(&schema_toml_opt);
            let ws_sc_b = write_workspace(&schema_toml_opt);
            crate::support::gateway::write_keys(ws_sc_a.path(), &kit_a);
            crate::support::gateway::write_keys(ws_sc_b.path(), &kit_a);
            write_dir_plugin(ws_sc_a.path(), "peer-a-schema");
            write_dir_plugin(ws_sc_b.path(), "peer-b-schema-changed");
            let host_sc_a = HostBuilder::open(ws_sc_a.path())
                .expect("open ws_sc_a")
                .seal()
                .expect("seal host_sc_a");
            let host_sc_b = HostBuilder::open(ws_sc_b.path())
                .expect("open ws_sc_b")
                .seal()
                .expect("seal host_sc_b");
            rt.block_on(async {
                let server_sc_a = host_sc_a.http_server().expect("http_server sc_a");
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let (tx, rx) = tokio::sync::oneshot::channel::<()>();
                let handle = tokio::spawn(async move {
                    server_sc_a
                        .serve(listener, async move {
                            let _ = rx.await;
                        })
                        .await
                });
                let mut mismatch = false;
                for _ in 0..50 {
                    if host_sc_b.check_backends_at_start().is_err() {
                        mismatch = true;
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
                assert!(
                    mismatch,
                    "changing ONLY a directory plugin's file-backed JSON schema MUST fail deployment.config"
                );
                let err_sc = host_sc_b.check_backends_at_start().unwrap_err();
                assert!(
                    err_sc.message().contains("deployment.config"),
                    "expected deployment.config mismatch for schema-only drift: {err_sc:?}"
                );
                let _ = tx.send(());
                handle.await.unwrap().expect("sc_a clean shutdown");
            });
        },
    );
}

/// A plugin's gated task (manifest version 8+, D241) in a shared deployment (#4544): PostgreSQL
/// `@state` keeps task input (`TaskStore::keeps_input() == true`), so the host keeps the plugin's
/// confirmation-gated `task = "optional"` command as optional and advertises AFD `tasks` 1.1.
#[test]
fn shared_deployment_keeps_task_input_and_advertises_tasks_1_1() {
    run_with_isolated_softhsm(
        "deployment::shared_deployment_keeps_task_input_and_advertises_tasks_1_1",
        |hsm| {
            let [content, keyring] = PgCluster::start_many().expect("start PostgreSQL clusters");
            let rt = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .expect("tokio runtime");
            let kit = rt
                .block_on(umbel_testkit_idp::TestIdp::start())
                .expect("start TestIdp");
            let base_toml = render_shared_toml(&content, &keyring, &hsm, "shared", 24, false)
                .replace(
                    "public_url = \"https://umbel.example.com/mcp\"\nallowed_hosts = [\"umbel.example.com\"]\n\n[auth]\nmode = \"oauth\"\n\n[auth.namespaces.corp]\n\n[auth.issuers.corp-idp]\nissuer = \"https://idp.example.com\"\naccess_tokens = true\nnamespace = \"corp\"",
                    &format!(
                        "public_url = \"https://127.0.0.1/mcp\"\nallowed_hosts = [\"127.0.0.1\"]\n\n[auth]\nmode = \"gateway\"\n\n[auth.namespaces.corp]\n\n[auth.gateway]\nalias = \"edge\"\nnamespace = \"corp\"\nissuer = {}\nkeys = \"gateway/jwks.json\"\nmax_scopes = [\"umbel:read\", \"umbel:write\"]",
                        toml_str(kit.gateway().issuer())
                    ),
                );
            let shared_toml = format!("{base_toml}\n[plugins]\nenabled = [\"asker\"]\n");
            let ws = write_workspace(&shared_toml);
            crate::support::gateway::write_keys(ws.path(), &kit);
            let (init_out, init_json) = run_umbel_json(ws.path(), &["call", "store-init"]);
            assert!(
                init_out.status.success() && init_json["success"] == json!(true),
                "shared store-init failed: {init_json}"
            );
            let now_ms = chrono::Utc::now().timestamp_millis();

            const ASKER: &str = "manifest_version = 9\nprotocol = 1\n\n[plugin]\nid = \"asker\"\ntitle = \"Asker\"\nversion = \"0.1.0\"\ndescription = \"Gated tasks.\"\nkind = \"compiled\"\ndomains = [\"asker\"]\n\n[[commands]]\nname = \"asker-confirm\"\ndescription = \"Echo once confirmed.\"\neffects = [\"plugin-state\"]\ninput_schema = { type = \"object\" }\nconfirm_prompt = \"Run it?\"\ntask = \"optional\"\n\n[[commands]]\nname = \"asker-plain\"\ndescription = \"Echo.\"\neffects = [\"plugin-state\"]\ninput_schema = { type = \"object\" }\ntask = \"optional\"\n";
            let make_plugin = || {
                support::plugins::Raw::new(ASKER.to_owned(), |_| {
                    Ok(["asker-confirm", "asker-plain"]
                        .into_iter()
                        .map(|name| support::plugins::closure(name, |input, _| afd::success(input)))
                        .collect())
                })
            };

            // A pre-#4544 `0.1.0` full-scope suite-v5 report (which only ran `claims_no_input`)
            // MUST NOT admit an upgraded `tasks` 1.1 (`0.2.0`) shared deployment.
            seed_signed_certification_for_version(
                &content,
                &keyring,
                &hsm,
                CertificationScope::Full,
                now_ms,
                "0.1.0",
            );
            let stale_err = HostBuilder::open(ws.path())
                .expect("open workspace")
                .with_compiled(make_plugin())
                .seal()
                .err()
                .expect("pre-#4544 0.1.0 certificate must be rejected by 0.2.0 binary");
            assert_eq!(
                stale_err.code(),
                "STORE_BACKEND_UNCERTIFIED",
                "expected STORE_BACKEND_UNCERTIFIED for pre-#4544 0.1.0 report, got {stale_err:?}"
            );

            // Once recertified under the current crate version (`0.2.0`), the host seals, keeps
            // the gated plugin task optional, and advertises AFD `tasks` 1.1.
            seed_signed_certification(&content, &keyring, &hsm, CertificationScope::Full, now_ms);
            let host = HostBuilder::open(ws.path())
                .expect("open workspace")
                .with_compiled(make_plugin())
                .seal()
                .expect("a shared host with a gated plugin task seals");
            let registry = host.registry();
            let gated = registry.get("asker-confirm").expect("asker-confirm");
            assert_eq!(gated.task_support(), afd::TaskSupport::Optional);
            assert_eq!(gated.confirm_prompt.as_deref(), Some("Run it?"));
            assert_eq!(
                registry
                    .get("asker-plain")
                    .expect("asker-plain")
                    .task_support(),
                afd::TaskSupport::Optional
            );
            let server = host.http_server().expect("build http_server");
            rt.block_on(async {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let addr = listener.local_addr().unwrap();
                let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
                let serve_handle = tokio::spawn(async move {
                    server
                        .serve(listener, async move {
                            let _ = shutdown_rx.await;
                        })
                        .await
                });
                let http_client = reqwest::Client::builder()
                    .no_proxy()
                    .build()
                    .expect("reqwest client");
                let mcp_url = format!("http://{addr}/mcp");
                let sign_post = || {
                    kit.gateway()
                        .assertion("https://127.0.0.1/mcp", "POST")
                        .claim("scope", json!("umbel:read umbel:write"))
                        .sign()
                };
                let discover: Value = http_client
                    .post(&mcp_url)
                    .header("host", "127.0.0.1")
                    .header("accept", "application/json, text/event-stream")
                    .header("mcp-protocol-version", "2026-07-28")
                    .header("mcp-method", "server/discover")
                    .header("umbel-gateway-assertion", sign_post())
                    .json(&json!({
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "server/discover",
                        "params": { "_meta": umbel::testkit::mcp::modern_meta() },
                    }))
                    .send()
                    .await
                    .expect("MCP server/discover")
                    .json()
                    .await
                    .expect("decode server/discover");
                assert_eq!(
                    discover["result"]["_meta"]["dev.afd/contract"]["profiles"]["tasks"],
                    json!({ "version": "1.1" }),
                    "shared deployment server/discover must advertise tasks 1.1: {discover}"
                );
                let init: Value = http_client
                    .post(&mcp_url)
                    .header("host", "127.0.0.1")
                    .header("accept", "application/json, text/event-stream")
                    .header("umbel-gateway-assertion", sign_post())
                    .json(&json!({
                        "jsonrpc": "2.0",
                        "id": 2,
                        "method": "initialize",
                        "params": {
                            "protocolVersion": "2025-11-25",
                            "capabilities": {},
                            "clientInfo": { "name": "test", "version": "0" },
                        },
                    }))
                    .send()
                    .await
                    .expect("MCP initialize")
                    .json()
                    .await
                    .expect("decode initialize");
                assert_eq!(
                    init["result"]["_meta"]["dev.afd/contract"]["profiles"]["tasks"],
                    json!({ "version": "1.1" }),
                    "shared deployment initialize must advertise tasks 1.1: {init}"
                );
                let _ = shutdown_tx.send(());
                let _ = serve_handle.await;
            });

            // A peer registered with a different deployment config digest cannot coexist with this
            // `tasks` 1.1 (v11) peer: `check_backends_at_start` fails closed with
            // `deployment.config`. (That a real pre-#4544 v10 digest differs from v11 is proven by
            // `deployment_config_digest_separates_tasks_1_1_peers_from_pre_4544_v10_peers`.)
            host.deregister_shared_instance().unwrap();
            umbel_store::blocking::in_blocking(|| {
                let c_pool = runtime_pool(&content);
                let k_pool = runtime_pool(&keyring);
                let ks = Pkcs11KeyService::open(Pkcs11Config {
                    module_path: hsm.module_path.clone(),
                    token_label: hsm.token_label.clone(),
                    pin: Zeroizing::new(hsm.pin.clone()),
                    deletion_delay_days: 7,
                })
                .expect("open pkcs11");
                let kr = Arc::new(Keyring::new(Arc::new(PostgresKeyring::new(
                    k_pool,
                    Arc::new(ks),
                ))));
                let nk = kr.load_long_lived_key(NAMING_KEY).unwrap();
                let schema = SchemaName::for_space(&nk, STATE_SPACE_NAME);
                let ctx = PgStateContext::new(c_pool, kr, "pg".to_owned(), schema, 24);
                ctx.deployment_registry()
                    .register_instance(
                        "mismatched-digest-peer",
                        env!("CARGO_PKG_VERSION"),
                        "sha256:0000000000000000000000000000000000000000000000000000000000000010",
                        umbel_store_postgres::DEFAULT_INSTANCE_LIVE_TTL_MS,
                    )
                    .expect("seed peer lease with mismatched digest");
            });
            let peer_host = HostBuilder::open(ws.path())
                .expect("open workspace")
                .with_compiled(make_plugin())
                .seal()
                .expect("seal tasks 1.1 peer before admission check");
            let peer_err = peer_host
                .check_backends_at_start()
                .expect_err("peer must refuse to join alongside a peer with a different digest");
            assert!(
                peer_err.message().contains("deployment.config")
                    && peer_err.message().contains("config digest"),
                "expected deployment.config config-digest refusal against mismatched-digest peer, got {peer_err:?}"
            );
        },
    );
}

/// End-to-end `umbel store move --state --to pg` test: populates all 8 local state stores, verifies
/// zero secret leakage on stdout/stderr, confirms post-cutover `store-move-abort --state` refusal
/// under `JournalPolicy::Required`, deletes local state copies, and verifies two shared hosts read
/// back every migrated key, event, cursor, nonce, person decision/login, task, and usage event/drop.
#[test]
fn store_move_state_migrates_all_stores_verifies_deletes_local_and_enables_shared() {
    run_with_isolated_softhsm(
        "deployment::store_move_state_migrates_all_stores_verifies_deletes_local_and_enables_shared",
        |hsm| {
            let [content, keyring] = PgCluster::start_many().expect("start PostgreSQL clusters");

            let single_cli_toml = render_shared_toml(&content, &keyring, &hsm, "single", 24, false);
            let single_probe_toml =
                render_shared_toml(&content, &keyring, &hsm, "single", 24, true);
            let ws = write_workspace(&single_cli_toml);
            std::fs::create_dir_all(ws.path().join("spaces/main/notes")).unwrap();

            let (init_out, init_json) = run_umbel_json(ws.path(), &["call", "store-init"]);
            assert!(
                init_out.status.success() && init_json["success"] == json!(true),
                "store-init failed: {init_json}"
            );
            let now_ms = chrono::Utc::now().timestamp_millis();
            seed_signed_certification(&content, &keyring, &hsm, CertificationScope::Full, now_ms);

            std::fs::write(ws.path().join("umbel.toml"), &single_probe_toml).unwrap();
            let host = host_with_probe(ws.path());
            let orig_approval = host.workspace().approval_key().unwrap();
            let orig_confirm = host.workspace().confirmation_key().unwrap();
            let orig_limits = host.workspace().limits_key().unwrap();
            let orig_cursor = host.workspace().cursor_key().unwrap();
            let orig_person = host.workspace().person_key().unwrap();
            let orig_relay = host.workspace().relay_key().unwrap();

            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("tokio runtime");
            let writer = Actor::new(ActorKind::Human).with_id("corp/ada");
            let put = rt.block_on(host.registry().execute(
                "sp-write",
                json!({
                    "space": "main",
                    "op": "doc-put",
                    "args": {"id": "notes/pre-move", "text": "migrated doc", "access": ["space"]}
                }),
                Some(host.context(writer.clone()).with_interface(CommandInterface::Mcp)),
            ));
            assert!(put.success, "pre-move sp-write failed: {put:?}");

            let listed = rt.block_on(host.registry().execute(
                "event-list",
                json!({"space": "main"}),
                Some(host.context(writer.clone())),
            ));
            let cursor_before = listed.data.as_ref().unwrap()["cursor"]
                .as_str()
                .unwrap()
                .to_owned();
            let ack = rt.block_on(host.registry().execute(
                "event-ack",
                json!({"space": "main", "cursor": cursor_before}),
                Some(host.context(writer.clone())),
            ));
            assert!(ack.success, "pre-move event-ack failed: {ack:?}");

            let pkce_verifier = "pkce-secret-verifier-canary-0123456789abcdef";
            let layout = host.workspace().layout().clone();
            let future_ms = now_ms + 3_600_000;
            umbel_store::blocking::in_blocking(|| {
                let nonces = SqliteNonces::new(&layout.nonces_store(), 5_000);
                assert!(
                    nonces
                        .consume("nonce:migrated-1", future_ms, now_ms)
                        .unwrap()
                );

                let limits = SqliteLimits::open(&layout.limits_store(), 5_000).unwrap();
                let _ = limits.hit("limit:k1", 10, 60_000, now_ms).unwrap();
                limits.bytes_add("limit:b1", 4096, 60_000, now_ms).unwrap();

                let person = SqlitePerson::new(&layout.person_store(), 5_000);
                person
                    .create(
                        &NewDecision {
                            id: "dec-migrated-1".to_owned(),
                            for_: PersonDecisionFor {
                                actor: PersonActorRef {
                                    kind: umbel_store::ActorKind::Agent,
                                    id: Some("corp/bot".to_owned()),
                                    on_behalf_of: Some("corp/ada".to_owned()),
                                },
                                client_id: Some("client-1".to_owned()),
                                issuer: Some("corp-idp".to_owned()),
                                namespace: "corp".to_owned(),
                                subject: "ada".to_owned(),
                            },
                            command: "sp-write".to_owned(),
                            input_digest: "sha256:abcd".to_owned(),
                            properties: Map::new(),
                            spaces: vec!["main".to_owned()],
                            chain: Vec::new(),
                            trace_id: Some("trace-move-1".to_owned()),
                            created_ms: now_ms,
                            expires_ms: future_ms,
                            binding: None,
                        },
                        now_ms,
                    )
                    .unwrap();
                let _ = person
                    .start_login(
                        &NewLogin {
                            id: "login-migrated-1".to_owned(),
                            decision: "dec-migrated-1".to_owned(),
                            verifier: pkce_verifier.to_owned(),
                            nonce: "oidc-nonce-migrated-1".to_owned(),
                            browser_hash: "bhash-migrated-1".to_owned(),
                            created_ms: now_ms,
                            expires_ms: future_ms,
                        },
                        now_ms,
                    )
                    .unwrap();

                let tasks = SqliteTasks::new(&layout.tasks_store(), 5_000);
                let _ = tasks
                    .create(
                        &TaskRecord {
                            id: "task-migrated-1".to_owned(),
                            owner_digest: "owner-digest-1".to_owned(),
                            owner: json!({"principal": "human:corp/ada"}),
                            command: "sp-write".to_owned(),
                            space: "main".to_owned(),
                            readers: vec!["r1".to_owned()],
                            mutation: true,
                            status: TaskStatus::Working,
                            status_message: Some("running".to_owned()),
                            created_ms: now_ms,
                            updated_ms: now_ms,
                            ttl_ms: 3_600_000,
                            expires_ms: future_ms,
                            poll_interval_ms: 1_000,
                            cancel_requested: false,
                            lease: Some(umbel_store::state::TaskLease {
                                process: "inst-pre-move".to_owned(),
                                until_ms: future_ms,
                            }),
                            result: None,
                            error: None,
                            input: umbel_store::state::TaskInput {
                                handler_started: Some(false),
                                snapshot: Some(json!({ "space": "main", "migrated": true })),
                                ..umbel_store::state::TaskInput::default()
                            },
                        },
                        TaskLimits {
                            max_per_owner: 16,
                            max_total: 64,
                        },
                        &|| now_ms,
                    )
                    .unwrap();

                let usage = SqliteUsage::new(&layout.usage_store(), 5_000);
                let rec = json!({
                    "version": 1,
                    "id": "u-migrated-1",
                    "at": umbel_store::memory::format_instant(now_ms),
                    "trace": "trace-move-1",
                    "principal": "human:corp/ada",
                    "actor": "human:corp/ada",
                    "namespace": "corp",
                    "transport": "http",
                    "method": "tools/call",
                    "tool": "sp-write",
                    "command": "sp-write",
                    "space": "main",
                    "outcome": "ok",
                    "bytesIn": 128,
                    "bytesOut": 256,
                    "durationMs": 5,
                    "task": Value::Null,
                });
                usage
                    .append(&[rec], 2, now_ms, now_ms - 86_400_000)
                    .unwrap();
            });
            std::fs::write(ws.path().join("state/moved.json"), "{}").unwrap();
            std::fs::write(ws.path().join("state/spaces/main/moved.json"), "{}").unwrap();
            // #6273: what a finished space move, the HTTP server and a host-key rotation leave.
            for (rel, body) in [
                (
                    "spaces/main/move.json",
                    r#"{"version":1,"state":"retired","moveId":"mv-1","targetBackend":"pg","retiredAt":"2026-12-01T00:01:00.000Z"}"#,
                ),
                ("spaces/main/move.lock", ""),
                ("spaces/main/handle.lock", ""),
                ("keys/.rekey.lock", ""),
                ("keys/http.token.generation", "generation-1"),
            ] {
                std::fs::write(ws.path().join("state").join(rel), body).unwrap();
            }
            drop(host);

            let key_hexes: Vec<String> = [
                &orig_approval,
                &orig_confirm,
                &orig_limits,
                &orig_cursor,
                &orig_person,
                &orig_relay,
            ]
            .iter()
            .map(|k| encode_hex(k))
            .collect();
            let mut secrets = collect_secrets(&content, Some(&keyring), Some(&hsm));
            for kh in &key_hexes {
                secrets.push(kh.as_str());
            }
            secrets.push(pkce_verifier);

            std::fs::write(ws.path().join("umbel.toml"), &single_cli_toml).unwrap();
            let (move_out, move_json) =
                run_umbel_json(ws.path(), &["store", "move", "--state", "--to", "pg"]);
            assert_no_secrets_leaked(&move_out, &secrets);
            assert!(
                move_out.status.success() && move_json["success"] == json!(true),
                "store-move --state failed:\njson: {move_json}\nstderr:\n{}",
                String::from_utf8_lossy(&move_out.stderr)
            );
            let data = &move_json["data"];
            assert_eq!(data["backend"], json!("pg"));
            assert_eq!(data["verified"], json!(true));
            assert_eq!(data["deletedLocalState"], json!(true));
            assert_eq!(data["counts"]["keys"], json!(6));
            assert!(data["counts"]["journal"].as_u64().unwrap_or(0) >= 1);
            assert_eq!(data["counts"]["events"], json!(1));
            assert_eq!(data["counts"]["cursors"], json!(1));
            assert_eq!(data["counts"]["nonces"], json!(1));
            assert!(data["counts"]["limitHits"].as_u64().unwrap_or(0) >= 1);
            assert!(data["counts"]["limitBytes"].as_u64().unwrap_or(0) >= 1);
            assert_eq!(data["counts"]["decisions"], json!(1));
            assert_eq!(data["counts"]["logins"], json!(1));
            assert_eq!(data["counts"]["tasks"], json!(1));
            assert!(data["counts"]["usageRecords"].as_u64().unwrap_or(0) >= 1);
            assert_eq!(data["counts"]["usageDrops"], json!(1));

            assert_no_local_state_files(ws.path());

            // Post-cutover `store-move-abort --state` under `JournalPolicy::Required` must refuse
            // before touching `state/`.
            {
                let _ = std::fs::remove_file(ws.path().join("state/lock"));
                let _ = std::fs::remove_dir_all(ws.path().join("state/locks"));
                let mut before_entries: Vec<String> = std::fs::read_dir(ws.path().join("state"))
                    .expect("read state/ before")
                    .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                    .collect();
                before_entries.sort();
                let mut env = umbel::cli::Environment::from_process();
                env.cwd = ws.path().to_path_buf();
                env.workspace = None;
                let mut abort_out = Vec::new();
                let abort_code = rt.block_on(umbel::cli::run(
                    [
                        "umbel",
                        "--workspace",
                        &ws.path().display().to_string(),
                        "store",
                        "move-abort",
                        "--state",
                    ],
                    &env,
                    &mut abort_out,
                    |builder| {
                        builder.with_journal_policies(
                            umbel::JournalPolicies::new()
                                .with("store-move-abort", umbel::JournalPolicy::Required),
                        )
                    },
                ));
                assert_eq!(abort_code, 1, "post-cutover store-move-abort must refuse");
                assert!(!ws.path().join("state/journal.ahead.jsonl").exists());
                let mut state_entries: Vec<String> = std::fs::read_dir(ws.path().join("state"))
                    .expect("read state/")
                    .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                    .collect();
                state_entries.sort();
                assert_eq!(state_entries, before_entries);
            }

            let shared_toml = render_shared_toml(&content, &keyring, &hsm, "shared", 24, true);
            std::fs::write(ws.path().join("umbel.toml"), &shared_toml).unwrap();
            let ws2 = write_workspace(&shared_toml);
            std::fs::create_dir_all(ws2.path().join("spaces/main/notes")).unwrap();

            let host1 = host_with_probe(ws.path());
            let host2 = host_with_probe(ws2.path());
            host1
                .check_backends_at_start()
                .expect("migrated host 1 must start cleanly in shared mode");
            host2
                .check_backends_at_start()
                .expect("host 2 must start cleanly alongside migrated host 1");

            assert_eq!(host1.workspace().approval_key().unwrap(), orig_approval);
            assert_eq!(host1.workspace().confirmation_key().unwrap(), orig_confirm);
            assert_eq!(host1.workspace().limits_key().unwrap(), orig_limits);
            assert_eq!(host1.workspace().cursor_key().unwrap(), orig_cursor);
            assert_eq!(host1.workspace().person_key().unwrap(), orig_person);
            assert_eq!(host1.workspace().relay_key().unwrap(), orig_relay);
            assert_eq!(host2.workspace().approval_key().unwrap(), orig_approval);

            let after_list = rt.block_on(host2.registry().execute(
                "event-list",
                json!({"space": "main"}),
                Some(host2.context(writer)),
            ));
            assert!(
                after_list.success,
                "post-move event-list failed: {after_list:?}"
            );
            assert_eq!(
                after_list.data.as_ref().unwrap()["acknowledged"].as_str(),
                Some(cursor_before.as_str())
            );

            umbel_store::blocking::in_blocking(|| {
                let c_pool = runtime_pool(&content);
                let k_pool = runtime_pool(&keyring);
                let ks = Pkcs11KeyService::open(Pkcs11Config {
                    module_path: hsm.module_path.clone(),
                    token_label: hsm.token_label.clone(),
                    pin: Zeroizing::new(hsm.pin.clone()),
                    deletion_delay_days: 7,
                })
                .expect("open pkcs11");
                let kr = Arc::new(Keyring::new(Arc::new(PostgresKeyring::new(
                    k_pool,
                    Arc::new(ks),
                ))));
                let nk = kr.load_long_lived_key(NAMING_KEY).unwrap();
                let schema = SchemaName::for_space(&nk, STATE_SPACE_NAME);
                let ctx = PgStateContext::new(c_pool, kr, "pg".to_owned(), schema, 24);
                let stores = PgStateStores::new(ctx, umbel_store::conformance::suite_projection());
                assert!(
                    !stores
                        .nonces
                        .consume("nonce:migrated-1", future_ms, now_ms)
                        .unwrap()
                );
                assert_eq!(
                    stores
                        .person
                        .decision("dec-migrated-1")
                        .unwrap()
                        .unwrap()
                        .command,
                    "sp-write"
                );
                assert_eq!(
                    stores
                        .person
                        .read_login_record("login-migrated-1")
                        .unwrap()
                        .unwrap()
                        .verifier,
                    pkce_verifier
                );
                let migrated_task = stores
                    .tasks
                    .read_task_record("task-migrated-1")
                    .unwrap()
                    .unwrap();
                assert_eq!(migrated_task.command, "sp-write");
                assert_eq!(migrated_task.input.handler_started, Some(false));
                assert_eq!(
                    migrated_task.input.snapshot,
                    Some(json!({ "space": "main", "migrated": true }))
                );
                let page = stores
                    .usage
                    .list(&UsageQuery {
                        readable: Readable::All,
                        principal: None,
                        since_ms: None,
                        until_ms: None,
                        before: None,
                        limit: 10,
                        keep_from_ms: i64::MIN,
                    })
                    .unwrap();
                assert!(
                    page.rows
                        .iter()
                        .any(|(_, r)| r["id"] == json!("u-migrated-1"))
                );
                assert_eq!(stores.usage.dropped(i64::MIN).unwrap(), 2);
            });

            let shared_cli_toml = render_shared_toml(&content, &keyring, &hsm, "shared", 24, false);
            std::fs::write(ws.path().join("umbel.toml"), &shared_cli_toml).unwrap();
            let (again_out, again_json) =
                run_umbel_json(ws.path(), &["store", "move", "--state", "--to", "pg"]);
            assert!(!again_out.status.success() && again_json["success"] == json!(false));

            host1.deregister_shared_instance().unwrap();
            host2.deregister_shared_instance().unwrap();
            drop((host1, host2));

            // Rotate from the peer. The original workspace remains fenced by state-moved.json.
            std::fs::write(ws2.path().join("umbel.toml"), &shared_cli_toml).unwrap();
            let (rotate, result) =
                run_umbel_json(ws2.path(), &["call", "store-rekey", "hostKeys=true"]);
            assert!(
                rotate.status.success() && result["success"] == true,
                "{result}"
            );
            std::fs::write(ws.path().join("umbel.toml"), &shared_toml).unwrap();
            assert!(ws.path().join("state/state-moved.json").is_file());
            let restarted = host_with_probe(ws.path());
            restarted
                .check_backends_at_start()
                .expect("restart after host-key rotation");
            assert!(restarted.workspace().approval_key().unwrap() != orig_approval);
            restarted.deregister_shared_instance().unwrap();
        },
    );
}

/// Astra #2 end-to-end regression: when `store-move --state` hits a target conflict against a
/// non-authoritative / stale `@state` database (whose `umbel_keyring.state_binding` fence has
/// advanced or moved to another primary), `store-move --state` MUST fail closed and PRESERVE
/// `state/state-move.json` intact rather than deleting it on an unverified absence.
#[test]
fn store_move_state_preserves_marker_on_authority_failure_and_aborts_cleanly() {
    run_with_isolated_softhsm(
        "deployment::store_move_state_preserves_marker_on_authority_failure_and_aborts_cleanly",
        |hsm| {
            let [content, keyring] = PgCluster::start_many().expect("start PostgreSQL clusters");

            let single_cli_toml = render_shared_toml(&content, &keyring, &hsm, "single", 24, false);
            let ws = write_workspace(&single_cli_toml);
            std::fs::create_dir_all(ws.path().join("spaces/main/notes")).unwrap();

            let (init_out, init_json) = run_umbel_json(ws.path(), &["call", "store-init"]);
            assert!(
                init_out.status.success() && init_json["success"] == json!(true),
                "store-init failed: {init_json}"
            );
            let now_ms = chrono::Utc::now().timestamp_millis();
            seed_signed_certification(&content, &keyring, &hsm, CertificationScope::Full, now_ms);

            // Derive exact target/keyring identities and schema to seed a valid `copy`-phase
            // `state/state-move.json`, then advance `umbel_keyring.state_binding.fence_seq` so
            // `content` fails authority verification (simulating a stale/demoted primary).
            let (target_sys_id, target_db, kr_sys_id, kr_db, state_schema) =
                umbel_store::blocking::in_blocking(|| {
                    let c_pool = runtime_pool(&content);
                    let k_pool = runtime_pool(&keyring);
                    let (t_sys, t_db) = c_pool.probe_database_identity().unwrap();
                    let (k_sys, k_db) = k_pool.probe_database_identity().unwrap();
                    let ks = Pkcs11KeyService::open(Pkcs11Config {
                        module_path: hsm.module_path.clone(),
                        token_label: hsm.token_label.clone(),
                        pin: Zeroizing::new(hsm.pin.clone()),
                        deletion_delay_days: 7,
                    })
                    .expect("open pkcs11");
                    let kr = Arc::new(Keyring::new(Arc::new(PostgresKeyring::new(
                        k_pool,
                        Arc::new(ks),
                    ))));
                    let nk = kr.load_long_lived_key(NAMING_KEY).unwrap();
                    let schema = SchemaName::for_space(&nk, STATE_SPACE_NAME);
                    (t_sys, t_db, k_sys, k_db, schema.as_str().to_owned())
                });

            std::fs::create_dir_all(ws.path().join("state")).unwrap();
            let marker_path = ws.path().join("state/state-move.json");
            let marker_body = json!({
                "moveId": "astra2-preserve-01",
                "target": "pg",
                "schema": state_schema,
                "targetSystemId": target_sys_id,
                "targetDatabase": target_db,
                "keyringSystemId": kr_sys_id,
                "keyringDatabase": kr_db,
                "phase": "copy",
                "verifiedNonKeyFiles": [],
                "verifiedKeyFiles": [],
                "verifiedFileDigests": {},
            });
            let marker_raw = serde_json::to_string_pretty(&marker_body).unwrap();
            std::fs::write(&marker_path, &marker_raw).unwrap();

            // Advance `umbel_keyring.state_binding.fence_seq` so `content` is stale/non-authoritative.
            keyring
                .run_sql_socket(
                    keyring.admin(),
                    keyring.database(),
                    "SET LOCAL umbel.mode = 'admin'; \
                     UPDATE umbel_keyring.state_binding \
                        SET fence_seq = fence_seq + 10, fence_nonce = 'otherprimarynonce000000000000000' \
                      WHERE id = 1;",
                )
                .expect("advance keyring fence_seq");

            let (move_out, move_json) =
                run_umbel_json(ws.path(), &["store", "move", "--state", "--to", "pg"]);
            assert!(
                !move_out.status.success() && move_json["success"] == json!(false),
                "store-move against stale primary must fail closed: {move_json}"
            );
            assert!(
                marker_path.exists(),
                "Astra #2: state/state-move.json MUST be preserved when @state authority verification fails"
            );
            assert_eq!(
                std::fs::read_to_string(&marker_path).unwrap(),
                marker_raw,
                "state/state-move.json contents must remain untouched"
            );

            // Rebind `content` cleanly via `umbel store rebind --state`, then verify
            // `umbel store move-abort --state` aborts the unverified marker cleanly!
            let (rebind_out, rebind_json) =
                run_umbel_json(ws.path(), &["store", "rebind", "--state"]);
            assert!(
                rebind_out.status.success() && rebind_json["success"] == json!(true),
                "store-rebind failed: {rebind_json}"
            );
            let (abort_out, abort_json) =
                run_umbel_json(ws.path(), &["store", "move-abort", "--state"]);
            assert!(
                abort_out.status.success() && abort_json["success"] == json!(true),
                "store-move-abort after rebind failed: {abort_json}"
            );
            assert_eq!(abort_json["data"]["aborted"], json!(true));
            assert!(
                !marker_path.exists(),
                "state/state-move.json must be removed after authorized store-move-abort"
            );
        },
    );
}
