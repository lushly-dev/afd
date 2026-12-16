//! Shared fixtures for PostgreSQL host-backend integration tests (`certify`, `doctor_backends`;
//! phase 6 step 5, #3312).

use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use serde_json::Value;
use std::sync::Arc;
use tempfile::TempDir;
use umbel_store::conformance::{
    CERTIFICATION_REPORT_VERSION, Certification, CertificationScope, CertifiedBackend,
    CertifiedSuite, SUITE_VERSION,
};
use umbel_store::{BackendKind, STORE_TRAITS_VERSION};
use umbel_store_postgres::{
    ATTEST_KEY, CRATE_NAME, CRATE_VERSION, Keyring, KeyringBackend, KeyringKind, NAMING_KEY,
    PgConnectConfig, PgEndpoint, PgPool, PgRoleCredentials, Pkcs11Config, Pkcs11KeyService,
    PostgresKeyring, SCHEMA_VERSION, StoredCertification, certify_keyring_fingerprint,
    record_certification,
};
use umbel_testkit_pg::{PgCluster, SoftHsmToken};
use zeroize::Zeroizing;

pub const ENV_SOFTHSM_CHILD: &str = "UMBEL_HOST_PG_SOFTHSM_CHILD";
pub const ENV_SOFTHSM_MODULE: &str = "UMBEL_HOST_PG_SOFTHSM_MODULE";
pub const ENV_SOFTHSM_LABEL: &str = "UMBEL_HOST_PG_SOFTHSM_LABEL";
pub const ENV_SOFTHSM_PIN_FILE: &str = "UMBEL_HOST_PG_SOFTHSM_PIN_FILE";
pub const ENV_SOFTHSM_PIN: &str = "UMBEL_HOST_PG_SOFTHSM_PIN";

/// Isolated SoftHSM PKCS#11 parameters inherited by the child test process (and any `umbel` binary
/// spawned inside it, via `SOFTHSM2_CONF`).
#[derive(Debug, Clone)]
pub struct SoftHsmEnv {
    pub module_path: PathBuf,
    pub token_label: String,
    pub pin_file: PathBuf,
    pub pin: String,
}

/// Run `body` inside a fresh child copy of this test binary with `SOFTHSM2_CONF` set to a
/// throwaway [`SoftHsmToken`] (zero `unsafe` `set_var`, full per-test token isolation).
pub fn run_with_isolated_softhsm(test_exact_name: &str, body: impl FnOnce(SoftHsmEnv)) {
    if std::env::var_os(ENV_SOFTHSM_CHILD).is_some() {
        let env = SoftHsmEnv {
            module_path: PathBuf::from(
                std::env::var_os(ENV_SOFTHSM_MODULE).expect("SOFTHSM module env"),
            ),
            token_label: std::env::var(ENV_SOFTHSM_LABEL).expect("SOFTHSM label env"),
            pin_file: PathBuf::from(
                std::env::var_os(ENV_SOFTHSM_PIN_FILE).expect("SOFTHSM pin file env"),
            ),
            pin: std::env::var(ENV_SOFTHSM_PIN).expect("SOFTHSM pin env"),
        };
        body(env);
        return;
    }

    let token = SoftHsmToken::new().expect("init isolated SoftHSM token");
    let pin = std::fs::read_to_string(token.pin_file())
        .expect("read SoftHSM pin file")
        .trim()
        .to_owned();
    let exe = std::env::current_exe().expect("current_exe");
    let output = Command::new(exe)
        .args(["--exact", test_exact_name, "--nocapture"])
        .env("SOFTHSM2_CONF", token.config_path())
        .env(ENV_SOFTHSM_CHILD, "1")
        .env(ENV_SOFTHSM_MODULE, token.module_path())
        .env(ENV_SOFTHSM_LABEL, token.label())
        .env(ENV_SOFTHSM_PIN_FILE, token.pin_file())
        .env(ENV_SOFTHSM_PIN, &pin)
        .output()
        .expect("spawn isolated SoftHSM child test");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        output.status.success(),
        "isolated SoftHSM test `{test_exact_name}` failed ({}):\nstdout:\n{stdout}\nstderr:\n{stderr}",
        output.status,
    );
    let expected_ok = format!("test {test_exact_name} ... ok");
    assert!(
        stdout.contains(&expected_ok),
        "isolated SoftHSM child did not execute `{test_exact_name}` (expected `{expected_ok}` in stdout):\nstdout:\n{stdout}\nstderr:\n{stderr}",
    );
    print!("{stdout}");
}

