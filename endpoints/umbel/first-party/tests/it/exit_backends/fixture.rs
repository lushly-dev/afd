//! Shared fixtures for the phase 6 backends exit (`exit_backends`):
//! - Isolated SoftHSM PKCS#11 child re-exec (`SOFTHSM2_CONF`, zero `unsafe`).
//! - Throwaway `umbel-testkit-pg` content + keyring cluster config rendering (config v9).
//! - Real `umbel-first-party` CLI invocation and two-machine `instances = "shared"` deployment
//!   behind phase 5's [`Balancer`].
//! - Persistent HTTP/1.1 keep-alive TLS client for 64-caller throughput benchmarking.
//! - Real PostgreSQL v3 Unix-socket transaction-pooling proxy (`DISCARD ALL` between transactions).

use std::fmt::Write as _;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use http::Request;
use http_body_util::{BodyExt, Full};
use hyper::client::conn::http1;
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::rustls::pki_types::pem::PemObject;
use tokio_rustls::rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName};
use tokio_rustls::rustls::{ClientConfig, RootCertStore, ServerConfig};
use tokio_rustls::{TlsAcceptor, TlsConnector};
use umbel_store::conformance::{
    CERTIFICATION_REPORT_VERSION, Certification, CertificationScope, CertifiedBackend,
    CertifiedSuite, SUITE_VERSION,
};
use umbel_store::{BackendKind, STORE_TRAITS_VERSION};
use umbel_store_postgres::{
    ATTEST_KEY, CRATE_NAME, CRATE_VERSION, Keyring, PgConnectConfig, PgEndpoint, PgPool,
    PgRoleCredentials, Pkcs11Config, Pkcs11KeyService, PostgresKeyring, SCHEMA_VERSION,
    StoredCertification, record_certification,
};
use umbel_testkit_idp::{Endpoint, Issuer, Pkce, ScriptedLogin, TestIdp};
use umbel_testkit_pg::{PgCluster, PgClusterOptions, SoftHsmToken};
use zeroize::Zeroizing;

use crate::support::balancer::Balancer;
use crate::support::binary::{self, BIN};
use crate::support::hosted::{
    self, ALL_SCOPES, APP, ORIGIN, PAGE_CLIENT, PAGE_SECRET, PUBLIC_URL, Server, form, path_of,
    query_value,
};
use crate::support::net::{Client, Reply};

pub const ENV_SOFTHSM_CHILD: &str = "UMBEL_EXIT_BACKENDS_SOFTHSM_CHILD";
pub const ENV_SOFTHSM_MODULE: &str = "UMBEL_EXIT_BACKENDS_SOFTHSM_MODULE";
pub const ENV_SOFTHSM_LABEL: &str = "UMBEL_EXIT_BACKENDS_SOFTHSM_LABEL";
pub const ENV_SOFTHSM_PIN_FILE: &str = "UMBEL_EXIT_BACKENDS_SOFTHSM_PIN_FILE";
pub const ENV_SOFTHSM_PIN: &str = "UMBEL_EXIT_BACKENDS_SOFTHSM_PIN";

const APP_SECRET: &str = "mcp-client-secret";
const APP_REDIRECT: &str = "https://client.test/callback";
const PAGE_SECRET_ENV: &str = "UMBEL_TEST_PERSON_SECRET";

/// Isolated SoftHSM PKCS#11 parameters inherited by the re-exec'd child test process (and any
/// `umbel-first-party` binary spawned inside it via `SOFTHSM2_CONF`).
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
    for line in stderr.lines() {
        if line.contains("UMBEL_EXIT_BACKENDS_THROUGHPUT:") {
            eprintln!("{line}");
        }
    }
}

/// Escape a string as a TOML basic string.
pub fn toml_str(value: &str) -> String {
    serde_json::to_string(value).expect("JSON string encoding is valid TOML basic string")
}

/// Render `[backends.<id>]` pointing at `cluster` (TCP + TLS + SCRAM + runtime/admin roles).
pub fn render_pg_backend_table(
    backend_id: &str,
    cluster: &PgCluster,
    pool_size: Option<u32>,
    rotate_hours: u64,
    recovery_days: u64,
) -> String {
    let mut s = String::new();
    let _ = writeln!(s, "[backends.{backend_id}]");
    let _ = writeln!(s, "kind = \"postgres\"");
    let _ = writeln!(s, "host = {}", toml_str(cluster.host()));
    let _ = writeln!(s, "port = {}", cluster.port());
    let _ = writeln!(s, "database = {}", toml_str(cluster.database()));
    let _ = writeln!(s, "user = {}", toml_str(cluster.runtime().user()));
    let _ = writeln!(
        s,
        "password_file = {}",
        toml_str(&cluster.runtime().password_file().display().to_string())
    );
    let _ = writeln!(s, "admin_user = {}", toml_str(cluster.admin().user()));
    let _ = writeln!(
        s,
        "admin_password_file = {}",
        toml_str(&cluster.admin().password_file().display().to_string())
    );
    let _ = writeln!(
        s,
        "ca_file = {}",
        toml_str(&cluster.tls().ca_file().display().to_string())
    );
    if let Some(size) = pool_size {
        let _ = writeln!(s, "pool_size = {size}");
    }
    let _ = writeln!(s, "\n[backends.{backend_id}.epochs]");
    let _ = writeln!(s, "rotate_hours = {rotate_hours}");
    let _ = writeln!(s, "recovery_days = {recovery_days}");
    s
}

/// Render `[keyring]` + `[keyring.key_service]` for PostgreSQL + SoftHSM PKCS#11.
pub fn render_pg_keyring_table(
    keyring: &PgCluster,
    hsm: &SoftHsmEnv,
    deletion_delay_days: u32,
) -> String {
    let mut s = String::new();
    let _ = writeln!(s, "[keyring]");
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
    let _ = writeln!(s, "deletion_delay_days = {deletion_delay_days}");
    s
}

