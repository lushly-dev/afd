//! Integration tests for `store-root-rotate` and `store-keyring-verify` (phase 6 specification,
//! sections 4.7, 5.3, 7.1 and 7.2; lushly-dev/afd#3316 & #3756):
//! - CLI-only, operator-only exposure enforcement across `store-root-rotate` and
//!   `store-keyring-verify`,
//! - `store-keyring-verify` with `files` keyring (live-dir refusal, corrupt copy refusal, valid
//!   copy flipping `keyring.backup` from `warn` to `pass`, `store-root-rotate` refusing `files`),
//! - `store-root-rotate` + `store-keyring-verify` with PostgreSQL + SoftHSM (`keyring.root_age`
//!   reset, `keyring.backup` invalidation, pre-rotation dump refusal, fresh dump verification,
//!   malformed TOML credential redaction, zero secret leakage),
//! - `#3756` cross-step proof: `store-root-rotate` leaves ZERO `@state` lookup keys wrapped under
//!   the old root, rotates `state_lookup` -> `state_lookup_prev` under the new root, keeps
//!   pre-rotation `@state` rows readable via `state_lookup_prev`, handles a second root rotation
//!   within the 31-day retention window without resetting `state_lookup_prev.updated_at`, and
//!   reindexes + retires `state_lookup_prev` once retention has elapsed.

use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;

use afd::{Actor, ActorKind, CommandInterface};
use serde_json::{Value, json};
use umbel::HostBuilder;
use umbel_store::conformance::CertificationScope;
use umbel_store::state::{Admission, LimitStore, UsageStore};
use umbel_store_postgres::{
    ATTEST_KEY, Keyring, KeyringBackend, MS_PER_DAY, NAMING_KEY, PgLimitStore, PgStateContext,
    PgStateKeyAdmin, PgUsageStore, Pkcs11Config, Pkcs11KeyService, PostgresKeyring,
    STATE_LOOKUP_KEY, STATE_LOOKUP_PREV_KEY, STATE_SPACE_NAME, SchemaName,
};
use umbel_testkit_pg::PgCluster;
use zeroize::Zeroizing;

use crate::backends_pg::{
    PgTomlOptions, assert_no_secrets_leaked, collect_secrets, find_check, render_pg_toml,
    run_umbel_json, run_with_isolated_softhsm, runtime_pool, write_workspace,
};
use crate::keyring_ops::{cli_at, seed_certification};

fn assert_run_no_secrets(run: &crate::support::Run, secrets: &[&str]) {
    for secret in secrets {
        assert!(!secret.is_empty(), "test secret must be non-empty");
        assert!(
            !run.stdout.contains(secret),
            "secret leaked into CLI stdout (output redacted)"
        );
    }
}

fn run_pg_dump(cluster: &PgCluster) -> Vec<u8> {
    let pg_dump_bin = cluster
        .binaries()
        .pg_dump()
        .expect("pg_dump binary must be installed alongside postgres");
    let su = cluster.superuser();
    let out = Command::new(pg_dump_bin)
        .args([
            "--format=plain",
            "--no-owner",
            "--no-privileges",
            "-n",
            "umbel_keyring",
            "-h",
        ])
        .arg(cluster.socket_dir())
        .args([
            "-p",
            &cluster.port().to_string(),
            "-U",
            su.user(),
            "-d",
            cluster.database(),
        ])
        .env("PGPASSWORD", su.password())
        .env("PGSSLMODE", "disable")
        .env("PGCONNECT_TIMEOUT", "10")
        .output()
        .expect("spawn pg_dump");
    assert!(
        out.status.success(),
        "pg_dump failed ({}): {}",
        out.status,
        String::from_utf8_lossy(&out.stderr)
    );
    out.stdout
}

#[cfg(unix)]
fn copy_dir_0700(src: &Path, dst: &Path) {
    use std::os::unix::fs::PermissionsExt;
    fs::create_dir_all(dst).expect("create copy dir");
    fs::set_permissions(dst, fs::Permissions::from_mode(0o700)).expect("chmod 0700");
    for entry in fs::read_dir(src).expect("read src dir") {
        let entry = entry.expect("dir entry");
        let name = entry.file_name();
        if name.to_string_lossy().starts_with('.') {
            continue;
        }
        let src_path = entry.path();
        let dst_path = dst.join(&name);
        if src_path.is_dir() {
            copy_dir_0700(&src_path, &dst_path);
        } else {
            fs::copy(&src_path, &dst_path).expect("copy file");
            fs::set_permissions(&dst_path, fs::Permissions::from_mode(0o600)).expect("chmod 0600");
        }
    }
}

