//! Release binary loaders (`umbel-first-party` with `component` and `mounted` enabled, D262;
//! phase 7 specification sections 2.1 and 9.5):
//!
//! - `umbel-first-party` loads a WebAssembly component (`hello`) and calls `hello-greet`.
//! - `umbel-first-party` loads an HTTP mount in local (`none`) and hosted (`oauth`, `gateway`)
//!   modes and calls its mounted tool.
//! - `umbel-first-party` loads a stdio mount in mode `none` and refuses it at load with
//!   `PLUGIN_MOUNT_UNSANDBOXED` in modes `oauth` and `gateway`.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{OnceLock, mpsc};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use umbel_testkit_idp::TestIdp;

use crate::support::binary::{BIN, run_in, scrub};

fn copy_tree(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap().flatten() {
        let target = to.join(entry.file_name());
        if entry.path().is_dir() {
            copy_tree(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), &target).unwrap();
        }
    }
}

fn hello_component_wasm() -> &'static Path {
    static PATH: OnceLock<PathBuf> = OnceLock::new();
    PATH.get_or_init(|| {
        let relative = Path::new("wasm32-wasip2/release/umbel_plugin_hello.wasm");
        let umbel_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        // Always run an incremental cargo build once per test process so cached artifacts in
        // local `target/` or CI's `Swatinem/rust-cache` never serve stale component bytes.
        let output = Command::new(env!("CARGO"))
            .current_dir(&umbel_root)
            .args([
                "build",
                "--locked",
                "--release",
                "--target",
                "wasm32-wasip2",
                "-p",
                "umbel-plugin-hello",
                "--features",
                "umbel-plugin-hello/component",
            ])
            .output()
            .expect("invoke cargo build for umbel-plugin-hello wasm32-wasip2");
        assert!(
            output.status.success(),
            "building umbel-plugin-hello component failed:\nstdout: {}\nstderr: {}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );

        let mut candidates = Vec::new();
        if let Some(dir) = std::env::var_os("CARGO_TARGET_DIR").filter(|v| !v.is_empty()) {
            candidates.push(PathBuf::from(dir));
        }
        if let Some(dir) = option_env!("CARGO_TARGET_DIR").filter(|v| !v.is_empty()) {
            candidates.push(PathBuf::from(dir));
        }
        if let Some(dir) = Path::new(env!("CARGO_TARGET_TMPDIR")).parent() {
            candidates.push(dir.to_path_buf());
        }
        candidates.push(umbel_root.join("target"));

        for dir in &candidates {
            let candidate = dir.join(relative);
            if candidate.is_file() {
                return candidate;
            }
        }
        panic!(
            "umbel_plugin_hello.wasm not found after build (searched {:?})",
            candidates
        );
    })
}

fn install_hello_component(ws: &Path) {
    let hello_crate = Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugins/hello");
    let dest = ws.join("plugins/hello");
    std::fs::create_dir_all(&dest).unwrap();
    let manifest = std::fs::read_to_string(hello_crate.join("manifests/component.toml")).unwrap();
    std::fs::write(dest.join("umbel-plugin.toml"), manifest).unwrap();
    std::fs::copy(hello_component_wasm(), dest.join("hello.wasm")).unwrap();
    for tree in ["packs", "skills", "schemas"] {
        copy_tree(&hello_crate.join(tree), &dest.join(tree));
    }
}

struct ChildGuard(Child);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

struct ChildHttpServer {
    _child: ChildGuard,
    url: String,
    token: String,
}