/// Run the real `umbel-first-party` binary with `--workspace <dir>` and `args`, scrubbing
/// inherited test/agent env vars.
pub fn run_first_party_raw(workspace: &Path, args: &[&str], extra_env: &[(&str, &str)]) -> Output {
    let mut cmd = Command::new(BIN);
    binary::scrub(&mut cmd);
    cmd.env_remove("UMBEL_CONFORMANCE_WRITER");
    cmd.arg("--workspace").arg(workspace).args(args);
    for (k, v) in extra_env {
        cmd.env(k, v);
    }
    cmd.output().expect("spawn umbel-first-party")
}

/// Run `umbel-first-party` and parse its JSON stdout.
pub fn run_first_party_json(
    workspace: &Path,
    args: &[&str],
    extra_env: &[(&str, &str)],
) -> (Output, Value) {
    let output = run_first_party_raw(workspace, args, extra_env);
    let stdout = String::from_utf8_lossy(&output.stdout);
    let parsed: Value = serde_json::from_str(&stdout).unwrap_or_else(|err| {
        panic!(
            "umbel-first-party {:?} did not emit valid JSON ({err}):\nstatus: {}\nstdout:\n{stdout}\nstderr:\n{}",
            args,
            output.status,
            String::from_utf8_lossy(&output.stderr)
        )
    });
    (output, parsed)
}

/// Run `umbel-first-party` and parse its JSON stdout, as [`run_first_party_json`], but never put
/// its raw output in a panic message: `store-certify`'s output carries the signed report's MAC.
pub fn run_first_party_json_redacted(
    workspace: &Path,
    args: &[&str],
    extra_env: &[(&str, &str)],
) -> (Output, Value) {
    let output = run_first_party_raw(workspace, args, extra_env);
    let parsed: Value = serde_json::from_slice(&output.stdout).unwrap_or_else(|err| {
        panic!(
            "umbel-first-party {args:?} did not emit valid JSON ({err}); status: {}; output withheld: it may carry the report MAC",
            output.status
        )
    });
    (output, parsed)
}

/// Describe a `store-certify` result without its signed report or MAC: the exit status, the error
/// code and the group and case of each failed or skipped conformance case.
pub fn conformance_failure_summary(output: &Output, value: &Value) -> String {
    let error = &value["error"];
    let cases = |key: &str| -> Vec<String> {
        error["details"][key]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .map(|item| {
                        format!(
                            "{}/{}",
                            item["group"].as_str().unwrap_or("?"),
                            item["case"].as_str().unwrap_or("?")
                        )
                    })
                    .collect()
            })
            .unwrap_or_default()
    };
    // The MAC sits only in `details` (src/backends/cert.rs); the message never carries it.
    let message = error["message"].as_str().unwrap_or("");
    format!(
        "status: {}; error.code: {}; message: {message}; failures: {:?}; skipped: {:?}",
        output.status,
        error["code"],
        cases("failures"),
        cases("skipped")
    )
}

/// Assert none of `secrets` appear anywhere in `output`'s stdout or stderr.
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

/// Write a real MAC-signed certification report at `scope` (`Space` or `Full`) for `content`
/// using the live PostgreSQL keyring's `attest` key.
pub fn seed_signed_certification(
    content: &PgCluster,
    keyring: &PgCluster,
    hsm: &SoftHsmEnv,
    scope: CertificationScope,
    now_ms: i64,
) {
    let content_cfg = PgConnectConfig::runtime(
        PgEndpoint::Tcp {
            host: content.host().to_owned(),
            port: content.port(),
        },
        content.database(),
        PgRoleCredentials::with_password(content.runtime().user(), content.runtime().password()),
    )
    .with_ca_file(content.tls().ca_file());
    let keyring_cfg = PgConnectConfig::runtime(
        PgEndpoint::Tcp {
            host: keyring.host().to_owned(),
            port: keyring.port(),
        },
        keyring.database(),
        PgRoleCredentials::with_password(keyring.runtime().user(), keyring.runtime().password()),
    )
    .with_ca_file(keyring.tls().ca_file());
    seed_signed_certification_from_configs(content_cfg, keyring_cfg, hsm, scope, now_ms);
}

pub fn seed_signed_certification_from_configs(
    content_cfg: PgConnectConfig,
    keyring_cfg: PgConnectConfig,
    hsm: &SoftHsmEnv,
    scope: CertificationScope,
    now_ms: i64,
) {
    let content_pool = PgPool::connect_runtime(content_cfg).expect("connect runtime pool");
    let kr_pool = PgPool::connect_runtime(keyring_cfg).expect("connect keyring runtime pool");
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
            crate_version: CRATE_VERSION.to_owned(),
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

pub struct SharedOauthParams<'a> {
    pub kit: &'a TestIdp,
    pub content: &'a PgCluster,
    pub keyring: &'a PgCluster,
    pub hsm: &'a SoftHsmEnv,
    pub plugins: &'a [&'a str],
    pub extra_plugins: &'a str,
    pub extra_root: &'a str,
    pub pool_size: Option<u32>,
}

