//! Release binary loaders (`umbel-first-party` with `component` and `mounted` enabled, D262;
//! phase 7 specification sections 2.1 and 9.5):
//!
//! - `umbel-first-party` loads a WebAssembly component (`hello`) and calls `hello-greet`.
//! - `umbel-first-party` loads an HTTP mount in local (`none`) and hosted (`oauth`, `gateway`)
//!   modes and calls its mounted tool.
//! - `umbel-first-party` loads a stdio mount in mode `none` and refuses it at load with
//!   `PLUGIN_MOUNT_UNSANDBOXED` in modes `oauth` and `gateway`.

use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock, mpsc};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use umbel_testkit_idp::TestIdp;

use crate::support::binary::{BIN, run_in, scrub};

/// Maximum wall time allowed for a single `umbel-first-party` CLI invocation in these loader tests.
const RUN_TIMEOUT: Duration = Duration::from_secs(30);
/// Maximum wall time allowed for stdout/stderr reader threads to observe EOF after the child exits.
const PIPE_DRAIN_TIMEOUT: Duration = Duration::from_secs(5);
/// Maximum wall time allowed for `ChildGuard::drop` to reap a killed background HTTP server.
const KILL_REAP_TIMEOUT: Duration = Duration::from_secs(5);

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
        let deadline = Instant::now() + KILL_REAP_TIMEOUT;
        while Instant::now() < deadline {
            match self.0.try_wait() {
                Ok(Some(_)) | Err(_) => return,
                Ok(None) => std::thread::sleep(Duration::from_millis(10)),
            }
        }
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

struct PipeCapture {
    bytes: Arc<Mutex<Vec<u8>>>,
    eof: mpsc::Receiver<()>,
}

impl PipeCapture {
    fn spawn<R: Read + Send + 'static>(mut reader: R) -> Self {
        let bytes = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&bytes);
        let (tx, eof) = mpsc::channel();
        std::thread::spawn(move || {
            let mut chunk = [0u8; 4096];
            loop {
                match reader.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        sink.lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                            .extend_from_slice(&chunk[..n]);
                    }
                }
            }
            let _ = tx.send(());
        });
        Self { bytes, eof }
    }

    fn snapshot(&self) -> Vec<u8> {
        self.bytes
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }
}

fn preview_tail(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    let lines: Vec<&str> = text.lines().collect();
    let tail = &lines[lines.len().saturating_sub(40)..];
    tail.join("\n")
}

