//! Shared fixtures for PostgreSQL host-backend integration tests (`certify`, `doctor_backends`;
//! phase 6 step 5, #3312).

use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use serde_json::Value;
use tempfile::TempDir;
use umbel_store_postgres::{PgConnectConfig, PgEndpoint, PgPool, PgRoleCredentials};
use umbel_testkit_pg::{PgCluster, SoftHsmToken};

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
    assert!(
        output.status.success(),
        "isolated SoftHSM test `{test_exact_name}` failed ({}):\nstdout:\n{}\nstderr:\n{}",
        output.status,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );
    print!("{}", String::from_utf8_lossy(&output.stdout));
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
    let _ = writeln!(s, "config_version = 9");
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
            "secret leaked into stdout! stdout:\n{stdout}"
        );
        assert!(
            !stderr.contains(secret),
            "secret leaked into stderr! stderr:\n{stderr}"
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
