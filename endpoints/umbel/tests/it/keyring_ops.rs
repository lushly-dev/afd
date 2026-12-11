//! Integration tests for `store-rekey` (epoch rotation, early destruction safety + confirmation,
//! `@state` rekey, live HTTP bearer token reload, `instances = "shared"` host-key rotation,
//! advancing-clock retirement stamps, partial `all=true` reporting, symlink refusal, and
//! secret-leakage hygiene; phase 6 specification sections 4.7, 5.3 and 7.1; lushly-dev/afd#3316).

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};

use afd::{Actor, ActorKind, Clock, CommandInterface, fixed_clock};
use serde_json::json;
use sha2::{Digest as _, Sha256};
use umbel::HostBuilder;
use umbel_store::conformance::{
    Certification, CertificationScope, CertifiedBackend, CertifiedSuite, SUITE_VERSION,
};
use umbel_store::state::{CursorActor, CursorRecord, CursorStore};
use umbel_store::{BackendKind, STORE_TRAITS_VERSION};
use umbel_store_postgres::seal::encode_hex;
use umbel_store_postgres::{
    ATTEST_KEY, CRATE_NAME, CRATE_VERSION, FilesKeyring, Keyring, KeyringBackend, NAMING_KEY,
    PgAdminConnection, PgConnectConfig, PgCursorStore, PgEndpoint, PgPool, PgRoleCredentials,
    PgStateContext, Pkcs11Config, Pkcs11KeyService, PostgresKeyring, SCHEMA_VERSION,
    STATE_SPACE_NAME, SchemaName, StoredCertification, record_certification,
};
use umbel_testkit_pg::PgCluster;
use zeroize::Zeroizing;

use crate::backends_pg::{
    PgTomlOptions, collect_secrets, render_pg_toml, run_umbel_json, run_with_isolated_softhsm,
    runtime_pool, write_workspace,
};
use crate::support::{self, Scripted};

const MS_PER_HOUR: i64 = 3_600_000;

struct AdvancingClock {
    current: AtomicI64,
    step_ms: i64,
}

impl Clock for AdvancingClock {
    fn now(&self) -> i64 {
        self.current.fetch_add(self.step_ms, Ordering::SeqCst)
    }
}

pub(super) fn cli_at(dir: &Path, now_ms: i64, args: &[&str]) -> support::Run {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(support::cli_with(dir, args, Scripted::no_terminal(), |b| {
        b.with_clock(fixed_clock(now_ms))
    }))
}

fn assert_run_no_secrets(run: &support::Run, secrets: &[&str]) {
    for secret in secrets {
        assert!(!secret.is_empty(), "test secret must be non-empty");
        assert!(
            !run.stdout.contains(secret),
            "secret leaked into CLI stdout (output redacted)"
        );
    }
}

/// Seed a validly MAC-signed certification row for fast `store-rekey` tests.
pub(super) fn seed_certification(
    pool: &PgPool,
    attest_key: &[u8; 32],
    scope: CertificationScope,
    now_ms: i64,
) {
    let server = pool.probe_server_info().expect("probe server info");
    let (groups, cases) = scope.expected_suite_counts();
    let cert = Certification {
        version: 1,
        scope,
        backend: CertifiedBackend {
            kind: BackendKind::Postgres,
            crate_name: CRATE_NAME.to_owned(),
            crate_version: CRATE_VERSION.to_owned(),
            schema: SCHEMA_VERSION,
        },
        server: Some(server.clone()),
        role: "runtime",
        suite: CertifiedSuite {
            store_traits: STORE_TRAITS_VERSION,
            suite_version: SUITE_VERSION,
            groups,
            cases,
        },
        at: umbel_store::memory::format_instant(now_ms),
        outcome: "passed",
        failures: Vec::new(),
        skipped: Vec::new(),
    };
    let signed = cert.sign(attest_key);
    let mac_hex = signed["mac"]
        .as_str()
        .and_then(|s| s.strip_prefix("hmac-sha256:"))
        .expect("signed certification carries hmac-sha256:<hex>");
    let mut mac_bytes = Vec::with_capacity(32);
    for pair in mac_hex.as_bytes().as_chunks::<2>().0 {
        let hi = (pair[0] as char).to_digit(16).expect("hex") as u8;
        let lo = (pair[1] as char).to_digit(16).expect("hex") as u8;
        mac_bytes.push((hi << 4) | lo);
    }
    let report_json = serde_json::to_vec(&signed).expect("serialize certification");
    record_certification(
        pool,
        &StoredCertification {
            crate_name: CRATE_NAME.to_owned(),
            crate_version: CRATE_VERSION.to_owned(),
            schema_version: SCHEMA_VERSION,
            server_product: server.product,
            server_major: server.major,
            suite_version: SUITE_VERSION,
            system_identifier: server.system_identifier,
            outcome: "passed".to_owned(),
            report_json,
            mac: mac_bytes,
            recorded_at: now_ms,
        },
    )
    .expect("record signed certification");
}