#[cfg(not(unix))]
fn copy_dir_0700(src: &Path, dst: &Path) {
    fs::create_dir_all(dst).expect("create copy dir");
    for entry in fs::read_dir(src).expect("read src dir") {
        let entry = entry.expect("dir entry");
        let name = entry.file_name();
        if name.to_string_lossy().starts_with('.') {
            continue;
        }
        let src_path = entry.path();
        let dst_path = dst.join(&name);
        if src_path.is_dir() {
            copy_dir_0700(&src_path, &dst_path);
        } else {
            fs::copy(&src_path, &dst_path).expect("copy file");
        }
    }
}

/// `store-root-rotate` and `store-keyring-verify` are CLI-only and operator-only: absent from MCP,
/// agent, and palette surfaces and refused with `COMMAND_NOT_EXPOSED` to MCP and non-operator
/// library callers.
#[test]
fn root_rotate_and_keyring_verify_are_cli_and_operator_only() {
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

    for cmd in ["store-root-rotate", "store-keyring-verify"] {
        let def = host
            .registry()
            .get(cmd)
            .unwrap_or_else(|| panic!("{cmd} must be registered"));
        assert!(def.expose.cli, "{cmd} must be exposed on CLI");
        assert!(!def.expose.mcp, "{cmd} must NOT be exposed on MCP");
        assert!(!def.expose.agent, "{cmd} must NOT be exposed to agents");
        assert!(!def.expose.palette, "{cmd} must NOT be exposed on palette");
    }

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    rt.block_on(async {
        let agent = Actor::new(ActorKind::Agent).with_id("agent:remote");
        let calls: &[(&str, Value)] = &[
            ("store-root-rotate", json!({})),
            ("store-keyring-verify", json!({ "from": "backup.sql" })),
        ];
        for (cmd, input) in calls {
            let lib_ctx = host.context(agent.clone());
            let lib_res = host
                .registry()
                .execute(cmd, input.clone(), Some(lib_ctx))
                .await;
            assert!(!lib_res.success, "{cmd} must fail for library caller");
            assert_eq!(
                lib_res.error.as_ref().map(|e| e.code.as_str()),
                Some(afd::error_codes::COMMAND_NOT_EXPOSED),
                "{cmd} library caller must get COMMAND_NOT_EXPOSED (code={:?})",
                lib_res.error.as_ref().map(|e| e.code.as_str())
            );

            let mcp_ctx = host
                .context(agent.clone())
                .with_interface(CommandInterface::Mcp);
            let mcp_res = host
                .registry()
                .execute(cmd, input.clone(), Some(mcp_ctx))
                .await;
            assert!(!mcp_res.success, "{cmd} must fail over MCP");
            assert_eq!(
                mcp_res.error.as_ref().map(|e| e.code.as_str()),
                Some(afd::error_codes::COMMAND_NOT_EXPOSED),
                "{cmd} MCP caller must get COMMAND_NOT_EXPOSED (code={:?})",
                mcp_res.error.as_ref().map(|e| e.code.as_str())
            );
        }
    });
}