/// Build a config v9 `umbel.toml` for a two-machine `instances = "shared"` deployment in `oauth`
/// mode with all spaces (`alpha`, `beta`) and `@state` on PostgreSQL backend `main`, every
/// collection `source = "store"`, and PostgreSQL + SoftHSM keyring.
pub fn shared_oauth_config(params: &SharedOauthParams<'_>) -> String {
    let SharedOauthParams {
        kit,
        content,
        keyring,
        hsm,
        plugins,
        extra_plugins,
        extra_root,
        pool_size,
    } = *params;
    let plugin_list = plugins
        .iter()
        .map(|p| format!("\"{p}\""))
        .collect::<Vec<_>>()
        .join(", ");
    let backend_table = render_pg_backend_table("main", content, pool_size, 24, 30);
    let keyring_table = render_pg_keyring_table(keyring, hsm, 7);
    format!(
        r#"config_version = 10
default_space = "alpha"

[principal]
local_id = "idp/ada"

[principal.equivalents]
"human:ada" = "human:idp/ada"

[deployment]
instances = "shared"
state = "main"

[http]
public_url = "{PUBLIC_URL}"
allowed_hosts = ["127.0.0.1"]

[http.tls]
cert = "tls/cert.pem"
key = "tls/key.pem"

[auth]
mode = "oauth"

[auth.namespaces.idp]
person = {{ issuer = "idp", client_id = "{PAGE_CLIENT}", client_secret_env = "{PAGE_SECRET_ENV}", acr_values = ["phr"], uv_amr = ["pin"] }}

[auth.issuers.idp]
issuer = "{idp}"
namespace = "idp"
access_tokens = false
ca_file = "trust/kit.pem"

[auth.issuers.as]
issuer = "{as_}"
namespace = "idp"
algorithms = ["ES256", "RS256"]
ca_file = "trust/kit.pem"

[access.groups.eng]
members = []
claim = {{ issuer = "as", name = "groups", value = "eng" }}

[access.groups.kb-owners]
members = ["human:idp/ada", "human:idp/cy"]

[spaces.alpha]
backend = "main"
[spaces.alpha.collections.handbook]
root = "spaces/alpha/handbook"
source = "store"

[spaces.beta]
backend = "main"
readers = ["human:idp/bo"]
[spaces.beta.collections.handbook]
root = "spaces/beta/handbook"
source = "store"

{backend_table}

{keyring_table}

[plugins]
enabled = [{plugin_list}]

[plugins.sources]
source = "compiled:sources"
[plugins.sources.grants.documents_write]
allow = ["alpha/*", "beta/*"]
[plugins.sources.grants.records_write]
allow = ["alpha", "beta"]
[plugins.sources.grants.content_write]
allow = ["alpha/*", "beta/*"]

[plugins.knowledge]
source = "compiled:knowledge"
[plugins.knowledge.grants.index_write]
allow = ["alpha", "beta"]
[plugins.knowledge.grants.graph_write]
allow = ["alpha", "beta"]
[plugins.knowledge.grants.records_write]
allow = ["alpha", "beta"]
[plugins.knowledge.grants.documents_write]
allow = ["alpha/*", "beta/*"]
[plugins.knowledge.grants.content_write]
allow = ["alpha/*", "beta/*"]

[plugins.knowledge.config.areas.handbook]
space = "alpha"
collection = "handbook"
approvers = ["group:kb-owners"]
approve_over_mcp = true

[plugins.memory]
source = "compiled:memory"
[plugins.memory.grants.memory_write]
allow = ["alpha", "beta"]

[plugins.hold]
source = "compiled:hold"

{extra_plugins}
{extra_root}
"#,
        idp = kit.identity_provider().issuer(),
        as_ = kit.authorization_server().issuer(),
    )
}

/// Write `tls/cert.pem`, `tls/key.pem` (shared across both machines so TLS identity is identical)
/// and `trust/kit.pem` into `dir`.
pub fn write_tls_and_trust(dir: &Path, cert_pem: &str, key_pem: &str, ca_pem: &str) {
    let tls = dir.join("tls");
    std::fs::create_dir_all(&tls).unwrap();
    std::fs::write(tls.join("cert.pem"), cert_pem).unwrap();
    std::fs::write(tls.join("key.pem"), key_pem).unwrap();
    let trust = dir.join("trust");
    std::fs::create_dir_all(&trust).unwrap();
    std::fs::write(trust.join("kit.pem"), ca_pem).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for (path, mode) in [
            (dir.to_path_buf(), 0o700),
            (tls.clone(), 0o700),
            (tls.join("cert.pem"), 0o644),
            (tls.join("key.pem"), 0o600),
            (trust.clone(), 0o700),
            (trust.join("kit.pem"), 0o644),
        ] {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
        }
    }
}

/// Two separate workspace directories standing for two machines, sharing one PostgreSQL content
/// cluster, one PostgreSQL keyring cluster + SoftHSM token, one `umbel-testkit-idp`, and one
/// configuration behind phase 5's TCP round-robin [`Balancer`].
///
/// Field drop order is intentional: `balancer` and `servers` drop first so both Umbel server
/// processes are stopped before `content`/`keyring` PostgreSQL clusters shut down or workspace
/// tempdirs are removed.
pub struct SharedPgDeployment {
    pub balancer: Balancer,
    pub servers: Vec<Server>,
    pub content: PgCluster,
    pub keyring: PgCluster,
    pub hsm: SoftHsmEnv,
    pub kit: TestIdp,
    pub machine_a: TempDir,
    pub machine_b: TempDir,
    pub operator_dir: TempDir,
    pub cert_pem: String,
    pub key_pem: String,
    pub config_toml: String,
}

impl SharedPgDeployment {
    /// Start a two-machine `instances = "shared"` deployment backed by two throwaway PostgreSQL
    /// clusters, SoftHSM, and `umbel-testkit-idp`, importing `initial_files` into store-held
    /// collections via CLI `sources-import`.
    pub async fn start(
        hsm: SoftHsmEnv,
        plugins: &[&str],
        extra_plugins: &str,
        extra_root: &str,
        edits: &[(&str, &str)],
        initial_files: &[(&str, String)],
        pool_size: Option<u32>,
    ) -> Self {
        Self::start_inner(
            hsm,
            plugins,
            extra_plugins,
            extra_root,
            edits,
            initial_files,
            pool_size,
            false,
        )
        .await
    }