impl ChildHttpServer {
    fn start(ws: &Path) -> Self {
        let mut cmd = Command::new(BIN);
        scrub(&mut cmd);
        let child = cmd
            .arg("--workspace")
            .arg(ws)
            .args(["serve", "--http", "--bind", "127.0.0.1:0", "--print-token"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn child HTTP MCP server");
        // Guard the child immediately so any panic during readiness startup still terminates it.
        let mut guard = ChildGuard(child);
        let stdout = guard.0.stdout.take().unwrap();
        let stderr = guard.0.stderr.take().unwrap();

        let (err_tx, err_rx) = mpsc::channel::<String>();
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                let _ = err_tx.send(line);
            }
        });
        let (out_tx, out_rx) = mpsc::channel::<String>();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                let _ = out_tx.send(line);
            }
        });

        let deadline = Instant::now() + Duration::from_secs(30);
        let mut seen_stderr = Vec::new();
        let url = loop {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                panic!(
                    "timed out waiting for child HTTP server listening URL; stderr: {seen_stderr:?}"
                );
            };
            match err_rx.recv_timeout(remaining) {
                Ok(line) => {
                    if let Some(found) = line
                        .split_whitespace()
                        .find(|word| word.starts_with("http://"))
                    {
                        break found.to_owned();
                    }
                    seen_stderr.push(line);
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    panic!(
                        "timed out waiting for child HTTP server listening URL; stderr: {seen_stderr:?}"
                    );
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    panic!(
                        "child HTTP server exited before printing listening URL; stderr: {seen_stderr:?}"
                    );
                }
            }
        };
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .unwrap_or_default();
        let token = out_rx
            .recv_timeout(remaining)
            .unwrap_or_else(|e| {
                panic!(
                    "failed to read child HTTP server bearer token ({e}); stderr: {seen_stderr:?}"
                )
            })
            .trim()
            .to_owned();
        assert!(!token.is_empty(), "empty bearer token");
        // Keep draining both receivers in background threads so logging never triggers SIGPIPE.
        std::thread::spawn(move || while err_rx.recv().is_ok() {});
        std::thread::spawn(move || while out_rx.recv().is_ok() {});
        Self {
            _child: guard,
            url,
            token,
        }
    }
}

fn run_json(ws: &Path, args: &[&str], env: &[(&str, &str)]) -> (i32, Value) {
    let mut cmd = Command::new(BIN);
    scrub(&mut cmd);
    for (k, v) in env {
        cmd.env(k, v);
    }
    let output = cmd
        .arg("--workspace")
        .arg(ws)
        .args(args)
        .current_dir(ws)
        .stdin(Stdio::null())
        .output()
        .unwrap();
    let code = output.status.code().unwrap_or(-1);
    let body: Value = serde_json::from_slice(&output.stdout).unwrap_or_else(|e| {
        panic!(
            "stdout not JSON ({e}): stdout={} stderr={}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        )
    });
    (code, body)
}

fn write_tls(dir: &Path, kit: &TestIdp) {
    let tls = dir.join("tls");
    std::fs::create_dir_all(&tls).unwrap();
    let server = kit.ca().server_certificate(&["127.0.0.1"]).unwrap();
    std::fs::write(tls.join("cert.pem"), server.certificate_pem()).unwrap();
    std::fs::write(tls.join("key.pem"), server.private_key_pem()).unwrap();
    std::fs::write(tls.join("client-ca.pem"), kit.ca().certificate_pem()).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for (path, mode) in [
            (tls.clone(), 0o700),
            (tls.join("cert.pem"), 0o644),
            (tls.join("key.pem"), 0o600),
            (tls.join("client-ca.pem"), 0o644),
        ] {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
        }
    }
}

fn write_gateway_keys(dir: &Path, kit: &TestIdp) {
    let mut jwks = kit.gateway().jwks();
    for key in jwks["keys"].as_array_mut().unwrap() {
        let alg = match (key["kty"].as_str(), key["crv"].as_str()) {
            (Some("RSA"), _) => "RS256",
            (Some("EC"), Some("P-256")) => "ES256",
            (Some("EC"), Some("P-384")) => "ES384",
            (Some("OKP"), _) => "EdDSA",
            other => panic!("unexpected kit key {other:?}"),
        };
        key["alg"] = json!(alg);
    }
    let gw_dir = dir.join("gateway");
    std::fs::create_dir_all(&gw_dir).unwrap();
    let keys_path = gw_dir.join("jwks.json");
    std::fs::write(&keys_path, jwks.to_string()).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&gw_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::set_permissions(&keys_path, std::fs::Permissions::from_mode(0o644)).unwrap();
    }
}