/// Run `umbel-first-party` for one named test phase with bounded process-exit and post-exit
/// stdout/stderr pipe-drain deadlines so a hang fails fast with phase diagnostics instead of
/// idling until the CI job timeout (#5134).
#[track_caller]
fn run_json_phase(
    phase: &str,
    ws: &Path,
    args: &[&str],
    env: &[(&str, &str)],
    timeout: Duration,
) -> (i32, Value, Duration) {
    let started = Instant::now();
    let mut cmd = Command::new(BIN);
    scrub(&mut cmd);
    for (k, v) in env {
        cmd.env(k, v);
    }
    let child = cmd
        .arg("--workspace")
        .arg(ws)
        .args(args)
        .current_dir(ws)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap_or_else(|e| panic!("phase `{phase}` [spawn] failed for {args:?}: {e}"));
    let pid = child.id();
    let mut guard = ChildGuard(child);
    let stdout_pipe = PipeCapture::spawn(guard.0.stdout.take().unwrap());
    let stderr_pipe = PipeCapture::spawn(guard.0.stderr.take().unwrap());

    let wait_deadline = started + timeout;
    let status = loop {
        match guard.0.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= wait_deadline {
                    let elapsed = started.elapsed();
                    let _ = guard.0.kill();
                    let reap_deadline = Instant::now() + KILL_REAP_TIMEOUT;
                    let killed_status = loop {
                        match guard.0.try_wait() {
                            Ok(Some(s)) => break Some(s),
                            Ok(None) if Instant::now() < reap_deadline => {
                                std::thread::sleep(Duration::from_millis(10));
                            }
                            _ => break None,
                        }
                    };
                    let _ = stdout_pipe.eof.recv_timeout(Duration::from_millis(500));
                    let _ = stderr_pipe.eof.recv_timeout(Duration::from_millis(500));
                    let stdout_bytes = stdout_pipe.snapshot();
                    let stderr_bytes = stderr_pipe.snapshot();
                    panic!(
                        "phase `{phase}` timed out in [wait-exit] after {elapsed:?} (limit {timeout:?}) \
                         for pid {pid}, args {args:?}, after-kill status {killed_status:?}\n\
                         stdout tail:\n{}\nstderr tail:\n{}",
                        preview_tail(&stdout_bytes),
                        preview_tail(&stderr_bytes),
                    );
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(e) => panic!(
                "phase `{phase}` [wait-exit] failed for pid {pid}, args {args:?} after {:?}: {e}",
                started.elapsed()
            ),
        }
    };

    let drain_started = Instant::now();
    if let Err(e) = stdout_pipe.eof.recv_timeout(PIPE_DRAIN_TIMEOUT) {
        let _ = stderr_pipe.eof.recv_timeout(Duration::from_millis(250));
        let stdout_bytes = stdout_pipe.snapshot();
        let stderr_bytes = stderr_pipe.snapshot();
        panic!(
            "phase `{phase}` timed out in [drain-pipes/stdout] after {:?} (limit {PIPE_DRAIN_TIMEOUT:?}; \
             process pid {pid} already exited with {status} in {:?}, args {args:?}): {e}\n\
             stdout tail ({} bytes):\n{}\nstderr tail ({} bytes):\n{}",
            drain_started.elapsed(),
            started.elapsed(),
            stdout_bytes.len(),
            preview_tail(&stdout_bytes),
            stderr_bytes.len(),
            preview_tail(&stderr_bytes),
        );
    }
    let stderr_remaining = PIPE_DRAIN_TIMEOUT.saturating_sub(drain_started.elapsed());
    if let Err(e) = stderr_pipe
        .eof
        .recv_timeout(stderr_remaining.max(Duration::from_millis(100)))
    {
        let stdout_bytes = stdout_pipe.snapshot();
        let stderr_bytes = stderr_pipe.snapshot();
        panic!(
            "phase `{phase}` timed out in [drain-pipes/stderr] after {:?} (limit {PIPE_DRAIN_TIMEOUT:?}; \
             process pid {pid} already exited with {status} in {:?}, args {args:?}): {e}\n\
             stdout tail ({} bytes):\n{}\nstderr tail ({} bytes):\n{}",
            drain_started.elapsed(),
            started.elapsed(),
            stdout_bytes.len(),
            preview_tail(&stdout_bytes),
            stderr_bytes.len(),
            preview_tail(&stderr_bytes),
        );
    }

    let stdout_bytes = stdout_pipe.snapshot();
    let stderr_bytes = stderr_pipe.snapshot();
    let elapsed = started.elapsed();
    let code = status.code().unwrap_or(-1);
    let body: Value = serde_json::from_slice(&stdout_bytes).unwrap_or_else(|e| {
        panic!(
            "phase `{phase}` [parse-json] failed ({e}) after {elapsed:?} (exit {code}, args {args:?}):\n\
             stdout={}\nstderr={}",
            String::from_utf8_lossy(&stdout_bytes),
            String::from_utf8_lossy(&stderr_bytes),
        )
    });
    (code, body, elapsed)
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

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

/// Compile the portable pure-`std` fake stdio MCP server once per source revision so stdio mount
/// tests isolate mount startup, teardown, and pipe drains without spawning a second full
/// `umbel-first-party serve --stdio` server or triggering a Cargo rebuild (#5134).
///
/// The compiled executable is cached under `CARGO_TARGET_TMPDIR` keyed by a hash of `fake_stdio.rs`
/// and written via a temporary path plus atomic rename, so repeated runs and multi-process test
/// runners (such as `nextest`) reuse one binary without leaving per-PID executables behind.
fn fake_stdio_bin() -> &'static Path {
    static PATH: OnceLock<PathBuf> = OnceLock::new();
    PATH.get_or_init(|| {
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/support/fake_stdio.rs");
        let source_bytes = std::fs::read(&source)
            .unwrap_or_else(|e| panic!("failed to read {}: {e}", source.display()));
        let hash = fnv1a_64(&source_bytes);
        let tmp_dir = Path::new(env!("CARGO_TARGET_TMPDIR"));
        std::fs::create_dir_all(tmp_dir).unwrap();
        let ext = if cfg!(windows) { ".exe" } else { "" };
        let out_path = tmp_dir.join(format!("fake-stdio-{hash:016x}{ext}"));
        if out_path.is_file() {
            return out_path;
        }
        let stage_path = tmp_dir.join(format!(
            "fake-stdio-{hash:016x}.{}.stage{ext}",
            std::process::id()
        ));
        let rustc = std::env::var_os("RUSTC")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                let beside = Path::new(env!("CARGO")).with_file_name(if cfg!(windows) {
                    "rustc.exe"
                } else {
                    "rustc"
                });
                beside.is_file().then_some(beside)
            })
            .unwrap_or_else(|| PathBuf::from("rustc"));
        let output = Command::new(&rustc)
            .args(["--edition", "2024"])
            .arg(&source)
            .arg("-o")
            .arg(&stage_path)
            .output()
            .unwrap_or_else(|e| {
                panic!(
                    "failed to invoke rustc (`{}`) for {}: {e}",
                    rustc.display(),
                    source.display()
                )
            });
        assert!(
            output.status.success(),
            "compiling fake stdio server failed:\nstdout: {}\nstderr: {}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr),
        );
        if std::fs::rename(&stage_path, &out_path).is_err() {
            // Another concurrent test process won the race to populate `out_path`.
            let _ = std::fs::remove_file(&stage_path);
            assert!(
                out_path.is_file(),
                "failed to stage fake stdio server at {}",
                out_path.display()
            );
        }
        out_path
    })
}