    /// Like [`Self::start`], keeping PostgreSQL's default durability settings (`fsync = on`,
    /// `synchronous_commit = on`, `full_page_writes = on`, normal disk folder) for throughput
    /// benchmarks.
    pub async fn start_durable(
        hsm: SoftHsmEnv,
        plugins: &[&str],
        extra_plugins: &str,
        extra_root: &str,
        edits: &[(&str, &str)],
        initial_files: &[(&str, String)],
        pool_size: Option<u32>,
    ) -> Self {
        Self::start_inner(
            hsm,
            plugins,
            extra_plugins,
            extra_root,
            edits,
            initial_files,
            pool_size,
            true,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn start_inner(
        hsm: SoftHsmEnv,
        plugins: &[&str],
        extra_plugins: &str,
        extra_root: &str,
        edits: &[(&str, &str)],
        initial_files: &[(&str, String)],
        pool_size: Option<u32>,
        durable: bool,
    ) -> Self {
        let [content, keyring] = PgCluster::start_many_with([
            PgClusterOptions::new().with_durable(durable),
            PgClusterOptions::new().with_durable(durable),
        ])
        .expect("start content and keyring PgClusters");
        let kit = TestIdp::start().await.expect("start TestIdp");
        hosted::register(&kit);

        let mut config_toml = shared_oauth_config(&SharedOauthParams {
            kit: &kit,
            content: &content,
            keyring: &keyring,
            hsm: &hsm,
            plugins,
            extra_plugins,
            extra_root,
            pool_size,
        });
        for (from, to) in edits {
            assert!(
                config_toml.contains(from),
                "expected config snippet not found: {from}"
            );
            config_toml = config_toml.replacen(from, to, 1);
        }

        let server_cert = kit.ca().server_certificate(&["127.0.0.1"]).unwrap();
        let cert_pem = server_cert.certificate_pem().to_owned();
        let key_pem = server_cert.private_key_pem().to_owned();
        let ca_pem = kit.ca().certificate_pem().to_owned();

        let machine_a = tempfile::tempdir().unwrap();
        let machine_b = tempfile::tempdir().unwrap();
        let operator_dir = tempfile::tempdir().unwrap();
        for dir in [machine_a.path(), machine_b.path(), operator_dir.path()] {
            std::fs::write(dir.join("umbel.toml"), &config_toml).unwrap();
            write_tls_and_trust(dir, &cert_pem, &key_pem, &ca_pem);
        }

        // Initialize PostgreSQL schemas + keyring and record signed Full certification.
        let (init_out, init_json) =
            run_first_party_json(operator_dir.path(), &["call", "store-init"], &[]);
        assert!(
            init_out.status.success() && init_json["success"] == json!(true),
            "store-init failed: {init_json}"
        );
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        let content_cfg = PgConnectConfig::runtime(
            PgEndpoint::Tcp {
                host: content.host().to_owned(),
                port: content.port(),
            },
            content.database(),
            PgRoleCredentials::with_password(
                content.runtime().user(),
                content.runtime().password(),
            ),
        )
        .with_ca_file(content.tls().ca_file());
        let keyring_cfg = PgConnectConfig::runtime(
            PgEndpoint::Tcp {
                host: keyring.host().to_owned(),
                port: keyring.port(),
            },
            keyring.database(),
            PgRoleCredentials::with_password(
                keyring.runtime().user(),
                keyring.runtime().password(),
            ),
        )
        .with_ca_file(keyring.tls().ca_file());
        let hsm_clone = hsm.clone();
        tokio::task::spawn_blocking(move || {
            umbel_store::blocking::in_blocking(|| {
                seed_signed_certification_from_configs(
                    content_cfg,
                    keyring_cfg,
                    &hsm_clone,
                    CertificationScope::Full,
                    now_ms,
                );
            });
        })
        .await
        .expect("seed signed certification");

        // Import initial store-held files via CLI operator `sources-import`.
        if !initial_files.is_empty() {
            import_files_into_store(operator_dir.path(), initial_files);
        }

        // Spawn two independent `serve --http` processes on two separate workspace directories.
        let servers = vec![
            Server::spawn(machine_a.path()),
            Server::spawn(machine_b.path()),
        ];
        let balancer = Balancer::start(&[servers[0].address, servers[1].address]).await;

        Self {
            content,
            keyring,
            hsm,
            kit,
            machine_a,
            machine_b,
            operator_dir,
            cert_pem,
            key_pem,
            config_toml,
            servers,
            balancer,
        }
    }

    /// Import additional store-held markdown files into PostgreSQL via CLI `sources-import`.
    pub fn import_files(&self, files: &[(&str, String)]) {
        import_files_into_store(self.operator_dir.path(), files);
    }

    /// A client of the balancer, trusting the kit's CA.
    pub fn client(&self) -> Client {
        Client::tls(self.balancer.address, self.kit.ca().certificate_pem(), None)
            .with_host("127.0.0.1")
    }

    /// A client of process `index` alone.
    pub fn direct(&self, index: usize) -> Client {
        Client::tls(
            self.servers[index].address,
            self.kit.ca().certificate_pem(),
            None,
        )
        .with_host("127.0.0.1")
    }

    /// A client of the kit itself.
    pub fn kit_client(&self) -> Client {
        Client::tls(self.kit.address(), self.kit.ca().certificate_pem(), None)
    }

    /// Access token via authorization code + PKCE at `as`.
    pub async fn login_token_for(&self, user: &str, client: &str, scope: &str) -> String {
        let issuer = self.kit.authorization_server();
        let code = self.authorize(issuer, user, client, scope).await;
        let reply = self
            .post_form(
                issuer,
                client,
                &[
                    ("grant_type", "authorization_code"),
                    ("code", &code.0),
                    ("redirect_uri", APP_REDIRECT),
                    ("code_verifier", &code.1.verifier),
                    ("resource", PUBLIC_URL),
                ],
            )
            .await;
        assert_eq!(reply.status, 200, "{}", reply.text);
        reply.json()["access_token"].as_str().unwrap().to_owned()
    }

    pub async fn login_token(&self, user: &str) -> String {
        self.login_token_for(user, APP, ALL_SCOPES).await
    }

    pub async fn enterprise_token(&self, user: &str, scope: &str) -> String {
        let idp = self.kit.identity_provider();
        let code = self.authorize(idp, user, APP, "openid").await;
        let reply = self
            .post_form(
                idp,
                APP,
                &[
                    ("grant_type", "authorization_code"),
                    ("code", &code.0),
                    ("redirect_uri", APP_REDIRECT),
                    ("code_verifier", &code.1.verifier),
                ],
            )
            .await;
        assert_eq!(reply.status, 200, "{}", reply.text);
        let id_token = reply.json()["id_token"].as_str().unwrap().to_owned();
        let reply = self
            .post_form(
                idp,
                APP,
                &[
                    ("grant_type", umbel_testkit_idp::TOKEN_EXCHANGE_GRANT),
                    ("requested_token_type", umbel_testkit_idp::ID_JAG_TOKEN_TYPE),
                    ("audience", self.kit.authorization_server().issuer()),
                    ("resource", PUBLIC_URL),
                    ("scope", scope),
                    ("subject_token", &id_token),
                    ("subject_token_type", umbel_testkit_idp::ID_TOKEN_TOKEN_TYPE),
                ],
            )
            .await;
        assert_eq!(reply.status, 200, "{}", reply.text);
        let assertion = reply.json()["access_token"].as_str().unwrap().to_owned();
        let reply = self
            .post_form(
                self.kit.authorization_server(),
                APP,
                &[
                    ("grant_type", umbel_testkit_idp::JWT_BEARER_GRANT),
                    ("assertion", &assertion),
                ],
            )
            .await;
        assert_eq!(reply.status, 200, "{}", reply.text);
        reply.json()["access_token"].as_str().unwrap().to_owned()
    }

    /// Log in on the person page through a specific target `client` (balancer or direct instance).
    pub async fn browser_login(
        &self,
        client: &Client,
        path: &str,
        login: ScriptedLogin,
    ) -> hosted::LoggedIn {
        let opened = client.get(path, &[]).await;
        assert_eq!(opened.status, 302, "{}", opened.text);
        let location = opened.headers["location"].to_str().unwrap().to_owned();
        let set_cookie = opened.headers["set-cookie"].to_str().unwrap().to_owned();
        let cookie = set_cookie.split(';').next().unwrap().to_owned();
        self.kit.identity_provider().script_login(login);
        let at_kit = location
            .strip_prefix(self.kit.base_url())
            .unwrap_or(&location)
            .to_owned();
        let reply = self.kit_client().get(&at_kit, &[]).await;
        assert!(reply.status == 302 || reply.status == 303, "{}", reply.text);
        let back = reply.headers["location"].to_str().unwrap().to_owned();
        assert!(back.starts_with(&format!("{ORIGIN}/")), "{back}");
        let page = client
            .get(&path_of(&back), &[("cookie", cookie.as_str())])
            .await;
        let form = hosted::form_fields(&page.text);
        hosted::LoggedIn { cookie, page, form }
    }

    /// Post `decision` (`approve` or `decline`) on the person page through `client`.
    pub async fn browser_decide(
        &self,
        client: &Client,
        path: &str,
        logged: &hosted::LoggedIn,
        decision: &str,
    ) -> Reply {
        let (login, csrf) = logged.form.clone().expect("a decision form");
        let fields = format!("login={login}&csrf={csrf}&decision={decision}");
        client
            .send(client.request(
                "POST",
                path,
                &[
                    ("content-type", "application/x-www-form-urlencoded"),
                    ("cookie", logged.cookie.as_str()),
                    ("origin", ORIGIN),
                ],
                fields,
            ))
            .await
    }

    async fn authorize(
        &self,
        issuer: &Issuer,
        user: &str,
        client: &str,
        scope: &str,
    ) -> (String, Pkce) {
        let pkce = Pkce::new();
        issuer.script_login(ScriptedLogin::user(user));
        let query = form(&[
            ("response_type", "code"),
            ("client_id", client),
            ("redirect_uri", APP_REDIRECT),
            ("scope", scope),
            ("state", "state-exit-backends"),
            ("nonce", "nonce-exit-backends"),
            ("code_challenge", &pkce.challenge),
            ("code_challenge_method", "S256"),
            ("resource", PUBLIC_URL),
        ]);
        let url = format!("{}?{query}", issuer.url(Endpoint::Authorization));
        let path = url.strip_prefix(self.kit.base_url()).unwrap().to_owned();
        let reply = self.kit_client().get(&path, &[]).await;
        assert!(
            reply.status == 302 || reply.status == 303,
            "{} {}",
            reply.status,
            reply.text
        );
        let location = reply.headers["location"].to_str().unwrap().to_owned();
        let code = query_value(&location, "code").unwrap_or_else(|| panic!("{location}"));
        (code, pkce)
    }

    async fn post_form(&self, issuer: &Issuer, client: &str, pairs: &[(&str, &str)]) -> Reply {
        let mut pairs = pairs.to_vec();
        pairs.push(("client_id", client));
        pairs.push(("client_secret", APP_SECRET));
        let url = issuer.url(Endpoint::Token);
        let path = url.strip_prefix(self.kit.base_url()).unwrap().to_owned();
        let client = self.kit_client();
        client
            .send(client.request(
                "POST",
                &path,
                &[("content-type", "application/x-www-form-urlencoded")],
                form(&pairs),
            ))
            .await
    }
}

/// Write `files` (`spaces/<space>/<collection>/<rel>.md`) into `operator_dir` and run CLI
/// `sources-import` for each `(space, collection)` touched.
pub fn import_files_into_store(operator_dir: &Path, files: &[(&str, String)]) {
    let mut collections = std::collections::BTreeSet::new();
    for (rel, text) in files {
        let full = operator_dir.join(rel);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(&full, text).unwrap();
        let parts: Vec<&str> = rel.split('/').collect();
        assert!(
            parts.len() >= 4 && parts[0] == "spaces",
            "expected spaces/<space>/<collection>/<file>: {rel}"
        );
        collections.insert((parts[1].to_owned(), parts[2].to_owned()));
    }
    for (space, collection) in collections {
        let space_arg = format!("space={space}");
        let coll_arg = format!("collection={collection}");
        // `spaces.beta` sets `readers = ["human:idp/bo"]`, while the default CLI operator is
        // `idp/ada`; run the offline `beta` import with a matching `local_id` in a staging dir.
        let (staging_guard, run_dir): (Option<TempDir>, PathBuf) = if space == "beta" {
            let tmp = tempfile::tempdir().unwrap();
            let cfg = std::fs::read_to_string(operator_dir.join("umbel.toml"))
                .unwrap()
                .replacen("local_id = \"idp/ada\"", "local_id = \"idp/bo\"", 1);
            std::fs::write(tmp.path().join("umbel.toml"), cfg).unwrap();
            // Copy `tls/`, `trust/`, and `spaces/beta/` into the staging dir.
            for sub in ["tls", "trust", "spaces/beta"] {
                let src = operator_dir.join(sub);
                if src.exists() {
                    copy_dir_all(&src, &tmp.path().join(sub));
                }
            }
            let p = tmp.path().to_path_buf();
            (Some(tmp), p)
        } else {
            (None, operator_dir.to_path_buf())
        };
        let (out, json) = run_first_party_json(
            &run_dir,
            &["call", "sources-import", &space_arg, &coll_arg],
            &[(PAGE_SECRET_ENV, PAGE_SECRET)],
        );
        drop(staging_guard);
        assert!(
            out.status.success() && json["success"] == json!(true),
            "sources-import {space}/{collection} failed: {json}\nstderr: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
}

pub fn copy_dir_all(src: &Path, dst: &Path) {
    std::fs::create_dir_all(dst).unwrap();
    for entry in std::fs::read_dir(src).unwrap() {
        let entry = entry.unwrap();
        let ty = entry.file_type().unwrap();
        let target = dst.join(entry.file_name());
        if ty.is_dir() {
            copy_dir_all(&entry.path(), &target);
        } else if ty.is_file() {
            std::fs::copy(entry.path(), &target).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = entry.metadata().unwrap().permissions().mode();
                std::fs::set_permissions(&target, std::fs::Permissions::from_mode(mode)).unwrap();
            }
        }
    }
}

/// Persistent HTTP/1.1 keep-alive TLS client for measuring sustained journaled command throughput
/// across 64 concurrent callers without paying a fresh TLS handshake per request.
pub struct KeepAliveClient {
    sender: http1::SendRequest<Full<Bytes>>,
    _driver: tokio::task::JoinHandle<()>,
}

impl KeepAliveClient {
    pub async fn connect(addr: SocketAddr, ca_pem: &str) -> Self {
        let mut roots = RootCertStore::empty();
        for cert in CertificateDer::pem_slice_iter(ca_pem.as_bytes()) {
            roots.add(cert.unwrap()).unwrap();
        }
        let provider = Arc::new(tokio_rustls::rustls::crypto::aws_lc_rs::default_provider());
        let tls_cfg = ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_root_certificates(roots)
            .with_no_client_auth();
        let connector = TlsConnector::from(Arc::new(tls_cfg));
        let tcp = TcpStream::connect(addr).await.expect("connect balancer");
        let _ = tcp.set_nodelay(true);
        let server_name = ServerName::try_from("127.0.0.1".to_owned()).unwrap();
        let tls = connector
            .connect(server_name, tcp)
            .await
            .expect("TLS handshake");
        let (sender, conn) = http1::handshake(TokioIo::new(tls))
            .await
            .expect("HTTP/1.1 handshake");
        let driver = tokio::spawn(async move {
            let _ = conn.await;
        });
        Self {
            sender,
            _driver: driver,
        }
    }

    pub async fn call_tool(&mut self, token: &str, tool: &str, arguments: Value) -> (u16, Value) {
        let body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": tool,
                "arguments": arguments,
                "_meta": hosted::meta(false),
            }
        })
        .to_string();
        let req = Request::builder()
            .method("POST")
            .uri("/mcp")
            .header("host", "127.0.0.1")
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", "2026-07-28")
            .header("mcp-method", "tools/call")
            .header("mcp-name", tool)
            .header("authorization", format!("Bearer {token}"))
            .body(Full::new(Bytes::from(body)))
            .unwrap();
        self.sender.ready().await.expect("sender ready");
        let resp = self.sender.send_request(req).await.expect("send request");
        let status = resp.status().as_u16();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let parsed = serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| json!({ "_raw": String::from_utf8_lossy(&bytes).into_owned() }));
        (status, parsed)
    }
}