fn oauth_toml(kit: &TestIdp, plugins_section: &str) -> String {
    format!(
        r#"config_version = 10

[principal]
local_id = "corp/ada"

[http]
public_url = "https://127.0.0.1/mcp"
allowed_hosts = ["127.0.0.1"]

[http.tls]
cert = "tls/cert.pem"
key = "tls/key.pem"
client_auth = "none"

[auth]
mode = "oauth"

[auth.namespaces.corp]
person = {{ issuer = "idp", client_id = "umbel-person-page", client_secret_env = "UMBEL_TEST_PERSON_SECRET", acr_values = ["phr"], uv_amr = ["pin"] }}

[auth.issuers.idp]
issuer = "{idp}"
namespace = "corp"
access_tokens = false

[auth.issuers.as]
issuer = "{issuer}"
namespace = "corp"
algorithms = ["ES256", "RS256"]

{plugins_section}
"#,
        idp = kit.identity_provider().issuer(),
        issuer = kit.authorization_server().issuer(),
    )
}

fn gateway_toml(kit: &TestIdp, plugins_section: &str) -> String {
    format!(
        r#"config_version = 10

[principal]
local_id = "corp/ada"

[http]
public_url = "https://127.0.0.1/mcp"
allowed_hosts = ["127.0.0.1"]

[auth]
mode = "gateway"

[auth.namespaces.corp]

[auth.gateway]
alias = "edge"
namespace = "corp"
issuer = "{issuer}"
keys = "gateway/jwks.json"
max_scopes = ["umbel:read", "umbel:write"]

[spaces.main]

{plugins_section}
"#,
        issuer = kit.gateway().issuer(),
    )
}

fn install_http_mount(ws: &Path) {
    let dir = ws.join("plugins/ext");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("umbel-plugin.toml"),
        r#"manifest_version = 9
protocol = 1

[plugin]
id = "ext"
title = "External HTTP"
version = "0.1.0"
description = "Mounted HTTP test server."
kind = "mounted"
domains = ["ext"]

[mount]
prefix = "ext"
transport = "http"
bearer = "required"
"#,
    )
    .unwrap();
}

fn install_stdio_mount(ws: &Path, child_ws: &Path) {
    let dir = ws.join("plugins/child");
    let bin_dir = dir.join("bin");
    std::fs::create_dir_all(&bin_dir).unwrap();
    let bin_name = if cfg!(windows) {
        "umbel-child.exe"
    } else {
        "umbel-child"
    };
    let dest = bin_dir.join(bin_name);
    if std::fs::hard_link(BIN, &dest).is_err() {
        std::fs::copy(BIN, &dest).unwrap();
    }
    let child_ws_toml = toml::Value::String(child_ws.display().to_string()).to_string();
    std::fs::write(
        dir.join("umbel-plugin.toml"),
        format!(
            r#"manifest_version = 9
protocol = 1

[plugin]
id = "child"
title = "Child Stdio"
version = "0.1.0"
description = "Mounted stdio test server."
kind = "mounted"
domains = ["child"]

[mount]
prefix = "child"
transport = "stdio"
command = ["bin/{bin_name}", "--workspace", {child_ws_toml}, "serve", "--stdio"]
"#
        ),
    )
    .unwrap();
}

#[test]
fn first_party_loads_component_plugin() {
    let tmp = tempfile::tempdir().unwrap();
    let ws = tmp.path();
    std::fs::write(
        ws.join("umbel.toml"),
        r#"config_version = 10

[plugins]
enabled = ["hello"]

[plugins.hello]
source = "plugins/hello"
"#,
    )
    .unwrap();
    install_hello_component(ws);

    let (code, stdout) = run_in(ws, &["hello", "greet", "name=Ada"]);
    assert_eq!(code, 0, "stdout: {}", String::from_utf8_lossy(&stdout));
    let body: Value = serde_json::from_slice(&stdout).unwrap();
    assert_eq!(body["success"], true, "{body}");
    assert_eq!(body["data"]["greeting"], "Hello, Ada!", "{body}");
}