/// `store-rekey` is CLI-only and operator-only: absent from MCP and refused with
/// `COMMAND_NOT_EXPOSED` to MCP callers and non-operator library callers.
#[test]
fn store_rekey_is_cli_and_operator_only() {
    let content = PgCluster::start().expect("start content cluster");
    let toml = render_pg_toml(&PgTomlOptions {
        content: &content,
        pg_keyring: None,
        deletion_delay_days: 0,
        rotate_hours: Some(24),
        recovery_days: Some(30),
        deployment_state: None,
        extra_toml: "",
    });
    let ws = write_workspace(&toml);
    let host = HostBuilder::open(ws.path())
        .expect("open workspace")
        .seal()
        .expect("seal host");

    let def = host
        .registry()
        .get("store-rekey")
        .expect("store-rekey must be registered");
    assert!(def.expose.cli, "store-rekey must be exposed on CLI");
    assert!(!def.expose.mcp, "store-rekey must NOT be exposed on MCP");
    assert!(
        !def.expose.agent,
        "store-rekey must NOT be exposed to agents"
    );
    assert!(
        !def.expose.palette,
        "store-rekey must NOT be exposed on palette"
    );

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(async {
        let agent = Actor::new(ActorKind::Agent).with_id("agent:remote");
        let input = json!({ "all": true, "now": true });

        // Non-operator library caller (no sealed CLI mark) -> COMMAND_NOT_EXPOSED.
        let lib_ctx = host.context(agent.clone());
        let lib_res = host
            .registry()
            .execute("store-rekey", input.clone(), Some(lib_ctx))
            .await;
        assert!(!lib_res.success, "store-rekey must fail for library caller");
        assert_eq!(
            lib_res.error.as_ref().map(|e| e.code.as_str()),
            Some(afd::error_codes::COMMAND_NOT_EXPOSED),
            "store-rekey library caller must get COMMAND_NOT_EXPOSED: {lib_res:?}"
        );

        // Non-operator library caller with an undeclared space must STILL get COMMAND_NOT_EXPOSED
        // rather than SPACE_NOT_FOUND (consistent refusal ordering across inputs).
        let bad_space_ctx = host.context(agent.clone());
        let bad_space_res = host
            .registry()
            .execute(
                "store-rekey",
                json!({ "space": "nonexistent", "now": true }),
                Some(bad_space_ctx),
            )
            .await;
        assert!(!bad_space_res.success);
        assert_eq!(
            bad_space_res.error.as_ref().map(|e| e.code.as_str()),
            Some(afd::error_codes::COMMAND_NOT_EXPOSED),
            "non-operator caller with undeclared space must get COMMAND_NOT_EXPOSED: {bad_space_res:?}"
        );

        // MCP interface caller -> COMMAND_NOT_EXPOSED.
        let mcp_ctx = host
            .context(agent.clone())
            .with_interface(CommandInterface::Mcp);
        let mcp_res = host
            .registry()
            .execute("store-rekey", input, Some(mcp_ctx))
            .await;
        assert!(!mcp_res.success, "store-rekey must fail over MCP");
        assert_eq!(
            mcp_res.error.as_ref().map(|e| e.code.as_str()),
            Some(afd::error_codes::COMMAND_NOT_EXPOSED),
            "store-rekey MCP caller must get COMMAND_NOT_EXPOSED: {mcp_res:?}"
        );
    });

    // `confirmDestroy=true` without `destroyBefore` is a validation error.
    let bad_confirm = cli_at(
        ws.path(),
        1_765_000_000_000,
        &["call", "store-rekey", "all=true", "confirmDestroy=true"],
    )
    .json();
    assert_eq!(bad_confirm["success"], json!(false));
    assert_eq!(bad_confirm["error"]["code"], json!("VALIDATION_ERROR"));
}