/// Real PostgreSQL v3 TCP+TLS transaction-pooling proxy: listens on `127.0.0.1:0`, terminates
/// TLS using the target [`PgCluster`]'s exact server certificate and key (so `verify-full` and
/// SCRAM-SHA-256-PLUS `tls-server-end-point` channel binding succeed transparently when relaying
/// to the real cluster over TLS), and injects `DISCARD ALL` on the backend connection whenever a
/// transaction ends (`ReadyForQuery` moving from `'T'`/`'E'` back to `'I'`). Matches PgBouncer's
/// `pool_mode = transaction` reset semantics so `backends.pooling` catches it on a real
/// `instances = "shared"` `umbel-first-party serve --http` startup.
pub struct TransactionPoolingProxy {
    pub port: u16,
    _shutdown: tokio::sync::oneshot::Sender<()>,
    handle: Option<tokio::task::JoinHandle<()>>,
}

impl TransactionPoolingProxy {
    pub async fn start(cluster: &PgCluster) -> Self {
        let server_certs: Vec<CertificateDer<'static>> =
            CertificateDer::pem_file_iter(cluster.tls().server_cert_file())
                .expect("read PG server cert PEM")
                .collect::<Result<_, _>>()
                .expect("parse PG server cert DER");
        let server_key = PrivateKeyDer::from_pem_file(cluster.tls().server_key_file())
            .expect("read PG server key PEM");
        let server_cfg = ServerConfig::builder_with_provider(Arc::new(
            tokio_rustls::rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .expect("server TLS versions")
        .with_no_client_auth()
        .with_single_cert(server_certs, server_key)
        .expect("build proxy TLS server config");
        let acceptor = TlsAcceptor::from(Arc::new(server_cfg));

        let mut roots = RootCertStore::empty();
        for cert in CertificateDer::pem_file_iter(cluster.tls().ca_file()).expect("read PG CA PEM")
        {
            roots.add(cert.expect("parse PG CA cert")).unwrap();
        }
        let client_cfg = ClientConfig::builder_with_provider(Arc::new(
            tokio_rustls::rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .expect("client TLS versions")
        .with_root_certificates(roots)
        .with_no_client_auth();
        let connector = TlsConnector::from(Arc::new(client_cfg));

        let upstream_port = cluster.port();
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind pooling proxy TCP listener");
        let port = listener.local_addr().expect("proxy local addr").port();
        let (shutdown, mut shutdown_rx) = tokio::sync::oneshot::channel();
        let handle = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut shutdown_rx => break,
                    accepted = listener.accept() => {
                        let Ok((client, _)) = accepted else { break };
                        let acc = acceptor.clone();
                        let conn = connector.clone();
                        tokio::spawn(async move {
                            let _ = proxy_pg_tls_connection(client, upstream_port, acc, conn).await;
                        });
                    }
                }
            }
        });
        Self {
            port,
            _shutdown: shutdown,
            handle: Some(handle),
        }
    }
}