/// `files` keyring tests: `store-root-rotate` refuses cleanly, `store-keyring-verify` refuses the
/// live `state/keys/keyring/` path and corrupt copies, and accepts a valid copy flipping
/// `keyring.backup` from `warn` to `pass`.
#[test]
fn files_keyring_verify_refuses_live_dir_and_root_rotate_refuses_files() {
    let content = PgCluster::start().expect("start content cluster");
    let secrets = collect_secrets(&content, None, None);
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

    let (init_out, init_json) = run_umbel_json(ws.path(), &["call", "store-init"]);
    assert_no_secrets_leaked(&init_out, &secrets);
    assert!(init_out.status.success() && init_json["success"] == json!(true));

    // `store-root-rotate` cleanly refuses a `files` keyring.
    let (rot_out, rot_json) = run_umbel_json(ws.path(), &["call", "store-root-rotate"]);
    assert_no_secrets_leaked(&rot_out, &secrets);
    assert!(!rot_out.status.success() && rot_json["success"] == json!(false));

    // `store-keyring-verify` refuses pointing at the live keyring directory.
    let live_dir = ws.path().join("state").join("keys").join("keyring");
    let (live_out, live_json) = run_umbel_json(
        ws.path(),
        &[
            "call",
            "store-keyring-verify",
            &format!("from={}", live_dir.display()),
        ],
    );
    assert_no_secrets_leaked(&live_out, &secrets);
    assert!(
        !live_out.status.success() && live_json["success"] == json!(false),
        "verifying live keyring dir must be refused: code={}",
        live_json["error"]["code"]
    );
    let (_, doc_before) = run_umbel_json(ws.path(), &["call", "workspace-doctor"]);
    assert_eq!(
        find_check(&doc_before, "keyring.backup")["status"],
        json!("warn")
    );

    // Copy to a separate backup directory -> verification succeeds and flips `keyring.backup`.
    let copy_dir = ws.path().join("keyring-copy-backup");
    copy_dir_0700(&live_dir, &copy_dir);
    let (ok_out, ok_json) = run_umbel_json(
        ws.path(),
        &[
            "call",
            "store-keyring-verify",
            &format!("from={}", copy_dir.display()),
        ],
    );
    assert_no_secrets_leaked(&ok_out, &secrets);
    assert!(
        ok_out.status.success() && ok_json["success"] == json!(true),
        "files keyring copy verify failed: code={} message={}",
        ok_json["error"]["code"],
        ok_json["error"]["message"]
    );
    assert_eq!(ok_json["data"]["kind"], json!("files"));
    assert_eq!(ok_json["data"]["verified"], json!(true));
    assert_eq!(ok_json["data"]["namingMatchesLive"], json!(true));

    let (_, doc_after) = run_umbel_json(ws.path(), &["call", "workspace-doctor"]);
    assert_eq!(
        find_check(&doc_after, "keyring.backup")["status"],
        json!("pass")
    );

    // Corrupting state.json in the backup copy causes verification to fail cleanly.
    let state_json = copy_dir.join("state.json");
    fs::write(&state_json, b"{not json").expect("corrupt state.json");
    let (bad_out, bad_json) = run_umbel_json(
        ws.path(),
        &[
            "call",
            "store-keyring-verify",
            &format!("from={}", copy_dir.display()),
        ],
    );
    assert_no_secrets_leaked(&bad_out, &secrets);
    assert!(!bad_out.status.success() && bad_json["success"] == json!(false));
}