fn install_fake_stdio_mount(ws: &Path) {
    let dir = ws.join("plugins/child");
    let bin_dir = dir.join("bin");
    std::fs::create_dir_all(&bin_dir).unwrap();
    let bin_name = if cfg!(windows) {
        "fake-stdio.exe"
    } else {
        "fake-stdio"
    };
    let dest = bin_dir.join(bin_name);
    let src = fake_stdio_bin();
    if std::fs::hard_link(src, &dest).is_err() {
        std::fs::copy(src, &dest).unwrap();
    }
    std::fs::write(
        dir.join("umbel-plugin.toml"),
        format!(
            r#"manifest_version = 9
protocol = 1

[plugin]
id = "child"
title = "Child Stdio"
version = "0.1.0"
description = "Portable fake mounted stdio test server."
kind = "mounted"
domains = ["child"]

[mount]
prefix = "child"
transport = "stdio"
command = ["bin/{bin_name}"]
"#
        ),
    )
    .unwrap();
}

#[cfg(windows)]
fn process_alive(pid: u64) -> bool {
    Command::new("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
        .output()
        .is_ok_and(|output| String::from_utf8_lossy(&output.stdout).contains(&format!("\"{pid}\"")))
}

#[cfg(not(windows))]
fn process_alive(pid: u64) -> bool {
    Command::new("ps")
        .args(["-o", "stat=", "-p", &pid.to_string()])
        .output()
        .is_ok_and(|output| {
            let state = String::from_utf8_lossy(&output.stdout);
            let state = state.trim();
            !state.is_empty() && !state.starts_with('Z')
        })
}

fn kill_pid_best_effort(pid: u64) {
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/F", "/PID", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("kill")
            .args(["-9", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

/// Ensures a regression assertion failure never leaves a sleeping fake child behind.
/// Call [`Self::disarm`] as soon as the child is confirmed dead so PID reuse cannot hit an
/// unrelated process later in the test (#5134).
struct KillPidOnDrop(Option<u64>);

impl KillPidOnDrop {
    fn disarm(&mut self) {
        self.0 = None;
    }
}

impl Drop for KillPidOnDrop {
    fn drop(&mut self) {
        if let Some(pid) = self.0.take()
            && process_alive(pid)
        {
            kill_pid_best_effort(pid);
        }
    }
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

    // Target workspace served exclusively by the child HTTP server; the stdio mount uses the
    // portable fake stdio server so this test isolates loader behaviour from `serve --stdio` (#5134).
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
    install_fake_stdio_mount(&local_ws);

    let env = [("UMBEL_TEST_MOUNT_TOKEN", server.token.as_str())];
    let (code, http_res, _) = run_json_phase(
        "local-http-call",
        &local_ws,
        &["ext", "workspace-show"],
        &env,
        RUN_TIMEOUT,
    );
    assert_eq!(code, 0, "http mount call failed: {http_res}");
    assert_eq!(http_res["success"], true, "{http_res}");
    assert_eq!(http_res["data"]["name"], "mounted-target", "{http_res}");

    let (code, stdio_res, _) = run_json_phase(
        "local-stdio-call",
        &local_ws,
        &["child", "workspace-show"],
        &env,
        RUN_TIMEOUT,
    );
    assert_eq!(code, 0, "stdio mount call failed: {stdio_res}");
    assert_eq!(stdio_res["success"], true, "{stdio_res}");
    assert_eq!(stdio_res["data"]["name"], "mounted-target", "{stdio_res}");

    // 2. Hosted modes (`oauth` and `gateway`): stdio mount refused with PLUGIN_MOUNT_UNSANDBOXED;
    //    HTTP mount still loads cleanly.
    let kit = tokio::time::timeout(Duration::from_secs(30), TestIdp::start())
        .await
        .expect("phase `start-test-idp` timed out after 30s")
        .unwrap();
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
        install_fake_stdio_mount(&stdio_ws);

        let refuse_phase = format!("{mode}-stdio-refuse");
        let (code, refused, _) = run_json_phase(
            &refuse_phase,
            &stdio_ws,
            &["workspace", "show"],
            &[],
            RUN_TIMEOUT,
        );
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

        let show_phase = format!("{mode}-http-show");
        let (code, shown, _) = run_json_phase(
            &show_phase,
            &http_ws,
            &["plugin", "show", "plugin=ext"],
            &env,
            RUN_TIMEOUT,
        );
        assert_eq!(code, 0, "{mode} http mount failed: {shown}");
        assert_eq!(
            shown["data"]["instance"]["status"], "loaded",
            "{mode}: {shown}"
        );
        let call_phase = format!("{mode}-http-call");
        let (code, called, _) = run_json_phase(
            &call_phase,
            &http_ws,
            &["ext", "workspace-show"],
            &env,
            RUN_TIMEOUT,
        );
        assert_eq!(code, 0, "{mode} http mount call failed: {called}");
        assert_eq!(called["success"], true, "{mode}: {called}");
        assert_eq!(called["data"]["name"], "mounted-target", "{mode}: {called}");
    }
}

/// Bounded regression isolating mounted stdio startup, teardown, and stdout/stderr drains using
/// the portable fake stdio server (#5134).
#[test]
fn first_party_stdio_mount_startup_teardown_and_drains_are_bounded() {
    let tmp = tempfile::tempdir().unwrap();

    // 1. Teardown + stderr drains with an EOF-ignoring child: even when the child stays alive for
    //    15 seconds after stdin closes, `umbel-first-party` must kill it synchronously before
    //    exiting so no orphan outlives the CLI process or holds pipes open.
    let eof_ws = tmp.path().join("eof-hold-ws");
    std::fs::create_dir_all(&eof_ws).unwrap();
    std::fs::write(
        eof_ws.join("umbel.toml"),
        r#"config_version = 10

[plugins]
enabled = ["child"]

[plugins.child]
source = "plugins/child"

[plugins.child.env]
FAKE_STDIO_STDERR_ON_START = "8192"
FAKE_STDIO_STDERR_ON_CALL = "4096"
FAKE_STDIO_HOLD_AFTER_EOF_MS = "15000"
"#,
    )
    .unwrap();
    install_fake_stdio_mount(&eof_ws);

    let (code, res, elapsed) = run_json_phase(
        "stdio-eof-hold-call",
        &eof_ws,
        &["child", "pid"],
        &[],
        Duration::from_secs(12),
    );
    assert_eq!(code, 0, "eof-hold call failed: {res}");
    assert_eq!(res["success"], true, "{res}");
    let child_pid = res["data"]["pid"]
        .as_u64()
        .unwrap_or_else(|| panic!("missing pid in {res}"));
    let mut cleanup_eof = KillPidOnDrop(Some(child_pid));
    assert!(
        elapsed < Duration::from_secs(10),
        "phase `stdio-eof-hold-call` waited on EOF-ignoring child ({elapsed:?})"
    );
    assert!(
        !process_alive(child_pid),
        "phase `stdio-eof-hold-call` teardown leaked EOF-ignoring stdio child pid {child_pid} after CLI exit"
    );
    cleanup_eof.disarm();

    // 2. Startup timeout during `tools/list` (after `serve_with_lifecycle` spawned the client task):
    //    `connect_timeout_ms` must fail fast and synchronously kill the stalled stdio child.
    let timeout_ws = tmp.path().join("list-timeout-ws");
    std::fs::create_dir_all(&timeout_ws).unwrap();
    let pid_file = tmp.path().join("list-timeout.pid");
    let pid_file_toml = toml::Value::String(pid_file.display().to_string()).to_string();
    std::fs::write(
        timeout_ws.join("umbel.toml"),
        format!(
            r#"config_version = 10

[plugins]
enabled = ["child"]

[plugins.child]
source = "plugins/child"
connect_timeout_ms = 2000

[plugins.child.env]
FAKE_STDIO_PID_FILE = {pid_file_toml}
FAKE_STDIO_DELAY_LIST_MS = "15000"
FAKE_STDIO_HOLD_AFTER_EOF_MS = "15000"
"#
        ),
    )
    .unwrap();
    install_fake_stdio_mount(&timeout_ws);

    let (code, timed_out, elapsed) = run_json_phase(
        "stdio-list-timeout",
        &timeout_ws,
        &["workspace", "show"],
        &[],
        Duration::from_secs(12),
    );
    assert_eq!(
        code, 1,
        "expected load failure on tools/list timeout: {timed_out}"
    );
    assert_eq!(
        timed_out["error"]["code"], "PLUGIN_LOAD_FAILED",
        "{timed_out}"
    );
    assert!(
        timed_out["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("connect_timeout_ms"),
        "{timed_out}"
    );
    assert!(
        elapsed < Duration::from_secs(10),
        "phase `stdio-list-timeout` did not fail within bounded time ({elapsed:?})"
    );
    let stalled_pid: u64 = std::fs::read_to_string(&pid_file)
        .expect("fake child wrote its pid before tools/list delay")
        .trim()
        .parse()
        .expect("valid child pid");
    let mut cleanup_timeout = KillPidOnDrop(Some(stalled_pid));
    assert!(
        !process_alive(stalled_pid),
        "phase `stdio-list-timeout` leaked stalled stdio child pid {stalled_pid} after connect_timeout_ms"
    );
    cleanup_timeout.disarm();

    // 3. Startup failure + stderr burst drain: completes cleanly and surfaces exit code + tail.
    let crash_ws = tmp.path().join("start-crash-ws");
    std::fs::create_dir_all(&crash_ws).unwrap();
    std::fs::write(
        crash_ws.join("umbel.toml"),
        r#"config_version = 10

[plugins]
enabled = ["child"]

[plugins.child]
source = "plugins/child"

[plugins.child.env]
FAKE_STDIO_STDERR_ON_START = "4096"
FAKE_STDIO_EXIT_ON_START = "7"
"#,
    )
    .unwrap();
    install_fake_stdio_mount(&crash_ws);

    let (code, crashed, _) = run_json_phase(
        "stdio-start-exit-drain",
        &crash_ws,
        &["workspace", "show"],
        &[],
        Duration::from_secs(12),
    );
    assert_eq!(code, 1, "expected startup crash failure: {crashed}");
    assert_eq!(crashed["error"]["code"], "PLUGIN_LOAD_FAILED", "{crashed}");
    let msg = crashed["error"]["message"].as_str().unwrap_or("");
    assert!(msg.contains("exited with code 7"), "{crashed}");
    assert!(msg.contains("FAKE_STDIO_START_STDERR_END"), "{crashed}");
}