impl Drop for TransactionPoolingProxy {
    fn drop(&mut self) {
        if let Some(handle) = self.handle.take() {
            handle.abort();
        }
    }
}

const PG_SSL_REQUEST: [u8; 8] = [0, 0, 0, 8, 4, 210, 22, 47];

/// Forward one TLS-secured PostgreSQL v3 connection while injecting `DISCARD ALL` after every
/// committed or rolled-back transaction (`ReadyForQuery` transitioning out of `'T'`/`'E'` to `'I'`).
/// Dedicated per-direction reader tasks keep frame decoding cancellation-safe across `select!`.
async fn proxy_pg_tls_connection(
    mut client_tcp: TcpStream,
    upstream_port: u16,
    acceptor: TlsAcceptor,
    connector: TlsConnector,
) -> std::io::Result<()> {
    let _ = client_tcp.set_nodelay(true);
    // 1. Expect PostgreSQL SSLRequest from client and upgrade to TLS.
    let mut ssl_req = [0u8; 8];
    client_tcp.read_exact(&mut ssl_req).await?;
    if ssl_req != PG_SSL_REQUEST {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "expected PostgreSQL SSLRequest",
        ));
    }
    client_tcp.write_all(b"S").await?;
    let mut client = acceptor.accept(client_tcp).await?;

    // 2. Open upstream TCP+TLS connection to real PostgreSQL cluster.
    let mut backend_tcp = TcpStream::connect(("127.0.0.1", upstream_port)).await?;
    let _ = backend_tcp.set_nodelay(true);
    backend_tcp.write_all(&PG_SSL_REQUEST).await?;
    let mut resp = [0u8; 1];
    backend_tcp.read_exact(&mut resp).await?;
    if resp[0] != b'S' {
        return Err(std::io::Error::new(
            std::io::ErrorKind::ConnectionRefused,
            "upstream PostgreSQL refused TLS",
        ));
    }
    let server_name = ServerName::try_from("127.0.0.1").expect("valid IP server name");
    let mut backend = connector.connect(server_name, backend_tcp).await?;

    // 3. Forward initial startup message (length-prefixed, no type byte).
    let mut len_buf = [0u8; 4];
    client.read_exact(&mut len_buf).await?;
    let startup_len = u32::from_be_bytes(len_buf) as usize;
    if !(4..=65_536).contains(&startup_len) {
        return Ok(());
    }
    let mut startup_body = vec![0u8; startup_len - 4];
    client.read_exact(&mut startup_body).await?;
    backend.write_all(&len_buf).await?;
    backend.write_all(&startup_body).await?;

    // 4. Spawn dedicated cancellation-safe frame readers for both directions.
    let (mut c_read, mut c_write) = tokio::io::split(client);
    let (mut b_read, mut b_write) = tokio::io::split(backend);
    let (c_tx, mut c_rx) = tokio::sync::mpsc::channel::<Vec<u8>>(32);
    let (b_tx, mut b_rx) = tokio::sync::mpsc::channel::<Vec<u8>>(32);

    let c_reader = tokio::spawn(async move {
        while let Ok(Some(frame)) = read_pg_frame(&mut c_read).await {
            if c_tx.send(frame).await.is_err() {
                break;
            }
        }
    });
    let b_reader = tokio::spawn(async move {
        while let Ok(Some(frame)) = read_pg_frame(&mut b_read).await {
            if b_tx.send(frame).await.is_err() {
                break;
            }
        }
    });

    // 5. Relay startup/auth exchange until the backend emits the first `ReadyForQuery` ('Z').
    let mut in_tx = false;
    let mut handshake_done = false;
    let res: std::io::Result<()> = async {
        while !handshake_done {
            tokio::select! {
                maybe = c_rx.recv() => {
                    let Some(frame) = maybe else { return Ok(()) };
                    b_write.write_all(&frame).await?;
                }
                maybe = b_rx.recv() => {
                    let Some(frame) = maybe else { return Ok(()) };
                    if frame[0] == b'Z' && frame.len() == 6 {
                        handshake_done = true;
                    }
                    c_write.write_all(&frame).await?;
                }
            }
        }

        // 6. Post-handshake steady state: relay frames and inject `DISCARD ALL` whenever a
        //    transaction ends (status changes from 'T'/'E' back to 'I').
        loop {
            tokio::select! {
                maybe = c_rx.recv() => {
                    let Some(frame) = maybe else { return Ok(()) };
                    b_write.write_all(&frame).await?;
                }
                maybe = b_rx.recv() => {
                    let Some(frame) = maybe else { return Ok(()) };
                    if frame[0] == b'Z' && frame.len() == 6 {
                        let status = frame[5];
                        if status == b'T' || status == b'E' {
                            in_tx = true;
                            c_write.write_all(&frame).await?;
                        } else if status == b'I' && in_tx {
                            in_tx = false;
                            // Reset backend session state before telling the client we are idle,
                            // matching PgBouncer transaction-mode server_reset_query.
                            let sql = b"DISCARD ALL\0";
                            let mut q = Vec::with_capacity(5 + sql.len());
                            q.push(b'Q');
                            q.extend_from_slice(&((4 + sql.len()) as u32).to_be_bytes());
                            q.extend_from_slice(sql);
                            b_write.write_all(&q).await?;
                            // Drain backend frames until its own ReadyForQuery arrives.
                            loop {
                                let Some(reset_frame) = b_rx.recv().await else {
                                    return Ok(());
                                };
                                if reset_frame[0] == b'Z' && reset_frame.len() == 6 {
                                    break;
                                }
                            }
                            c_write.write_all(&frame).await?;
                        } else {
                            c_write.write_all(&frame).await?;
                        }
                    } else {
                        c_write.write_all(&frame).await?;
                    }
                }
            }
        }
    }
    .await;

    c_reader.abort();
    b_reader.abort();
    res
}