/// Escape a path or string for inclusion in a TOML basic string.
pub fn toml_str(value: &str) -> String {
    serde_json::to_string(value).expect("JSON string encoding is valid TOML basic string")
}

/// Options for writing a config v9 `umbel.toml` backed by PostgreSQL.
pub struct PgTomlOptions<'a> {
    pub content: &'a PgCluster,
    /// `Some((cluster, softhsm))` for a `postgres` keyring; `None` for a single-machine `files` keyring.
    pub pg_keyring: Option<(&'a PgCluster, &'a SoftHsmEnv)>,
    pub deletion_delay_days: u32,
    pub rotate_hours: Option<u64>,
    pub recovery_days: Option<u64>,
    pub deployment_state: Option<&'a str>,
    pub extra_toml: &'a str,
}

/// Render a config v9 `umbel.toml` with space `main` on PostgreSQL backend `pg` and space `local`
/// on the embedded backend.
pub fn render_pg_toml(opts: &PgTomlOptions<'_>) -> String {
    let mut s = String::new();
    let _ = writeln!(s, "config_version = 10");
    let _ = writeln!(s, "default_space = \"main\"");
    if let Some(state_backend) = opts.deployment_state {
        let _ = writeln!(s, "\n[deployment]");
        let _ = writeln!(s, "state = {}", toml_str(state_backend));
    }
    let _ = writeln!(s, "\n[spaces.main]");
    let _ = writeln!(s, "backend = \"pg\"");
    let _ = writeln!(s, "\n[spaces.local]");
    let _ = writeln!(s, "title = \"Local embedded space\"");

    let _ = writeln!(s, "\n[backends.pg]");
    let _ = writeln!(s, "kind = \"postgres\"");
    let _ = writeln!(s, "host = {}", toml_str(opts.content.host()));
    let _ = writeln!(s, "port = {}", opts.content.port());
    let _ = writeln!(s, "database = {}", toml_str(opts.content.database()));
    let _ = writeln!(s, "user = {}", toml_str(opts.content.runtime().user()));
    let _ = writeln!(
        s,
        "password_file = {}",
        toml_str(&opts.content.runtime().password_file().display().to_string())
    );
    let _ = writeln!(s, "admin_user = {}", toml_str(opts.content.admin().user()));
    let _ = writeln!(
        s,
        "admin_password_file = {}",
        toml_str(&opts.content.admin().password_file().display().to_string())
    );
    let _ = writeln!(
        s,
        "ca_file = {}",
        toml_str(&opts.content.tls().ca_file().display().to_string())
    );
    if opts.rotate_hours.is_some() || opts.recovery_days.is_some() {
        let _ = writeln!(s, "\n[backends.pg.epochs]");
        if let Some(hours) = opts.rotate_hours {
            let _ = writeln!(s, "rotate_hours = {hours}");
        }
        if let Some(days) = opts.recovery_days {
            let _ = writeln!(s, "recovery_days = {days}");
        }
    }

    match opts.pg_keyring {
        Some((kr, hsm)) => {
            let _ = writeln!(s, "\n[keyring]");
            let _ = writeln!(s, "kind = \"postgres\"");
            let _ = writeln!(s, "host = {}", toml_str(kr.host()));
            let _ = writeln!(s, "port = {}", kr.port());
            let _ = writeln!(s, "database = {}", toml_str(kr.database()));
            let _ = writeln!(s, "user = {}", toml_str(kr.runtime().user()));
            let _ = writeln!(
                s,
                "password_file = {}",
                toml_str(&kr.runtime().password_file().display().to_string())
            );
            let _ = writeln!(s, "admin_user = {}", toml_str(kr.admin().user()));
            let _ = writeln!(
                s,
                "admin_password_file = {}",
                toml_str(&kr.admin().password_file().display().to_string())
            );
            let _ = writeln!(
                s,
                "ca_file = {}",
                toml_str(&kr.tls().ca_file().display().to_string())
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
            let _ = writeln!(s, "deletion_delay_days = {}", opts.deletion_delay_days);
        }
        None => {
            let _ = writeln!(s, "\n[keyring]");
            let _ = writeln!(s, "kind = \"files\"");
        }
    }

    if !opts.extra_toml.trim().is_empty() {
        let _ = writeln!(s, "\n{}", opts.extra_toml);
    }
    s
}

/// Write `umbel.toml` inside a fresh temporary workspace directory.
pub fn write_workspace(toml: &str) -> TempDir {
    let dir = tempfile::tempdir().expect("tempdir");
    std::fs::write(dir.path().join("umbel.toml"), toml).expect("write umbel.toml");
    dir
}

/// Run the real `umbel` binary with `--workspace <dir>` and `args` (non-TTY stdout is JSON).
pub fn run_umbel_json(workspace: &Path, args: &[&str]) -> (Output, Value) {
    let output = Command::new(env!("CARGO_BIN_EXE_umbel"))
        .arg("--workspace")
        .arg(workspace)
        .args(args)
        .env_remove("UMBEL_CONFORMANCE_WRITER")
        .output()
        .expect("spawn umbel binary");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let parsed: Value = serde_json::from_str(&stdout).unwrap_or_else(|err| {
        panic!(
            "umbel {:?} did not emit valid JSON ({err}):\nstatus: {}\nstdout:\n{stdout}\nstderr:\n{}",
            args,
            output.status,
            String::from_utf8_lossy(&output.stderr)
        )
    });
    (output, parsed)
}

/// Assert that none of `secrets` appear anywhere in `output`'s stdout or stderr.
pub fn assert_no_secrets_leaked(output: &Output, secrets: &[&str]) {
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    for secret in secrets {
        assert!(!secret.is_empty(), "test secret must be non-empty");
        assert!(
            !stdout.contains(secret),
            "secret leaked into stdout (output redacted)"
        );
        assert!(
            !stderr.contains(secret),
            "secret leaked into stderr (output redacted)"
        );
    }
}

/// Collect all passwords and PINs for leak checks.
pub fn collect_secrets<'a>(
    content: &'a PgCluster,
    keyring: Option<&'a PgCluster>,
    hsm: Option<&'a SoftHsmEnv>,
) -> Vec<&'a str> {
    let mut secrets = vec![content.runtime().password(), content.admin().password()];
    if let Some(kr) = keyring {
        secrets.push(kr.runtime().password());
        secrets.push(kr.admin().password());
    }
    if let Some(hsm) = hsm {
        secrets.push(hsm.pin.as_str());
    }
    secrets
}