#[tokio::test]
async fn first_party_loads_http_and_stdio_mounts_and_refuses_hosted_stdio() {
    let tmp = tempfile::tempdir().unwrap();

    // A tiny target workspace served by a real child umbel-first-party process over HTTP and stdio.
    let child_ws = tmp.path().join("child-ws");
    std::fs::create_dir_all(&child_ws).unwrap();
    std::fs::write(
        child_ws.join("umbel.toml"),
        "config_version = 10\nname = \"mounted-target\"\n",
    )
    .unwrap();

    let server = ChildHttpServer::start(&child_ws);

    // 1. Mode `none`: both HTTP mount and stdio mount load and answer commands.
    let local_ws = tmp.path().join("local-ws");
    std::fs::create_dir_all(&local_ws).unwrap();
    let local_cfg = format!(
        r#"config_version = 10

[plugins]
enabled = ["ext", "child"]

[plugins.ext]
source = "plugins/ext"
url = "{url}"
bearer_env = "UMBEL_TEST_MOUNT_TOKEN"
required = true

[plugins.child]
source = "plugins/child"
"#,
        url = server.url
    );
    std::fs::write(local_ws.join("umbel.toml"), local_cfg).unwrap();
    install_http_mount(&local_ws);
    install_stdio_mount(&local_ws, &child_ws);

    let env = [("UMBEL_TEST_MOUNT_TOKEN", server.token.as_str())];
    let (code, http_res) = run_json(&local_ws, &["ext", "workspace-show"], &env);
    assert_eq!(code, 0, "http mount call failed: {http_res}");
    assert_eq!(http_res["success"], true, "{http_res}");
    assert_eq!(http_res["data"]["name"], "mounted-target", "{http_res}");

    let (code, stdio_res) = run_json(&local_ws, &["child", "workspace-show"], &env);
    assert_eq!(code, 0, "stdio mount call failed: {stdio_res}");
    assert_eq!(stdio_res["success"], true, "{stdio_res}");
    assert_eq!(stdio_res["data"]["name"], "mounted-target", "{stdio_res}");

    // 2. Hosted modes (`oauth` and `gateway`): stdio mount refused with PLUGIN_MOUNT_UNSANDBOXED;
    //    HTTP mount still loads cleanly.
    let kit = TestIdp::start().await.unwrap();
    let stdio_plugins =
        "[plugins]\nenabled = [\"child\"]\n\n[plugins.child]\nsource = \"plugins/child\"\n";
    let http_plugins = format!(
        "[plugins]\nenabled = [\"ext\"]\n\n[plugins.ext]\nsource = \"plugins/ext\"\nurl = \"{}\"\nbearer_env = \"UMBEL_TEST_MOUNT_TOKEN\"\nrequired = true\n",
        server.url
    );

    for mode in ["oauth", "gateway"] {
        let stdio_ws = tmp.path().join(format!("{mode}-stdio"));
        std::fs::create_dir_all(&stdio_ws).unwrap();
        let toml_text = if mode == "oauth" {
            write_tls(&stdio_ws, &kit);
            oauth_toml(&kit, stdio_plugins)
        } else {
            write_gateway_keys(&stdio_ws, &kit);
            gateway_toml(&kit, stdio_plugins)
        };
        std::fs::write(stdio_ws.join("umbel.toml"), toml_text).unwrap();
        install_stdio_mount(&stdio_ws, &child_ws);

        let (code, refused) = run_json(&stdio_ws, &["workspace", "show"], &[]);
        assert_eq!(code, 1, "{mode}: {refused}");
        assert_eq!(
            refused["error"]["code"], "PLUGIN_MOUNT_UNSANDBOXED",
            "{mode}: {refused}"
        );

        let http_ws = tmp.path().join(format!("{mode}-http"));
        std::fs::create_dir_all(&http_ws).unwrap();
        let toml_text = if mode == "oauth" {
            write_tls(&http_ws, &kit);
            oauth_toml(&kit, &http_plugins)
        } else {
            write_gateway_keys(&http_ws, &kit);
            gateway_toml(&kit, &http_plugins)
        };
        std::fs::write(http_ws.join("umbel.toml"), toml_text).unwrap();
        install_http_mount(&http_ws);

        let (code, shown) = run_json(&http_ws, &["plugin", "show", "plugin=ext"], &env);
        assert_eq!(code, 0, "{mode} http mount failed: {shown}");
        assert_eq!(
            shown["data"]["instance"]["status"], "loaded",
            "{mode}: {shown}"
        );
        let (code, called) = run_json(&http_ws, &["ext", "workspace-show"], &env);
        assert_eq!(code, 0, "{mode} http mount call failed: {called}");
        assert_eq!(called["success"], true, "{mode}: {called}");
        assert_eq!(called["data"]["name"], "mounted-target", "{mode}: {called}");
    }
}