/// Regression test proving:
/// - Running mode-`none` HTTP router reloads `http.token` live without restart when
///   `store-rekey hostKeys=true` publishes a bound generation marker, while uncoordinated
///   in-place overwrites remain rejected,
/// - Symlinked `state/keys/*` files are refused BEFORE touching any live host key,
/// - Advancing command clock stamps `retired_at` at commit rather than command start,
/// - `all=true` reports EVERY space's committed mutations and errors in `error.details.spaces`
///   instead of discarding earlier spaces on `EpochInUse`.
#[test]
fn rekey_http_token_reload_advancing_clock_partial_all_and_host_key_safety() {
    use axum::body::Body;
    use axum::http::{Request, StatusCode, header};
    use tower::ServiceExt as _;

    let content = PgCluster::start().expect("start content cluster");
    let extra_spaces = r#"
[spaces.beta]
title = "Beta"
backend = "pg"
"#;
    let toml = render_pg_toml(&PgTomlOptions {
        content: &content,
        pg_keyring: None,
        deletion_delay_days: 0,
        rotate_hours: Some(24),
        recovery_days: Some(30),
        deployment_state: None,
        extra_toml: extra_spaces,
    });
    let ws = write_workspace(&toml);
    let (init_out, init_json) = run_umbel_json(ws.path(), &["call", "store-init"]);
    assert!(init_out.status.success() && init_json["success"] == json!(true));

    let pool = runtime_pool(&content);
    let live_kr_dir = ws.path().join("state").join("keys").join("keyring");
    let files_kr = Arc::new(FilesKeyring::open(&live_kr_dir).expect("open files keyring"));
    let naming_key = files_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("naming key");
    let attest_key = files_kr
        .get_or_create_long_lived(ATTEST_KEY)
        .expect("attest key");
    let t0_ms = 1_765_000_000_000i64;
    seed_certification(&pool, &attest_key, CertificationScope::Space, t0_ms);

    // 1. Live HTTP router reloads rotated `http.token` immediately without restart.
    let host_http = HostBuilder::open(ws.path())
        .expect("open http host")
        .seal()
        .expect("seal http host");
    let router = host_http.http_router().expect("build http router");
    let token_path = ws.path().join("state").join("keys").join("http.token");
    let old_token = fs::read_to_string(&token_path)
        .expect("read old http.token")
        .trim()
        .to_owned();

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio rt");
    let status_before = rt.block_on(async {
        let req = Request::builder()
            .uri("/health")
            .header(header::AUTHORIZATION, format!("Bearer {old_token}"))
            .body(Body::empty())
            .expect("req");
        router.clone().oneshot(req).await.expect("resp").status()
    });
    assert_eq!(status_before, StatusCode::OK);

    // Rotate host keys via CLI while `router` is ALREADY constructed and running!
    let (hk_out, hk_json) = run_umbel_json(ws.path(), &["call", "store-rekey", "hostKeys=true"]);
    assert!(hk_out.status.success() && hk_json["success"] == json!(true));
    let new_token = fs::read_to_string(&token_path)
        .expect("read new http.token")
        .trim()
        .to_owned();
    assert!(old_token != new_token, "http.token must rotate");

    let (old_status, new_status) = rt.block_on(async {
        let old_req = Request::builder()
            .uri("/health")
            .header(header::AUTHORIZATION, format!("Bearer {old_token}"))
            .body(Body::empty())
            .expect("old req");
        let new_req = Request::builder()
            .uri("/health")
            .header(header::AUTHORIZATION, format!("Bearer {new_token}"))
            .body(Body::empty())
            .expect("new req");
        let s_old = router
            .clone()
            .oneshot(old_req)
            .await
            .expect("old resp")
            .status();
        let s_new = router
            .clone()
            .oneshot(new_req)
            .await
            .expect("new resp")
            .status();
        (s_old, s_new)
    });
    assert_eq!(
        old_status,
        StatusCode::UNAUTHORIZED,
        "running HTTP server must immediately reject rotated-out http.token"
    );
    assert_eq!(
        new_status,
        StatusCode::OK,
        "running HTTP server must immediately accept newly rotated http.token"
    );
    // Uncoordinated in-place overwrite of `http.token` (without advancing `http.token.generation`)
    // must NOT be adopted by the running server (preserves loam-os's token-refusal contract).
    let bogus_token = "0".repeat(64);
    fs::write(&token_path, &bogus_token).expect("overwrite http.token in place");
    let bogus_status = rt.block_on(async {
        let req = Request::builder()
            .uri("/health")
            .header(header::AUTHORIZATION, format!("Bearer {bogus_token}"))
            .body(Body::empty())
            .expect("bogus req");
        router
            .clone()
            .oneshot(req)
            .await
            .expect("bogus resp")
            .status()
    });
    assert_eq!(
        bogus_status,
        StatusCode::UNAUTHORIZED,
        "unrotated in-place overwrite of http.token must still be refused"
    );
    fs::write(&token_path, &new_token).expect("restore rotated http.token");

    // 2. Advancing command clock stamps `retired_at` later than command start.
    let adv = Arc::new(AdvancingClock {
        current: AtomicI64::new(t0_ms),
        step_ms: 60_000, // +1 min per clock read
    });
    let adv_run = rt.block_on(support::cli_with(
        ws.path(),
        &["call", "store-rekey", "space=main", "now=true"],
        Scripted::no_terminal(),
        |b| b.with_clock(Arc::clone(&adv) as Arc<dyn Clock>),
    ));
    let adv_json = adv_run.json();
    assert_eq!(
        adv_json["success"],
        json!(true),
        "advancing clock rekey failed: code={} message={}",
        adv_json["error"]["code"],
        adv_json["error"]["message"]
    );
    let main_schema = SchemaName::for_space(&naming_key, "main");
    let retired_meta = files_kr
        .list_epochs("pg", main_schema.as_str())
        .expect("list main epochs")
        .into_iter()
        .find(|e| e.epoch == 1)
        .expect("epoch 1 retired");
    assert!(
        retired_meta.retired_at.expect("retired_at") > t0_ms,
        "retired_at must advance with live clock rather than pinning command start"
    );

    // 3. `all=true` with `EpochInUse` on `beta` must STILL report `main`'s committed destruction
    //    in `error.details.spaces`.
    let b_rekey = cli_at(
        ws.path(),
        t0_ms + 5 * 60_000,
        &["call", "store-rekey", "space=beta", "now=true"],
    )
    .json();
    assert_eq!(b_rekey["success"], json!(true));
    let beta_schema = SchemaName::for_space(&naming_key, "beta");
    content
        .run_sql_socket(
            content.superuser(),
            content.database(),
            &format!(
                "INSERT INTO {}.documents \
                 (id_lookup, rev, epoch, collection, doc_type, status, sensitivity, flags, padded_size, updated_at, access, wrapped_key, sealed_id, sealed_body, sealed_meta, sealed_mirror) \
                 VALUES (E'\\\\x01', 1, 1, 'notes', 'doc', 'active', 'standard', 0, 64, {t0_ms}, ARRAY[E'\\\\x01'::bytea], E'\\\\x01', E'\\\\x01', E'\\\\x01', E'\\\\x01', E'\\\\x01')",
                beta_schema.as_str()
            ),
        )
        .expect("seed beta epoch 1 row");

    let future_ms = adv.now() + 10 * MS_PER_HOUR;
    let cutoff = umbel_store::memory::format_instant(future_ms);
    let partial_run = cli_at(
        ws.path(),
        future_ms,
        &[
            "call",
            "store-rekey",
            "all=true",
            &format!("destroyBefore={cutoff}"),
            "confirmDestroy=true",
        ],
    );
    let partial_json = partial_run.json();
    assert_eq!(partial_json["success"], json!(false));
    assert_eq!(partial_json["error"]["code"], json!("KEYRING_EPOCH_IN_USE"));
    assert_eq!(
        partial_json["error"]["details"]["epoch"],
        json!(1),
        "KEYRING_EPOCH_IN_USE must preserve top-level details.epoch alongside details.spaces: code={}",
        partial_json["error"]["code"]
    );
    assert!(
        partial_json["error"]["details"]["rows"]
            .as_u64()
            .is_some_and(|r| r >= 1),
        "KEYRING_EPOCH_IN_USE must preserve top-level details.rows alongside details.spaces: code={}",
        partial_json["error"]["code"]
    );
    let spaces_detail = partial_json["error"]["details"]["spaces"]
        .as_array()
        .expect("partial failure must carry details.spaces");
    assert_eq!(
        spaces_detail.len(),
        2,
        "must report both spaces: code={}",
        partial_json["error"]["code"]
    );
    let main_entry = spaces_detail
        .iter()
        .find(|s| s["space"] == "main")
        .expect("main entry");
    assert_eq!(
        main_entry["destroyedEpochs"],
        json!([1]),
        "main's committed epoch 1 destruction must be reported even when beta hit EpochInUse"
    );
    let beta_entry = spaces_detail
        .iter()
        .find(|s| s["space"] == "beta")
        .expect("beta entry");
    assert_eq!(beta_entry["error"]["code"], json!("KEYRING_EPOCH_IN_USE"));

    // 4. Symlinked key file is refused without modifying any other local host key.
    #[cfg(unix)]
    {
        let keys_dir = ws.path().join("state").join("keys");
        let decoy = ws.path().join("decoy-outside.key");
        fs::write(&decoy, b"decoy-bytes").expect("write decoy");
        let sym_target = keys_dir.join("limits.key");
        std::os::unix::fs::symlink(&decoy, &sym_target).expect("symlink limits.key");
        let token_before = fs::read(&token_path).expect("read token before symlink refusal");
        let (sym_out, sym_json) =
            run_umbel_json(ws.path(), &["call", "store-rekey", "hostKeys=true"]);
        assert!(
            !sym_out.status.success() && sym_json["success"] == json!(false),
            "symlinked host key must be refused: code={}",
            sym_json["error"]["code"]
        );
        let token_after = fs::read(&token_path).expect("read token after symlink refusal");
        assert!(
            token_before == token_after,
            "failed staging on symlinked key must leave http.token untouched"
        );
        assert_eq!(
            fs::read(&decoy).expect("decoy untouched"),
            b"decoy-bytes",
            "symlink target must never be overwritten"
        );
        let _ = fs::remove_file(&sym_target);
    }
}