/// End-to-end PostgreSQL + SoftHSM proof for `store-root-rotate` and `store-keyring-verify`:
/// - Tampered `pg_dump` fails without flipping `keyring.backup`; valid `pg_dump` flips
///   `keyring.backup` to `pass`,
/// - `store-root-rotate` resets aged `keyring.root_age` to `pass`, invalidates `keyring.backup`,
///   destroys the old root so pre-rotation dumps fail, and a fresh post-rotation dump verifies
///   cleanly under the new root handle,
/// - Malformed backup connection TOML redacts embedded credentials.
#[test]
fn store_root_rotate_and_keyring_verify_with_postgres_softhsm() {
    run_with_isolated_softhsm(
        "keyring_ops_root_verify::store_root_rotate_and_keyring_verify_with_postgres_softhsm",
        |hsm| {
            let [content, keyring] = PgCluster::start_many().expect("start PostgreSQL clusters");
            let base_secrets = collect_secrets(&content, Some(&keyring), Some(&hsm));

            let toml = render_pg_toml(&PgTomlOptions {
                content: &content,
                pg_keyring: Some((&keyring, &hsm)),
                deletion_delay_days: 0,
                rotate_hours: Some(24),
                recovery_days: Some(30),
                deployment_state: None,
                extra_toml: "",
            });
            let ws = write_workspace(&toml);

            let (init_out, init_json) = run_umbel_json(ws.path(), &["call", "store-init"]);
            assert_no_secrets_leaked(&init_out, &base_secrets);
            assert!(
                init_out.status.success() && init_json["success"] == json!(true),
                "store-init failed: code={} message={}",
                init_json["error"]["code"],
                init_json["error"]["message"]
            );

            // 1. Tampered pg_dump fails without flipping `keyring.backup`.
            let dump_bytes = run_pg_dump(&keyring);
            let dump_path = ws.path().join("keyring-backup.sql");
            fs::write(&dump_path, &dump_bytes).expect("write keyring dump");

            let tampered_path = ws.path().join("keyring-tampered.sql");
            let mut tampered_sql = String::from_utf8(dump_bytes).expect("utf8 dump");
            let needle_pos = tampered_sql
                .find(r"\x")
                .expect("expected hex bytea in pg_dump");
            let flip_idx = needle_pos + 2;
            let replacement = if tampered_sql.as_bytes()[flip_idx] == b'0' {
                "1"
            } else {
                "0"
            };
            tampered_sql.replace_range(flip_idx..=flip_idx, replacement);
            fs::write(&tampered_path, &tampered_sql).expect("write tampered dump");

            let (bad_ver_out, bad_ver_json) = run_umbel_json(
                ws.path(),
                &[
                    "call",
                    "store-keyring-verify",
                    &format!("from={}", tampered_path.display()),
                ],
            );
            assert_no_secrets_leaked(&bad_ver_out, &base_secrets);
            assert!(!bad_ver_out.status.success() && bad_ver_json["success"] == json!(false));
            let (_, doc_after_bad) = run_umbel_json(ws.path(), &["call", "workspace-doctor"]);
            assert_eq!(
                find_check(&doc_after_bad, "keyring.backup")["status"],
                json!("warn")
            );

            // 2. Valid dump succeeds and records `last_verified_at`.
            let (ver_out, ver_json) = run_umbel_json(
                ws.path(),
                &[
                    "call",
                    "store-keyring-verify",
                    &format!("from={}", dump_path.display()),
                ],
            );
            assert_no_secrets_leaked(&ver_out, &base_secrets);
            assert!(
                ver_out.status.success() && ver_json["success"] == json!(true),
                "valid dump verify failed: code={} message={}",
                ver_json["error"]["code"],
                ver_json["error"]["message"]
            );
            assert_eq!(ver_json["data"]["verified"], json!(true));
            assert_eq!(ver_json["data"]["namingMatchesLive"], json!(true));
            assert_eq!(ver_json["data"]["epochKeysVerified"], json!(1));
            assert!(ver_json["data"]["longLivedVerified"].as_u64().unwrap_or(0) >= 3);

            let (_, doc_after_ok) = run_umbel_json(ws.path(), &["call", "workspace-doctor"]);
            assert_eq!(
                find_check(&doc_after_ok, "keyring.backup")["status"],
                json!("pass")
            );

            // 3. `store-root-rotate` after 405 days resets `keyring.root_age` to `pass` and
            //    invalidates `keyring.backup`.
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("wall clock")
                .as_millis() as i64;
            let future_405d = now_ms + 405 * MS_PER_DAY;
            let doc_aged = cli_at(ws.path(), future_405d, &["call", "workspace-doctor"]).json();
            assert_eq!(
                find_check(&doc_aged, "keyring.root_age")["status"],
                json!("warn")
            );

            // `deployment.state` named before `store-init` made its schema does not stop it (#6277).
            let config = ws.path().join("umbel.toml");
            fs::write(&config, format!("{toml}\n[deployment]\nstate = \"pg\"\n")).unwrap();
            let rot_run = cli_at(ws.path(), future_405d, &["call", "store-root-rotate"]);
            fs::write(&config, &toml).unwrap();
            assert_run_no_secrets(&rot_run, &base_secrets);
            let rot_json = rot_run.json();
            assert_eq!(
                rot_json["success"],
                json!(true),
                "store-root-rotate failed: code={} message={}",
                rot_json["error"]["code"],
                rot_json["error"]["message"]
            );
            assert_ne!(rot_json["data"]["oldHandle"], rot_json["data"]["newHandle"]);
            assert_eq!(rot_json["data"]["oldKeyState"], json!("destroyed"));
            assert!(rot_json["data"]["rewrappedLongLived"].as_u64().unwrap_or(0) >= 3);

            let doc_fresh = cli_at(ws.path(), future_405d, &["call", "workspace-doctor"]).json();
            assert_eq!(
                find_check(&doc_fresh, "keyring.root_age")["status"],
                json!("pass")
            );
            assert_eq!(
                find_check(&doc_fresh, "keyring.backup")["status"],
                json!("warn")
            );
            assert_eq!(
                find_check(&doc_fresh, "keyring.key_service")["status"],
                json!("pass")
            );

            // Pre-rotation dump fails after old root destruction.
            let (stale_ver_out, stale_ver_json) = run_umbel_json(
                ws.path(),
                &[
                    "call",
                    "store-keyring-verify",
                    &format!("from={}", dump_path.display()),
                ],
            );
            assert_no_secrets_leaked(&stale_ver_out, &base_secrets);
            assert!(!stale_ver_out.status.success() && stale_ver_json["success"] == json!(false));

            // Malformed backup connection TOML never leaks secret lines.
            let bad_toml_secret = "SUPER_SECRET_TOML_CRED_999111";
            let bad_toml_path = ws.path().join("bad-backup-conn.toml");
            fs::write(
                &bad_toml_path,
                format!("host = \"127.0.0.1\"\npassword = \"{bad_toml_secret}\n"),
            )
            .expect("write malformed backup toml");
            let (bad_toml_out, bad_toml_json) = run_umbel_json(
                ws.path(),
                &[
                    "call",
                    "store-keyring-verify",
                    &format!("from={}", bad_toml_path.display()),
                ],
            );
            assert_no_secrets_leaked(&bad_toml_out, &[bad_toml_secret]);
            assert!(!bad_toml_out.status.success() && bad_toml_json["success"] == json!(false));

            // Fresh post-rotation dump verifies cleanly under the new root handle.
            let fresh_dump = run_pg_dump(&keyring);
            let fresh_dump_path = ws.path().join("keyring-after-root-rotate.sql");
            fs::write(&fresh_dump_path, &fresh_dump).expect("write fresh dump");
            let (fresh_ver_out, fresh_ver_json) = run_umbel_json(
                ws.path(),
                &[
                    "call",
                    "store-keyring-verify",
                    &format!("from={}", fresh_dump_path.display()),
                ],
            );
            assert_no_secrets_leaked(&fresh_ver_out, &base_secrets);
            assert!(
                fresh_ver_out.status.success() && fresh_ver_json["success"] == json!(true),
                "fresh dump after root rotate must verify cleanly: code={} message={}",
                fresh_ver_json["error"]["code"],
                fresh_ver_json["error"]["message"]
            );
            assert_eq!(
                fresh_ver_json["data"]["rootHandle"],
                rot_json["data"]["newHandle"]
            );
        },
    );
}