/// Connect a direct runtime [`PgPool`] against `cluster`.
pub fn runtime_pool(cluster: &PgCluster) -> PgPool {
    let cfg = PgConnectConfig::runtime(
        PgEndpoint::Tcp {
            host: cluster.host().to_owned(),
            port: cluster.port(),
        },
        cluster.database(),
        PgRoleCredentials::with_password(cluster.runtime().user(), cluster.runtime().password()),
    )
    .with_ca_file(cluster.tls().ca_file());
    PgPool::connect_runtime(cfg).expect("connect runtime pool")
}

/// Extract one doctor check by `id` from a `workspace-doctor` `CommandResult` JSON value (handles
/// both healthy `data.checks` and unhealthy `error.details.checks`).
pub fn find_check<'a>(doctor_result: &'a Value, id: &str) -> &'a Value {
    let checks = doctor_result["data"]["checks"]
        .as_array()
        .or_else(|| doctor_result["error"]["details"]["checks"].as_array())
        .unwrap_or_else(|| panic!("expected checks array in {doctor_result}"));
    checks
        .iter()
        .find(|c| c["id"].as_str() == Some(id))
        .unwrap_or_else(|| panic!("doctor check `{id}` not found in {doctor_result}"))
}

/// Write a real MAC-signed certification report at `scope` (`Space` or `Full`) for `content`
/// using the live keyring's `attest` key (for fast multi-instance / `store-move` tests and for
/// D235 `Space`-vs-`Full` scope-refusal verification).
pub fn seed_signed_certification(
    content: &PgCluster,
    keyring: &PgCluster,
    hsm: &SoftHsmEnv,
    scope: CertificationScope,
    now_ms: i64,
) {
    seed_signed_certification_for_version(content, keyring, hsm, scope, now_ms, CRATE_VERSION);
}