/// Read one PostgreSQL v3 typed message (`tag: u8`, `len: u32` inclusive of len, `body`).
async fn read_pg_frame<R: tokio::io::AsyncRead + Unpin>(
    reader: &mut R,
) -> std::io::Result<Option<Vec<u8>>> {
    let mut header = [0u8; 5];
    match reader.read_exact(&mut header).await {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_be_bytes([header[1], header[2], header[3], header[4]]) as usize;
    if !(4..=16 * 1024 * 1024).contains(&len) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("invalid PG frame length {len}"),
        ));
    }
    let mut frame = vec![0u8; 1 + len];
    frame[..5].copy_from_slice(&header);
    reader.read_exact(&mut frame[5..]).await?;
    Ok(Some(frame))
}

/// Spawn `umbel-first-party serve --http` expecting startup failure within 30s; returns combined
/// stdout + stderr and asserts non-zero exit. Drains stdout/stderr on background threads so >64 KiB
/// output can never block the child.
pub fn spawn_expect_startup_failure(dir: &Path) -> String {
    use std::io::Read as _;

    let mut cmd = Command::new(BIN);
    binary::scrub(&mut cmd);
    cmd.args(["serve", "--http", "--bind", "127.0.0.1:0"])
        .current_dir(dir)
        .env(PAGE_SECRET_ENV, PAGE_SECRET)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().expect("spawn failing umbel-first-party");
    let stdout_pipe = child.stdout.take().expect("piped stdout");
    let stderr_pipe = child.stderr.take().expect("piped stderr");
    let out_reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let mut pipe = stdout_pipe;
        let _ = pipe.read_to_end(&mut buf);
        String::from_utf8_lossy(&buf).into_owned()
    });
    let err_reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let mut pipe = stderr_pipe;
        let _ = pipe.read_to_end(&mut buf);
        String::from_utf8_lossy(&buf).into_owned()
    });
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    loop {
        if let Some(status) = child.try_wait().expect("try_wait") {
            let stdout = out_reader.join().unwrap_or_default();
            let stderr = err_reader.join().unwrap_or_default();
            assert!(
                !status.success(),
                "expected startup refusal, but server exited 0:\nstdout:\n{stdout}\nstderr:\n{stderr}"
            );
            return format!("{stdout}\n{stderr}");
        }
        if std::time::Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            let stdout = out_reader.join().unwrap_or_default();
            let stderr = err_reader.join().unwrap_or_default();
            panic!(
                "expected startup refusal within 30s, but server stayed running:\nstdout:\n{stdout}\nstderr:\n{stderr}"
            );
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}