/// Cross-step #3756 proof with PostgreSQL + SoftHSM + `@state`:
/// 1. `store-root-rotate` rewraps every long-lived key AND rotates `state_lookup` ->
///    `state_lookup_prev` under the NEW root key, leaving ZERO `@state` lookup keys under the old
///    root key,
/// 2. Pre-rotation `@state` random-keyed rows (`usage_events`, `limit_hits`) remain readable via
///    `state_lookup_prev` immediately after `store-root-rotate`,
/// 3. A second `store-root-rotate` within the 31-day retention window rotates the root key cleanly
///    (rewrapping BOTH `state_lookup` and `state_lookup_prev` under root #3 without resetting
///    `state_lookup_prev.updated_at`) and reports `stateLookupPrevPendingRetirement: true`,
/// 4. Once `state_lookup_prev` ages past 31 days (`DEFAULT_STATE_LOOKUP_RETENTION_MS`),
///    `store-root-rotate` reindexes surviving `@state` rows onto current `state_lookup`, retires
///    `state_lookup_prev`, rotates the root key, and rotates `state_lookup` -> new
///    `state_lookup_prev` while pre-rotation `@state` rows remain readable,
/// 5. `store-keyring-verify` checks `@state`'s live epochs too (a dump missing `@state`'s epoch
///    fails closed).
#[test]
fn store_root_rotate_rotates_and_retires_state_lookup_key_under_new_root() {
    run_with_isolated_softhsm(
        "keyring_ops_root_verify::store_root_rotate_rotates_and_retires_state_lookup_key_under_new_root",
        |hsm| {
            let [content, kr_cluster] = PgCluster::start_many().expect("start PostgreSQL clusters");
            let secrets = collect_secrets(&content, Some(&kr_cluster), Some(&hsm));

            let toml = render_pg_toml(&PgTomlOptions {
                content: &content,
                pg_keyring: Some((&kr_cluster, &hsm)),
                deletion_delay_days: 0,
                rotate_hours: Some(24),
                recovery_days: Some(30),
                deployment_state: Some("pg"),
                extra_toml: "",
            });
            let ws = write_workspace(&toml);
            let (init_out, init_json) = run_umbel_json(ws.path(), &["call", "store-init"]);
            assert_no_secrets_leaked(&init_out, &secrets);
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
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("wall clock")
                .as_millis() as i64;
            seed_certification(&content_pool, &attest_key, CertificationScope::Full, now_ms);

            let state_schema = SchemaName::for_space(&naming_key, STATE_SPACE_NAME);
            let state_ctx = PgStateContext::new(
                content_pool,
                Arc::clone(&kr),
                "pg".to_owned(),
                state_schema.clone(),
                24,
            );
            // A `store-move --state` that is filling `@state` refuses the rotation (#6277).
            let state_admin = PgStateKeyAdmin::new(state_ctx.clone());
            state_admin
                .reserve_for_state_move("root-rotate-fence")
                .expect("reserve @state for a move");
            let fenced = cli_at(ws.path(), now_ms, &["call", "store-root-rotate"]);
            assert_run_no_secrets(&fenced, &secrets);
            let fenced = fenced.json();
            assert_eq!(fenced["success"], json!(false));
            assert!(
                fenced["error"]["message"]
                    .as_str()
                    .is_some_and(|message| message.contains("store-move --state")),
                "code={} message={}",
                fenced["error"]["code"],
                fenced["error"]["message"]
            );
            state_admin
                .abort_state_move_reservation("root-rotate-fence", None)
                .expect("abort the reservation");

            let usage_store = PgUsageStore::new(state_ctx.clone());
            let limits_store = PgLimitStore::new(state_ctx);

            // Seed pre-rotation `@state` rows indexed under `state_lookup` v1.
            let sample_usage = json!({
                "id": "u-root-rot-1",
                "at": "2026-12-03T12:00:00.000Z",
                "method": "tools/call",
                "command": "sources-sync",
                "actor": "agent:corp/bot",
                "principal": "human:alice",
                "task": "task-root-rot-0000000000001",
                "outcome": "ok",
                "durationMs": 42,
            });
            usage_store
                .append(&[sample_usage], 0, now_ms, 0)
                .expect("seed usage_events row under state_lookup v1");
            assert!(matches!(
                limits_store
                    .hit("root-rot-limit", 1, 60_000, now_ms)
                    .expect("seed limit hit under state_lookup v1"),
                Admission::Allowed
            ));

            let old_root = pg_kr
                .root_key_info()
                .expect("root info before")
                .handle
                .expect("root key handle must be set");
            let state_lookup_v1 = pg_kr
                .load_long_lived(STATE_LOOKUP_KEY)
                .expect("load state_lookup v1")
                .expect("state_lookup v1 must exist");
            assert!(
                pg_kr
                    .load_long_lived(STATE_LOOKUP_PREV_KEY)
                    .expect("load state_lookup_prev")
                    .is_none()
            );

            // 1. First `store-root-rotate`: rotates root key AND rotates `state_lookup` ->
            //    `state_lookup_prev` under the NEW root key.
            let rot1_run = cli_at(ws.path(), now_ms + 1_000, &["call", "store-root-rotate"]);
            assert_run_no_secrets(&rot1_run, &secrets);
            let rot1_json = rot1_run.json();
            assert_eq!(
                rot1_json["success"],
                json!(true),
                "rot1 failed: code={} message={}",
                rot1_json["error"]["code"],
                rot1_json["error"]["message"]
            );
            let root2 = rot1_json["data"]["newHandle"]
                .as_str()
                .expect("newHandle")
                .to_owned();
            assert_ne!(root2, old_root.as_str());
            assert_eq!(rot1_json["data"]["stateLookupRotated"], json!(true));
            assert_eq!(rot1_json["data"]["stateLookupPrevRetired"], json!(false));
            assert_eq!(
                rot1_json["data"]["stateLookupPrevPendingRetirement"],
                json!(false)
            );

            // ZERO rows in `umbel_keyring.long_lived_keys` may remain under `old_root`, and BOTH
            // `state_lookup` and `state_lookup_prev` must be wrapped under `root2`!
            let under_old_root = kr_cluster
                .run_sql_socket(
                    kr_cluster.superuser(),
                    kr_cluster.database(),
                    &format!(
                        "SELECT count(*) FROM umbel_keyring.long_lived_keys \
                         WHERE root_key_handle = '{}'",
                        old_root.as_str().replace('\'', "''")
                    ),
                )
                .expect("count keys under old root");
            assert_eq!(
                under_old_root.trim(),
                "0",
                "zero long_lived_keys (including state_lookup/state_lookup_prev) may remain under old root"
            );
            let lookup_roots = kr_cluster
                .run_sql_socket(
                    kr_cluster.superuser(),
                    kr_cluster.database(),
                    "SELECT name, root_key_handle FROM umbel_keyring.long_lived_keys \
                     WHERE name IN ('state_lookup', 'state_lookup_prev') ORDER BY name",
                )
                .expect("query state lookup roots");
            assert!(
                lookup_roots.contains(&format!("state_lookup|{root2}"))
                    && lookup_roots.contains(&format!("state_lookup_prev|{root2}")),
                "both state_lookup and state_lookup_prev must be wrapped under new root {root2}: {lookup_roots}"
            );

            let state_lookup_v2 = pg_kr
                .load_long_lived(STATE_LOOKUP_KEY)
                .expect("load state_lookup v2")
                .expect("state_lookup v2 present");
            let prev_after_rot1 = pg_kr
                .load_long_lived(STATE_LOOKUP_PREV_KEY)
                .expect("load state_lookup_prev after rot1")
                .expect("state_lookup_prev present");
            assert_ne!(&*state_lookup_v2, &*state_lookup_v1);
            assert_eq!(&*prev_after_rot1, &*state_lookup_v1);

            // Refresh in-process keyring cache and verify pre-rotation `@state` rows stay readable.
            kr.force_refresh().expect("refresh keyring after rot1");
            assert_eq!(
                usage_store
                    .creation(
                        "task-root-rot-0000000000001",
                        "human:alice",
                        "agent:corp/bot"
                    )
                    .expect("usage lookup after rot1")
                    .and_then(|c| c.0),
                Some("sources-sync".to_owned()),
                "pre-rotation usage row must remain findable via state_lookup_prev"
            );
            assert!(
                matches!(
                    limits_store
                        .hit("root-rot-limit", 1, 60_000, now_ms + 2_000)
                        .expect("limit hit after rot1"),
                    Admission::Refused { .. }
                ),
                "pre-rotation limit hit must still count via state_lookup_prev"
            );

            // 2. Second `store-root-rotate` within the 31-day retention window: root key STILL
            //    rotates (rewrapping both `state_lookup` and `state_lookup_prev` under `root3`
            //    without resetting `state_lookup_prev.updated_at`), while leaving `state_lookup`
            //    pending retirement.
            let prev_updated_before_rot2 = kr_cluster
                .run_sql_socket(
                    kr_cluster.superuser(),
                    kr_cluster.database(),
                    "SELECT updated_at FROM umbel_keyring.long_lived_keys WHERE name = 'state_lookup_prev'",
                )
                .expect("read state_lookup_prev.updated_at")
                .trim()
                .to_owned();
            let rot2_run = cli_at(ws.path(), now_ms + 5_000, &["call", "store-root-rotate"]);
            assert_run_no_secrets(&rot2_run, &secrets);
            let rot2_json = rot2_run.json();
            assert_eq!(
                rot2_json["success"],
                json!(true),
                "rot2 failed: code={} message={}",
                rot2_json["error"]["code"],
                rot2_json["error"]["message"]
            );
            let root3 = rot2_json["data"]["newHandle"]
                .as_str()
                .expect("root3")
                .to_owned();
            assert_ne!(root3, root2);
            assert_eq!(rot2_json["data"]["stateLookupRotated"], json!(false));
            assert_eq!(rot2_json["data"]["stateLookupPrevRetired"], json!(false));
            assert_eq!(
                rot2_json["data"]["stateLookupPrevPendingRetirement"],
                json!(true)
            );
            let prev_updated_after_rot2 = kr_cluster
                .run_sql_socket(
                    kr_cluster.superuser(),
                    kr_cluster.database(),
                    "SELECT updated_at FROM umbel_keyring.long_lived_keys WHERE name = 'state_lookup_prev'",
                )
                .expect("read state_lookup_prev.updated_at after rot2")
                .trim()
                .to_owned();
            assert_eq!(
                prev_updated_before_rot2, prev_updated_after_rot2,
                "rewrapping state_lookup_prev under a new root must NOT reset its retention clock"
            );
            let under_root2 = kr_cluster
                .run_sql_socket(
                    kr_cluster.superuser(),
                    kr_cluster.database(),
                    &format!(
                        "SELECT count(*) FROM umbel_keyring.long_lived_keys \
                         WHERE root_key_handle = '{}'",
                        root2.replace('\'', "''")
                    ),
                )
                .expect("count under root2");
            assert_eq!(under_root2.trim(), "0");

            // 3. Age `state_lookup_prev.updated_at` past 31 days and run a third
            //    `store-root-rotate`: retires `state_lookup_prev` (reindexing surviving `@state`
            //    rows onto `state_lookup_v2`), rotates root3 -> root4, and rotates
            //    `state_lookup_v2` -> `state_lookup_prev` + fresh `state_lookup_v3` under `root4`!
            kr_cluster
                .run_sql_socket(
                    kr_cluster.superuser(),
                    kr_cluster.database(),
                    &format!(
                        "UPDATE umbel_keyring.long_lived_keys \
                         SET updated_at = updated_at - {} \
                         WHERE name = 'state_lookup_prev'",
                        32 * MS_PER_DAY
                    ),
                )
                .expect("age state_lookup_prev past 31 days");
            let rot3_run = cli_at(ws.path(), now_ms + 10_000, &["call", "store-root-rotate"]);
            assert_run_no_secrets(&rot3_run, &secrets);
            let rot3_json = rot3_run.json();
            assert_eq!(
                rot3_json["success"],
                json!(true),
                "rot3 failed: code={} message={}",
                rot3_json["error"]["code"],
                rot3_json["error"]["message"]
            );
            let root4 = rot3_json["data"]["newHandle"]
                .as_str()
                .expect("root4")
                .to_owned();
            assert_ne!(root4, root3);
            assert_eq!(rot3_json["data"]["stateLookupPrevRetired"], json!(true));
            assert_eq!(rot3_json["data"]["stateLookupRotated"], json!(true));
            assert_eq!(
                rot3_json["data"]["stateLookupPrevPendingRetirement"],
                json!(false)
            );
            let prev_after_rot3 = pg_kr
                .load_long_lived(STATE_LOOKUP_PREV_KEY)
                .expect("load state_lookup_prev after rot3")
                .expect("new state_lookup_prev present");
            assert_eq!(
                &*prev_after_rot3, &*state_lookup_v2,
                "state_lookup_v1 must be retired and state_lookup_v2 demoted to state_lookup_prev"
            );

            // Surviving pre-rotation usage row was reindexed onto `state_lookup_v2` (now
            // `state_lookup_prev`) and remains readable with `state_lookup_v1` completely gone!
            kr.force_refresh().expect("refresh keyring after rot3");
            assert_eq!(
                usage_store
                    .creation(
                        "task-root-rot-0000000000001",
                        "human:alice",
                        "agent:corp/bot"
                    )
                    .expect("usage lookup after rot3 retirement")
                    .and_then(|c| c.0),
                Some("sources-sync".to_owned()),
                "reindexed usage row must remain readable after state_lookup_v1 is retired"
            );

            // 4. `store-keyring-verify`:
            //    (a) Omitting ONLY the `@state` epoch row from the dump MUST fail without stamping
            //        `last_verified_at`!
            let dump_with_state = run_pg_dump(&kr_cluster);
            let state_schema_str = state_schema.as_str();
            let dump_text = String::from_utf8(dump_with_state.clone()).expect("utf8 dump");
            let mut omitted_lines = Vec::new();
            let mut stripped_state_epoch = false;
            for line in dump_text.lines() {
                if line.contains(state_schema_str) && line.contains("\\x") {
                    stripped_state_epoch = true;
                    continue;
                }
                omitted_lines.push(line);
            }
            assert!(
                stripped_state_epoch,
                "expected at least one @state epoch_keys row in pg_dump"
            );
            let omitted_path = ws.path().join("keyring-missing-state-epoch.sql");
            fs::write(&omitted_path, omitted_lines.join("\n") + "\n").expect("write omitted dump");
            let verified_before_omitted = pg_kr
                .root_key_info()
                .expect("info before omitted")
                .last_verified_at_ms;
            let (omit_out, omit_json) = run_umbel_json(
                ws.path(),
                &[
                    "call",
                    "store-keyring-verify",
                    &format!("from={}", omitted_path.display()),
                ],
            );
            assert_no_secrets_leaked(&omit_out, &secrets);
            assert!(
                !omit_out.status.success() && omit_json["success"] == json!(false),
                "dump omitting @state epoch MUST fail closed: code={}",
                omit_json["error"]["code"]
            );
            assert_eq!(
                pg_kr
                    .root_key_info()
                    .expect("info after omitted")
                    .last_verified_at_ms,
                verified_before_omitted,
                "failed verification omitting @state epoch must leave last_verified_at unchanged"
            );

            //    (b) Complete dump verifies BOTH space and `@state` live epochs (epoch count >= 2).
            let dump_path = ws.path().join("keyring-with-state.sql");
            fs::write(&dump_path, &dump_with_state).expect("write dump");
            let (ver_out, ver_json) = run_umbel_json(
                ws.path(),
                &[
                    "call",
                    "store-keyring-verify",
                    &format!("from={}", dump_path.display()),
                ],
            );
            assert_no_secrets_leaked(&ver_out, &secrets);
            assert!(
                ver_out.status.success() && ver_json["success"] == json!(true),
                "verify dump with @state failed: code={} message={}",
                ver_json["error"]["code"],
                ver_json["error"]["message"]
            );
            assert!(
                ver_json["data"]["epochKeysVerified"].as_u64().unwrap_or(0) >= 2,
                "store-keyring-verify must verify both space and @state live epochs (count={})",
                ver_json["data"]["epochKeysVerified"]
            );
            assert!(
                pg_kr
                    .root_key_info()
                    .expect("info after complete verify")
                    .last_verified_at_ms
                    .is_some(),
                "complete dump with @state epoch must stamp last_verified_at"
            );
        },
    );
}