/// Shared-deployment (`instances = "shared"`) proof with PostgreSQL + SoftHSM:
/// - `store-rekey state=true now=true` rotates `@state` epoch 1 -> 2 and rewraps seeded rows,
/// - `store-rekey all=true now=true` covers both spaces AND `@state` (epoch 2 -> 3),
/// - `store-rekey state=true destroyBefore=<t>` refuses without `confirmDestroy=true` and lists
///   `@state` candidates without mutating, then destroys on `confirmDestroy=true`,
/// - `store-rekey hostKeys=true` rotates keyring `host:*` entries WITHOUT creating `state/keys/`
///   (preserving `deployment.local_state`), reports `restartRequired: true` with restart guidance,
///   and leaks zero secrets.
#[test]
fn store_rekey_state_and_shared_host_keys_with_postgres_softhsm() {
    run_with_isolated_softhsm(
        "keyring_ops::store_rekey_state_and_shared_host_keys_with_postgres_softhsm",
        |hsm| {
            let content = PgCluster::start().expect("start content cluster");
            let kr_cluster = PgCluster::start().expect("start keyring cluster");
            const SHARED_AUTH_TOML: &str = r#"
[principal]
local_id = "corp/ops"

[http]
bind = "127.0.0.1:0"
public_url = "https://umbel.example.com/mcp"
allowed_hosts = ["umbel.example.com"]

[auth]
mode = "oauth"

[auth.namespaces.corp]

[auth.issuers.corp-idp]
issuer = "https://idp.example.com"
access_tokens = true
namespace = "corp"
"#;
            let toml = render_pg_toml(&PgTomlOptions {
                content: &content,
                pg_keyring: Some((&kr_cluster, &hsm)),
                deletion_delay_days: 0,
                rotate_hours: Some(24),
                recovery_days: Some(30),
                deployment_state: Some("pg"),
                extra_toml: SHARED_AUTH_TOML,
            })
            .replace("[deployment]\n", "[deployment]\ninstances = \"shared\"\n")
            .replace(
                "[spaces.local]\ntitle = \"Local embedded space\"\n",
                "[spaces.local]\nbackend = \"pg\"\ntitle = \"Local shared space\"\n",
            );
            let ws = write_workspace(&toml);
            let secret_refs = collect_secrets(&content, Some(&kr_cluster), Some(&hsm));

            let (init_out, init_json) = run_umbel_json(ws.path(), &["call", "store-init"]);
            assert!(
                init_out.status.success() && init_json["success"] == json!(true),
                "store-init failed: code={} message={}",
                init_json["error"]["code"],
                init_json["error"]["message"]
            );

            let content_pool = runtime_pool(&content);
            let kr_pool = runtime_pool(&kr_cluster);
            let ks = Arc::new(
                Pkcs11KeyService::open(Pkcs11Config {
                    module_path: hsm.module_path.clone(),
                    token_label: hsm.token_label.clone(),
                    pin: Zeroizing::new(hsm.pin.clone()),
                    deletion_delay_days: 0,
                })
                .expect("open pkcs11"),
            );
            let pg_kr = Arc::new(PostgresKeyring::new(kr_pool, ks));
            let kr = Arc::new(Keyring::new(Arc::clone(&pg_kr) as Arc<dyn KeyringBackend>));
            let naming_key = kr.load_long_lived_key(NAMING_KEY).expect("naming key");
            let attest_key = kr.load_long_lived_key(ATTEST_KEY).expect("attest key");

            let t0_ms = 1_766_000_000_000i64;
            seed_certification(&content_pool, &attest_key, CertificationScope::Full, t0_ms);

            // Seal host once in shared mode so keyring `host:*` entries are provisioned (and verify
            // no local `state/keys/` directory exists).
            let host = HostBuilder::open(ws.path())
                .expect("open shared host")
                .seal()
                .expect("seal shared host");
            drop(host);
            assert!(
                !ws.path().join("state").join("keys").exists(),
                "shared deployment must not create local state/keys/"
            );

            // Seed a `@state` cursor row on epoch 1.
            let state_schema = SchemaName::for_space(&naming_key, STATE_SPACE_NAME);
            let state_ctx = PgStateContext::new(
                content_pool.clone(),
                Arc::clone(&kr),
                "pg".to_owned(),
                state_schema.clone(),
                24,
            );
            let cursor_store = PgCursorStore::new(state_ctx);
            let cursor_key = "a".repeat(64);
            let cursor_rec = CursorRecord {
                version: umbel::CURSOR_FILE_VERSION,
                actor: CursorActor {
                    kind: "service".to_owned(),
                    id: "rekey-test".to_owned(),
                },
                consumer: "rekey-consumer".to_owned(),
                cursor: "v2:main:1".to_owned(),
                updated_at: "2026-12-03T00:00:00Z".to_owned(),
            };
            cursor_store
                .write("main", &cursor_key, &cursor_rec)
                .expect("seed @state cursor row on epoch 1");

            // 1. `store-rekey state=true now=true` rotates `@state` epoch 1 -> 2 and rewraps row.
            let state_run = cli_at(
                ws.path(),
                t0_ms + MS_PER_HOUR,
                &["call", "store-rekey", "state=true", "now=true"],
            );
            assert_run_no_secrets(&state_run, &secret_refs);
            let state_json = state_run.json();
            assert_eq!(
                state_json["success"],
                json!(true),
                "state rekey failed: code={} message={}",
                state_json["error"]["code"],
                state_json["error"]["message"]
            );
            let state_entries = state_json["data"]["spaces"]
                .as_array()
                .expect("spaces array");
            assert_eq!(state_entries.len(), 1);
            assert_eq!(state_entries[0]["space"], json!(STATE_SPACE_NAME));
            assert_eq!(state_entries[0]["startedEpoch"], json!(2));
            assert_eq!(state_entries[0]["currentEpoch"], json!(2));
            assert_eq!(state_entries[0]["completed"], json!(true));
            assert!(
                state_entries[0]["rowsRotated"].as_u64().unwrap_or(0) >= 1,
                "@state cursor row must be rewrapped (rowsRotated={})",
                state_entries[0]["rowsRotated"]
            );

            // 2. `store-rekey all=true now=true` covers spaces AND `@state` (epoch 2 -> 3).
            let all_run = cli_at(
                ws.path(),
                t0_ms + 2 * MS_PER_HOUR,
                &["call", "store-rekey", "all=true", "now=true"],
            );
            assert_run_no_secrets(&all_run, &secret_refs);
            let all_json = all_run.json();
            assert_eq!(
                all_json["success"],
                json!(true),
                "all rekey failed: code={} message={}",
                all_json["error"]["code"],
                all_json["error"]["message"]
            );
            let all_spaces = all_json["data"]["spaces"].as_array().expect("all spaces");
            let state_all = all_spaces
                .iter()
                .find(|s| s["space"] == STATE_SPACE_NAME)
                .expect("all=true must include @state");
            assert_eq!(state_all["startedEpoch"], json!(3));
            assert_eq!(state_all["currentEpoch"], json!(3));
            assert!(
                all_spaces.iter().any(|s| s["space"] == "main"),
                "all=true must also include PG spaces (count={})",
                all_spaces.len()
            );

            // 3. `destroyBefore` without `confirmDestroy=true` refuses without mutating and lists
            //    `@state` epoch 1.
            let cutoff_ms = t0_ms + 90 * 60_000;
            let cutoff = umbel_store::memory::format_instant(cutoff_ms);
            let unconf = cli_at(
                ws.path(),
                t0_ms + 3 * MS_PER_HOUR,
                &[
                    "call",
                    "store-rekey",
                    "state=true",
                    &format!("destroyBefore={cutoff}"),
                ],
            );
            assert_run_no_secrets(&unconf, &secret_refs);
            let unconf_json = unconf.json();
            assert_eq!(unconf_json["success"], json!(false));
            assert_eq!(unconf_json["error"]["code"], json!("CONFIRMATION_REQUIRED"));
            let cands = unconf_json["error"]["details"]["candidateEpochs"]
                .as_array()
                .expect("candidateEpochs");
            assert!(
                cands
                    .iter()
                    .any(|c| c["space"] == STATE_SPACE_NAME && c["epoch"] == json!(1)),
                "unconfirmed destroyBefore must list @state epoch 1: code={}",
                unconf_json["error"]["code"]
            );

            // 4. Confirming destroys `@state` epoch 1 (leaving epoch 2 retired and epoch 3 current).
            let conf = cli_at(
                ws.path(),
                t0_ms + 3 * MS_PER_HOUR,
                &[
                    "call",
                    "store-rekey",
                    "state=true",
                    &format!("destroyBefore={cutoff}"),
                    "confirmDestroy=true",
                ],
            );
            assert_run_no_secrets(&conf, &secret_refs);
            let conf_json = conf.json();
            assert_eq!(
                conf_json["success"],
                json!(true),
                "confirmed destroy failed: code={} message={}",
                conf_json["error"]["code"],
                conf_json["error"]["message"]
            );
            assert_eq!(
                conf_json["data"]["spaces"][0]["destroyedEpochs"],
                json!([1]),
                "@state epoch 1 must be destroyed"
            );

            // 4b. Simulated crash between PG `@state` marking epoch 2 `destroyed` and keyring
            //     deletion must recover cleanly on the next `store-rekey state=true` instead of
            //     failing closed with `Corrupt` (Blocker 3 regression). The replay waits out the
            //     recovery window from the keyring's own `retired_at` (#3939), so the key is kept
            //     until that timestamp is past the window.
            content
                .run_sql_socket(
                    content.superuser(),
                    content.database(),
                    &format!(
                        "UPDATE umbel_meta.epochs SET state = 'destroyed', destroyed_at = {} \
                         WHERE schema_name = '{}' AND epoch = 2",
                        t0_ms + 3 * MS_PER_HOUR + 1000,
                        state_schema.as_str(),
                    ),
                )
                .expect("simulate crash after @state PG epoch 2 destroyed");
            let recover_run = cli_at(
                ws.path(),
                t0_ms + 3 * MS_PER_HOUR + 2000,
                &["call", "store-rekey", "state=true", "now=true"],
            );
            assert_run_no_secrets(&recover_run, &secret_refs);
            let recover_json = recover_run.json();
            assert_eq!(
                recover_json["success"],
                json!(true),
                "@state crash-interrupted epoch destruction must recover cleanly: code={} message={}",
                recover_json["error"]["code"],
                recover_json["error"]["message"]
            );
            let ep2_state = || {
                pg_kr
                    .list_epochs("pg", state_schema.as_str())
                    .expect("list @state epochs after recovery")
                    .into_iter()
                    .find(|e| e.epoch == 2)
                    .map(|e| e.state)
            };
            assert_eq!(
                ep2_state(),
                Some(umbel_store_postgres::EpochState::Retired),
                "epoch 2 must be kept inside the recovery window"
            );
            kr_cluster
                .run_sql_socket(
                    kr_cluster.superuser(),
                    kr_cluster.database(),
                    &format!(
                        "UPDATE umbel_keyring.epoch_keys SET retired_at = {} \
                         WHERE schema_name = '{}' AND epoch = 2",
                        t0_ms - 31 * 24 * MS_PER_HOUR,
                        state_schema.as_str(),
                    ),
                )
                .expect("age @state epoch 2's keyring retirement past the window");
            let replay_run = cli_at(
                ws.path(),
                t0_ms + 3 * MS_PER_HOUR + 3000,
                &["call", "store-rekey", "state=true"],
            );
            assert_run_no_secrets(&replay_run, &secret_refs);
            let replay_json = replay_run.json();
            assert_eq!(
                replay_json["success"],
                json!(true),
                "the replay past the window must succeed: code={} message={}",
                replay_json["error"]["code"],
                replay_json["error"]["message"]
            );
            assert!(
                ep2_state().is_none(),
                "epoch 2 must be destroyed (deleted) in keyring once past the window, got: {:?}",
                ep2_state()
            );

            // Cursor row remains readable after rotations + epoch 1 & 2 destruction.
            let read_back = cursor_store
                .read("main", &cursor_key, &[])
                .expect("read cursor after @state rekey")
                .expect("cursor row still present");
            assert_eq!(read_back.record.cursor, "v2:main:1");
            assert_eq!(read_back.record.consumer, "rekey-consumer");

            // 5. `store-rekey hostKeys=true` in `instances = "shared"` rotates BOTH 32-byte AND
            //    extended (>32B) keyring `host:*` entries WITHOUT creating local `state/keys/`,
            //    updates the `@state` sealed anchor so restarted shared hosts seal cleanly, and
            //    recovers from a crash between keyring commit and anchor finalization.
            let ext_original = vec![0x42u8; 70];
            pg_kr
                .import_extended_long_lived("host:extended", &ext_original, None)
                .expect("seed 70-byte extended host key");
            let approval_before = pg_kr
                .load_long_lived("host:approval")
                .expect("load host:approval before")
                .expect("host:approval present");
            let hk_run = cli_at(
                ws.path(),
                t0_ms + 4 * MS_PER_HOUR,
                &["call", "store-rekey", "hostKeys=true"],
            );
            assert_run_no_secrets(&hk_run, &secret_refs);
            let hk_json = hk_run.json();
            assert_eq!(
                hk_json["success"],
                json!(true),
                "shared hostKeys failed: code={} message={}",
                hk_json["error"]["code"],
                hk_json["error"]["message"]
            );
            assert!(
                !ws.path().join("state").join("keys").exists(),
                "store-rekey hostKeys=true in shared mode must NOT create local state/keys/"
            );
            assert_eq!(hk_json["data"]["hostKeys"]["localRotated"], json!([]));
            let kr_rotated = hk_json["data"]["hostKeys"]["keyringRotated"]
                .as_array()
                .expect("keyringRotated");
            assert!(
                kr_rotated.iter().any(|k| k == "host:approval"),
                "host:approval must be rotated in keyring (rotated count={})",
                kr_rotated.len()
            );
            assert!(
                kr_rotated.iter().any(|k| k == "host:extended"),
                "extended >32B host:* key must rotate as a single logical unit (rotated count={})",
                kr_rotated.len()
            );
            assert_eq!(
                hk_json["data"]["hostKeys"]["restartRequired"],
                json!(true),
                "rotating keyring host:* keys in shared mode must set restartRequired=true"
            );
            assert!(
                hk_json["data"]["hostKeys"]["note"]
                    .as_str()
                    .is_some_and(|n| n.contains("restart")),
                "shared hostKeys rotation must include restart guidance note"
            );
            let approval_after = pg_kr
                .load_long_lived("host:approval")
                .expect("load host:approval after")
                .expect("host:approval still present");
            assert_ne!(
                &*approval_before, &*approval_after,
                "host:approval key bytes must change after rotation"
            );
            let ext_after = pg_kr
                .load_extended_long_lived("host:extended")
                .expect("load rotated extended host key")
                .expect("extended host key must remain readable");
            assert_eq!(ext_after.len(), 70);
            assert_ne!(&*ext_after, ext_original.as_slice());

            // 5a. Restarted shared host MUST seal cleanly after `hostKeys=true` (Blocker 1).
            let restarted = HostBuilder::open(ws.path())
                .expect("open restarted shared host")
                .seal()
                .expect("restarted shared host must seal with rotated host:* keys");
            drop(restarted);

            // 5b. Simulated crash AFTER keyring commit and BEFORE anchor finalization must
            //     recover cleanly when a restarted shared host seals.
            let kr_admin_cfg = PgConnectConfig::admin(
                PgEndpoint::Tcp {
                    host: kr_cluster.host().to_owned(),
                    port: kr_cluster.port(),
                },
                kr_cluster.database(),
                PgRoleCredentials::with_password(
                    kr_cluster.admin().user(),
                    kr_cluster.admin().password(),
                ),
            )
            .with_ca_file(kr_cluster.tls().ca_file());
            let kr_admin = PgAdminConnection::connect(kr_admin_cfg).expect("connect kr admin");
            let state_ctx_anchor = PgStateContext::new(
                content_pool.clone(),
                Arc::clone(&kr),
                "pg".to_owned(),
                state_schema.clone(),
                24,
            );
            let cur_logical = pg_kr
                .inspect_logical_host_keys()
                .expect("inspect logical host keys");
            let mut cur_digests = BTreeMap::new();
            let mut next_digests = BTreeMap::new();
            let mut crash_replacements = BTreeMap::new();
            for (i, (logical_name, (byte_len, cur_sha))) in cur_logical.into_iter().enumerate() {
                let fresh = Zeroizing::new(vec![0x90u8.wrapping_add(i as u8); byte_len]);
                let next_sha = format!("sha256:{}", encode_hex(&Sha256::digest(&*fresh)));
                let short = logical_name
                    .strip_prefix("host:")
                    .unwrap_or(&logical_name)
                    .to_owned();
                cur_digests.insert(short.clone(), cur_sha);
                next_digests.insert(short, next_sha);
                crash_replacements.insert(logical_name, fresh);
            }
            let lock = state_ctx_anchor
                .deployment_registry()
                .acquire_host_key_bootstrap_lock()
                .expect("acquire host key bootstrap lock");
            lock.stage_host_key_rotation(&state_ctx_anchor, &cur_digests, &next_digests)
                .expect("stage pending_rotated_keys");
            pg_kr
                .rotate_host_keys_with_replacements_partial(&kr_admin, Some(&crash_replacements))
                .expect("commit keyring rotation before simulated crash");
            // Simulate crash before `finalize_host_key_rotation_and_release`.
            lock.release();

            let recovered_host = HostBuilder::open(ws.path())
                .expect("open shared host after simulated mid-rotation crash")
                .seal()
                .expect("shared host must reconcile staged pending_rotated_keys on startup");
            drop(recovered_host);

            // 5c. Unauthenticated rollback of `host:approval` back to pre-rotation bytes MUST
            //     fail closed on startup (anchor mismatch).
            let mut rollback_replacements = crash_replacements;
            rollback_replacements.insert(
                "host:approval".to_owned(),
                Zeroizing::new(approval_before.to_vec()),
            );
            pg_kr
                .rotate_host_keys_with_replacements_partial(&kr_admin, Some(&rollback_replacements))
                .expect("force unauthenticated host:approval rollback in keyring");
            let rollback_err = HostBuilder::open(ws.path())
                .expect("open workspace for rollback check")
                .seal()
                .err()
                .expect("restarted shared host must refuse unauthenticated host:approval rollback");
            assert!(
                rollback_err.to_string().contains("host-keys")
                    || rollback_err.to_string().contains("corrupt")
                    || rollback_err.to_string().contains("fingerprint"),
                "unexpected rollback seal error: {rollback_err}"
            );
        },
    );
}