/// Seed a valid MAC-signed certification report for an explicit backend `crate_version` (e.g.
/// pre-#4544 `"0.1.0"` to verify upgraded binaries refuse stale certificates).
pub fn seed_signed_certification_for_version(
    content: &PgCluster,
    keyring: &PgCluster,
    hsm: &SoftHsmEnv,
    scope: CertificationScope,
    now_ms: i64,
    crate_version: &str,
) {
    let content_pool = runtime_pool(content);
    let kr_pool = runtime_pool(keyring);
    let server = content_pool.probe_server_info().expect("probe server info");
    let ks = Pkcs11KeyService::open(Pkcs11Config {
        module_path: hsm.module_path.clone(),
        token_label: hsm.token_label.clone(),
        pin: Zeroizing::new(hsm.pin.clone()),
        deletion_delay_days: 7,
    })
    .expect("open pkcs11 key service");
    let kr = Keyring::new(Arc::new(PostgresKeyring::new(kr_pool, Arc::new(ks))));
    let attest_key = kr
        .load_long_lived_key(ATTEST_KEY)
        .expect("load attest key from keyring");
    let (groups, cases) = scope.expected_suite_counts();
    let cert = Certification {
        version: CERTIFICATION_REPORT_VERSION,
        scope,
        backend: CertifiedBackend {
            kind: BackendKind::Postgres,
            crate_name: CRATE_NAME.to_owned(),
            crate_version: crate_version.to_owned(),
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
        outcome: "passed",
        failures: Vec::new(),
        skipped: Vec::new(),
        at: umbel_store::memory::format_instant(now_ms),
    };
    let signed = cert.sign(&*attest_key);
    let mac_hex = signed["mac"]
        .as_str()
        .expect("signed mac")
        .strip_prefix("hmac-sha256:")
        .expect("hmac-sha256 prefix");
    let mac: Vec<u8> = (0..mac_hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&mac_hex[i..i + 2], 16).expect("hex byte"))
        .collect();
    let report_json = serde_json::to_vec(&signed).expect("serialize signed cert");
    record_certification(
        &content_pool,
        &StoredCertification {
            crate_name: CRATE_NAME.to_owned(),
            crate_version: crate_version.to_owned(),
            schema_version: SCHEMA_VERSION,
            server_product: server.product,
            server_major: server.major,
            suite_version: SUITE_VERSION,
            system_identifier: server.system_identifier,
            outcome: "passed".to_owned(),
            report_json,
            mac,
            recorded_at: now_ms,
        },
    )
    .expect("record seeded certification");
}

/// Compute the live PostgreSQL keyring's `certify_scratch.keyring_fingerprint`.
pub fn pg_keyring_fingerprint(keyring: &PgCluster, hsm: &SoftHsmEnv) -> String {
    let kr_pool = runtime_pool(keyring);
    let ks = Pkcs11KeyService::open(Pkcs11Config {
        module_path: hsm.module_path.clone(),
        token_label: hsm.token_label.clone(),
        pin: Zeroizing::new(hsm.pin.clone()),
        deletion_delay_days: 7,
    })
    .expect("open pkcs11 key service");
    let kr = Keyring::new(Arc::new(PostgresKeyring::new(kr_pool, Arc::new(ks))));
    let naming_key = kr
        .load_long_lived_key(NAMING_KEY)
        .expect("load naming key from keyring");
    let pg_identity = kr
        .pg_naming_key_fingerprint()
        .expect("query pg keyring identity");
    certify_keyring_fingerprint(KeyringKind::Postgres, &naming_key, pg_identity.as_ref())
        .expect("compute pg certify keyring fingerprint")
}

/// Seed genuine HSM-wrapped scratch epoch keys under `backend_id` (period 1, epoch 1) so
/// AEAD-authenticated epoch destruction (`destroy_epoch_key`) succeeds during scratch cleanup.
pub fn seed_pg_scratch_epochs(
    keyring: &PgCluster,
    hsm: &SoftHsmEnv,
    backend_id: &str,
    schemas: &[&str],
) {
    let kr_pool = runtime_pool(keyring);
    let ks = Pkcs11KeyService::open(Pkcs11Config {
        module_path: hsm.module_path.clone(),
        token_label: hsm.token_label.clone(),
        pin: Zeroizing::new(hsm.pin.clone()),
        deletion_delay_days: 7,
    })
    .expect("open pkcs11 key service");
    let kr = PostgresKeyring::new(kr_pool, Arc::new(ks));
    for schema in schemas {
        let _ = kr
            .ensure_epoch_key(backend_id, schema, 1, 1)
            .expect("seed scratch epoch key");
        kr.mark_epoch_current(backend_id, schema, 1)
            .expect("mark scratch epoch current");
    }
}
