//! One host, many callers (M1 step 10, #2922): the binary's command line sends each call to the
//! running server, whose records and journal it reaches as the server's MCP caller; callers at
//! once see one host; with no server, or with a token the server does not hold, a call is refused
//! and opens nothing. The commands that stay in the caller's process are pinned to Umbel's
//! registry.
use std::collections::BTreeSet;
use std::net::SocketAddr;
use std::path::Path;
use std::time::Duration;

use loam_os_host::LoamOs;
use loam_os_host::forward::{self, Announced, Forwarder, HostLock, LOCAL, READ_ONLY};
use loam_os_host::records::Records;
use serde_json::{Value, json};

use crate::support::fixture::{self, Seeded};

const PASSES: &str = "3f9a2c4e5b6d7081928374a5b6c7d8e9f0a1b2c3";

fn seeded() -> Seeded {
    fixture::seed(&fixture::load("fixtures/host.json", None))
}

/// The seeded host served over HTTP on a free loopback port, announced as `serve` announces it,
/// until dropped.
struct Served {
    _lock: HostLock,
    _announced: Announced,
    stop: Option<tokio::sync::oneshot::Sender<()>>,
    address: SocketAddr,
}

impl Drop for Served {
    fn drop(&mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
    }
}

async fn served(seeded: &Seeded) -> Served {
    let server = seeded.host.http_server().unwrap();
    let lock = forward::lock_host(&seeded.root.join("state"))
        .unwrap()
        .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let announced = forward::announce(
        &seeded.root.join("state"),
        address,
        &seeded.host.workspace().config().http.path,
    )
    .unwrap();
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    tokio::spawn(server.serve(listener, async move {
        let _ = stopped.await;
    }));
    Served {
        _lock: lock,
        _announced: announced,
        stop: Some(stop),
        address,
    }
}

/// What the command line printed and its exit code.
struct Printed {
    code: i32,
    out: String,
}

impl Printed {
    fn json(&self) -> Value {
        serde_json::from_str(&self.out)
            .unwrap_or_else(|error| panic!("not one JSON document ({error}): {}", self.out))
    }

    fn data(&self) -> Value {
        assert_eq!(self.code, 0, "{}", self.out);
        self.json()["data"].clone()
    }
}

/// `loam-os <words>` from the workspace's root, as the binary's `main` runs it.
async fn cli(root: &Path, words: &[&str]) -> Printed {
    let mut environment = umbel::cli::Environment::from_process();
    environment.cwd = root.to_path_buf();
    environment.workspace = None;
    let mut out = Vec::new();
    let code = umbel::cli::run_forwarding(
        std::iter::once("loam-os").chain(words.iter().copied()),
        &environment,
        &mut out,
        |builder| {
            loam_os_host::install(builder, LoamOs::default(), loam_os_host::journal_policies())
        },
        &Forwarder::with_timeout(Duration::from_secs(60)),
    )
    .await;
    Printed {
        code,
        out: String::from_utf8(out).unwrap(),
    }
}

/// The ids of the server's machines for `branch` (the fixture seeds others).
fn branch_machines(seeded: &Seeded, branch: &str) -> Vec<String> {
    seeded
        .records
        .machines()
        .unwrap()
        .into_iter()
        .filter(|machine| machine.branch == branch)
        .map(|machine| machine.id)
        .collect()
}

/// The journal's entries for `command`, once one is there.
async fn journal_entries(root: &Path, command: &str) -> Vec<Value> {
    let path = root.join("state").join("journal.jsonl");
    for _ in 0..100 {
        let entries: Vec<Value> = std::fs::read_to_string(&path)
            .unwrap_or_default()
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter(|entry| entry["command"] == command)
            .collect();
        if !entries.is_empty() {
            return entries;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("no {command} entry in {}", path.display());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_call_on_the_command_line_reaches_the_servers_records_and_journal() {
    let seeded = seeded();
    let _served = served(&seeded).await;
    let created = cli(
        &seeded.root,
        &[
            "call",
            "machine-create",
            r#"{"repository":"example-repo","for":"fix/tokens"}"#,
        ],
    )
    .await;
    // Printed as Umbel's command line prints a result of its own: one two-space-indented document.
    assert!(created.out.starts_with("{\n  \""), "{}", created.out);
    assert!(created.out.ends_with("}\n"), "{}", created.out);
    let machine = created.data()["machine"]["id"].as_str().unwrap().to_owned();

    // The server's records hold it, and the caller's process wrote none of its own.
    let records = branch_machines(&seeded, "fix/tokens");
    assert_eq!(records, std::slice::from_ref(&machine));
    assert!(
        !seeded
            .root
            .join("state")
            .join("loamos")
            .join("records")
            .exists()
    );
    // Its intent is in the server's write-ahead file, and its entry in the journal names the
    // server's one MCP caller.
    let ahead = seeded.storage.ahead();
    assert!(
        ahead
            .iter()
            .any(|record| record["kind"] == "intent" && record["command"] == "machine-create"),
        "{ahead:?}"
    );
    let entry = journal_entries(&seeded.root, "machine-create").await[0].to_string();
    assert!(
        entry.contains("\"agent\"") && entry.contains("\"loopback\""),
        "{entry}"
    );

    // The projection form goes there too, and a run starts: the server's supervisor works it, which
    // a command line that opened the workspace itself could not do.
    let listed = cli(&seeded.root, &["machine", "list", "state=active"]).await;
    assert_eq!(listed.data()["machines"][0]["id"], machine.as_str());
    let input = json!({
        "machine": machine,
        "head": PASSES,
        "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none", "timeoutSeconds": 600 }],
    })
    .to_string();
    let started = cli(&seeded.root, &["call", "run-start", &input]).await;
    let run = started.data()["run"]["id"].as_str().unwrap().to_owned();
    seeded.runtime.release_steps();
    let waited = cli(
        &seeded.root,
        &["call", "run-wait", &format!("id={run}"), "timeoutMs=10000"],
    )
    .await;
    assert_eq!(waited.data()["waitExpired"], false, "{}", waited.out);
    assert_eq!(waited.data()["run"]["state"], "passed", "{}", waited.out);
    assert_eq!(seeded.records.runs().unwrap().len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn callers_at_once_see_one_host() {
    let seeded = seeded();
    let _served = served(&seeded).await;
    let input = r#"{"repository":"example-repo","for":"fix/tokens"}"#;
    let words = ["call", "machine-create", input];
    let (a, b, c, d) = tokio::join!(
        cli(&seeded.root, &words),
        cli(&seeded.root, &words),
        cli(&seeded.root, &words),
        cli(&seeded.root, &words),
    );
    let printed = [a, b, c, d];
    let mut ids = BTreeSet::new();
    let mut created = 0;
    for one in &printed {
        let data = one.data();
        ids.insert(data["machine"]["id"].as_str().unwrap().to_owned());
        if data["created"] == true {
            created += 1;
        }
    }
    // The plugin's lock is the server's, so the four took one seat: one machine, made once.
    assert_eq!(ids.len(), 1, "{ids:?}");
    assert_eq!(created, 1);
    assert_eq!(branch_machines(&seeded, "fix/tokens").len(), 1);
}

#[tokio::test]
async fn with_no_host_a_call_is_refused_and_opens_nothing() {
    let seeded = seeded();
    let refused = |printed: &Printed| {
        assert_eq!(printed.code, 1, "{}", printed.out);
        let error = printed.json()["error"].clone();
        assert_eq!(error["code"], "SERVICE_UNAVAILABLE", "{error}");
        assert_eq!(error["retryable"], true, "{error}");
        let suggestion = error["suggestion"].as_str().unwrap();
        for part in ["serve --http", "launchctl", "systemctl"] {
            assert!(suggestion.contains(part), "{suggestion}");
        }
        error["message"].as_str().unwrap().to_owned()
    };
    // No host has said where it listens.
    let message = refused(&cli(&seeded.root, &["call", "host-status"]).await);
    assert!(message.contains("host.lock"), "{message}");
    // A host said so and was killed, and another process took its port: no host holds the lock,
    // so the call is refused and the token never reaches that process.
    let squatter = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    squatter.set_nonblocking(true).unwrap();
    let address = squatter.local_addr().unwrap();
    let announced = forward::announce(&seeded.root.join("state"), address, "/mcp").unwrap();
    let message = refused(
        &cli(
            &seeded.root,
            &[
                "call",
                "machine-create",
                "repository=example-repo",
                "for=fix/a",
            ],
        )
        .await,
    );
    assert!(message.contains("has stopped"), "{message}");
    assert_eq!(
        squatter.accept().map(|_| ()).unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock,
        "the squatter was sent nothing"
    );
    drop(announced);
    // Nothing was opened in the caller's process: no records, no journal entry, no intent.
    assert!(
        !seeded
            .root
            .join("state")
            .join("loamos")
            .join("records")
            .exists()
    );
    assert!(branch_machines(&seeded, "fix/a").is_empty());
    assert!(seeded.storage.ahead().is_empty());

    // What stays in the caller's process still runs: the doctor, which an operator needs most when
    // the host does not start, and help.
    let doctor = cli(&seeded.root, &["call", "workspace-doctor"]).await;
    assert_ne!(
        doctor.json()["error"]["code"],
        "SERVICE_UNAVAILABLE",
        "{}",
        doctor.out
    );
    let help = cli(&seeded.root, &["help"]).await;
    assert_eq!(help.code, 0, "{}", help.out);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_token_the_host_does_not_hold_is_refused() {
    let seeded = seeded();
    let _served = served(&seeded).await;
    let token = seeded.root.join("state").join("keys").join("http.token");
    std::fs::write(&token, "0".repeat(64)).unwrap();
    let printed = cli(
        &seeded.root,
        &[
            "call",
            "machine-create",
            "repository=example-repo",
            "for=fix/a",
        ],
    )
    .await;
    assert_eq!(printed.code, 1, "{}", printed.out);
    let error = printed.json()["error"].clone();
    assert_eq!(error["code"], "UNAUTHORIZED", "{error}");
    assert_eq!(error["retryable"], false, "{error}");
    assert!(branch_machines(&seeded, "fix/a").is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_second_serve_of_either_transport_is_refused_while_a_host_holds_the_lock() {
    let seeded = seeded();
    let served = served(&seeded).await;
    let state = seeded.root.join("state");
    assert_eq!(forward::listening(&state).unwrap().address, served.address);
    let mut environment = umbel::cli::Environment::from_process();
    environment.cwd = seeded.root.clone();
    environment.workspace = None;
    for transport in [&["--http", "--bind", "127.0.0.1:0"][..], &["--stdio"]] {
        let words: Vec<std::ffi::OsString> = ["loam-os", "serve"]
            .iter()
            .chain(transport)
            .map(std::ffi::OsString::from)
            .collect();
        let args = loam_os_host::serve::parse(&words).unwrap();
        let mut out = Vec::new();
        let code = loam_os_host::serve::serve(args, &environment, &mut out).await;
        assert_eq!(code, 1, "{transport:?}");
        assert!(out.is_empty(), "{transport:?}");
    }
    // The first host's announcement is still there, naming it, and it still answers.
    assert_eq!(forward::listening(&state).unwrap().address, served.address);
    let listed = cli(&seeded.root, &["call", "machine-list"]).await;
    assert_eq!(listed.code, 0, "{}", listed.out);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_batch_on_the_command_line_runs_on_the_server() {
    let seeded = seeded();
    let _served = served(&seeded).await;
    let request = json!({ "commands": [
        { "id": "a", "command": "machine-create", "input": { "repository": "example-repo", "for": "fix/a" } },
        { "id": "b", "command": "machine-create", "input": { "repository": "example-repo", "for": "fix/b" } },
    ] })
    .to_string();
    let printed = cli(&seeded.root, &["batch", &request]).await;
    assert_eq!(printed.code, 0, "{}", printed.out);
    let batch = printed.json();
    assert_eq!(batch["summary"]["successCount"], 2, "{batch}");
    assert_eq!(branch_machines(&seeded, "fix/a").len(), 1);
    assert_eq!(branch_machines(&seeded, "fix/b").len(), 1);
}

/// A tiny fake host on `listener` that answers the first HTTP/1.1 request's loopback challenge
/// with the real HMAC proof for `token`, then runs `after_challenge` on the second request.
async fn serve_after_challenge(
    listener: tokio::net::TcpListener,
    token: String,
    drop_second: bool,
) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let (mut stream, _) = listener.accept().await.unwrap();
    let mut buf = Vec::new();
    let mut chunk = [0u8; 1024];
    loop {
        let n = stream.read(&mut chunk).await.unwrap();
        if n == 0 {
            return;
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
    }
    let head = String::from_utf8_lossy(&buf);
    let nonce = head
        .lines()
        .find_map(|line| {
            let (k, v) = line.split_once(':')?;
            k.eq_ignore_ascii_case(umbel::LOOPBACK_CHALLENGE_HEADER)
                .then(|| v.trim().to_owned())
        })
        .expect("challenge header present");
    let addr = listener.local_addr().unwrap();
    let proof = umbel::loopback_challenge_proof(&token, &nonce, addr).unwrap();
    let reply = format!(
        "HTTP/1.1 401 Unauthorized\r\ncontent-type: application/json\r\n{}: {proof}\r\ncontent-length: 2\r\n\r\n{{}}",
        umbel::LOOPBACK_CHALLENGE_PROOF_HEADER
    );
    stream.write_all(reply.as_bytes()).await.unwrap();
    // Read the second (authenticated) request, then either drop immediately or stall.
    let mut second = [0u8; 2048];
    let _ = stream.read(&mut second).await;
    if !drop_second {
        tokio::time::sleep(Duration::from_secs(30)).await;
    }
    drop(stream);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_call_the_host_takes_and_never_answers_is_an_unknown_outcome_for_mutations_and_retryable_for_reads()
 {
    let seeded = seeded();
    let state = seeded.root.join("state");
    let token = seeded.host.workspace().http_token().unwrap();
    let _lock = forward::lock_host(&state).unwrap().unwrap();

    let run_forwarded = |args: &[&str]| {
        let root = seeded.root.clone();
        let args: Vec<String> = args.iter().map(|s| (*s).to_owned()).collect();
        async move {
            let mut environment = umbel::cli::Environment::from_process();
            environment.cwd = root;
            environment.workspace = None;
            let mut out = Vec::new();
            let code = umbel::cli::run_forwarding(
                args,
                &environment,
                &mut out,
                |builder| builder,
                &Forwarder::with_timeout(Duration::from_secs(1)),
            )
            .await;
            Printed {
                code,
                out: String::from_utf8(out).unwrap(),
            }
        }
    };

    // 1. Mutating command stalling after proving identity -> non-retryable OUTCOME_UNKNOWN.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let _announced = forward::announce(&state, listener.local_addr().unwrap(), "/mcp").unwrap();
    let held = tokio::spawn(serve_after_challenge(listener, token.clone(), false));
    let printed = run_forwarded(&[
        "loam-os",
        "call",
        "machine-create",
        r#"{"repository":"example-repo","for":"fix/stall"}"#,
    ])
    .await;
    held.abort();
    assert_eq!(printed.code, 1, "{}", printed.out);
    let error = printed.json()["error"].clone();
    assert_eq!(error["code"], "OUTCOME_UNKNOWN", "{error}");
    assert_eq!(error["retryable"], false, "{error}");

    // 2. Read-only command stalling after proving identity -> retryable TIMEOUT.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let _announced = forward::announce(&state, listener.local_addr().unwrap(), "/mcp").unwrap();
    let held = tokio::spawn(serve_after_challenge(listener, token.clone(), false));
    let printed = run_forwarded(&["loam-os", "call", "machine-list"]).await;
    held.abort();
    assert_eq!(printed.code, 1, "{}", printed.out);
    let error = printed.json()["error"].clone();
    assert_eq!(error["code"], "TIMEOUT", "{error}");
    assert_eq!(error["retryable"], true, "{error}");

    // 3. Read-only command whose host drops the connection after proving identity -> retryable CONNECTION_ERROR.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let _announced = forward::announce(&state, listener.local_addr().unwrap(), "/mcp").unwrap();
    let held = tokio::spawn(serve_after_challenge(listener, token, true));
    let printed = run_forwarded(&["loam-os", "call", "machine-list"]).await;
    let _ = held.await;
    assert_eq!(printed.code, 1, "{}", printed.out);
    let error = printed.json()["error"].clone();
    assert_eq!(error["code"], "CONNECTION_ERROR", "{error}");
    assert_eq!(error["retryable"], true, "{error}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_squatter_on_the_announced_port_even_while_lock_is_held_never_receives_the_token() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let seeded = seeded();
    let state = seeded.root.join("state");
    let token = seeded.host.workspace().http_token().unwrap();
    // Simulate the stale-port window (#3212): the lock still appears held (e.g. late release on
    // Windows, or check-to-connect), while a hostile process owns the port named in `server.json`.
    let _lock = forward::lock_host(&state).unwrap().unwrap();
    let squatter = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let _announced = forward::announce(&state, squatter.local_addr().unwrap(), "/mcp").unwrap();
    let captured = tokio::spawn(async move {
        let (mut stream, _) = squatter.accept().await.unwrap();
        let mut received = Vec::new();
        let mut chunk = [0u8; 1024];
        loop {
            let n = stream.read(&mut chunk).await.unwrap();
            if n == 0 {
                break;
            }
            received.extend_from_slice(&chunk[..n]);
            if received.windows(4).any(|w| w == b"\r\n\r\n") {
                // Squatter replies 200 without knowing the token (no valid HMAC proof).
                let _ = stream
                    .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}")
                    .await;
                // Wait briefly to see if the caller sends any second request carrying the token.
                let mut extra = [0u8; 1024];
                if let Ok(Ok(m)) =
                    tokio::time::timeout(Duration::from_millis(200), stream.read(&mut extra)).await
                    && m > 0
                {
                    received.extend_from_slice(&extra[..m]);
                }
                break;
            }
        }
        String::from_utf8_lossy(&received).into_owned()
    });

    let printed = cli(
        &seeded.root,
        &[
            "call",
            "machine-create",
            "repository=example-repo",
            "for=fix/squatter",
        ],
    )
    .await;
    let bytes = captured.await.unwrap();
    assert_eq!(printed.code, 1, "{}", printed.out);
    let error = printed.json()["error"].clone();
    assert_eq!(error["code"], "SERVICE_UNAVAILABLE", "{error}");
    assert_eq!(error["retryable"], true, "{error}");
    assert!(
        bytes
            .to_ascii_lowercase()
            .contains(umbel::LOOPBACK_CHALLENGE_HEADER),
        "challenge was sent: {bytes}"
    );
    assert!(
        !bytes.to_ascii_lowercase().contains("authorization"),
        "Authorization header leaked to squatter: {bytes}"
    );
    assert!(
        !bytes.contains(&token),
        "bearer token leaked to squatter: {bytes}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_malformed_path_in_server_json_is_service_unavailable_not_unauthorized() {
    let seeded = seeded();
    let state = seeded.root.join("state");
    seeded.host.workspace().http_token().unwrap();
    let _lock = forward::lock_host(&state).unwrap().unwrap();
    std::fs::write(
        forward::server_file(&state),
        r#"{"v":1,"address":"127.0.0.1:7420","path":"/bad path","pid":1}"#,
    )
    .unwrap();
    let printed = cli(&seeded.root, &["call", "machine-list"]).await;
    assert_eq!(printed.code, 1, "{}", printed.out);
    let error = printed.json()["error"].clone();
    assert_eq!(error["code"], "SERVICE_UNAVAILABLE", "{error}");
    assert_eq!(error["retryable"], true, "{error}");
}

/// Forwarded read-only commands are pinned to the sealed registry's `!command.mutation` commands
/// so a new mutating command is never misclassified as read-only and a new read-only command is
/// explicitly placed (#3212).
#[test]
fn the_read_only_forwarded_commands_match_the_sealed_registry() {
    let (_dir, root) = crate::support::workspace(crate::support::EXAMPLE);
    let host = crate::support::host(&root, LoamOs::default(), None, None);
    let expected: BTreeSet<String> = host
        .registry()
        .list()
        .iter()
        .filter(|command| {
            command.expose.mcp && !command.is_mutation() && !LOCAL.contains(&command.name.as_str())
        })
        .map(|command| command.name.clone())
        .collect();
    let listed: BTreeSet<String> = READ_ONLY.iter().map(|name| (*name).to_owned()).collect();
    assert_eq!(expected, listed);
}

/// Umbel's commands for the command line alone run in the caller's process; every other command
/// goes to the server. A new one of Umbel's fails here until it is placed.
#[test]
fn the_commands_that_stay_local_are_those_only_the_command_line_reaches() {
    let (_dir, root) = crate::support::workspace(crate::support::EXAMPLE);
    let host = crate::support::host(&root, LoamOs::default(), None, None);
    let cli_only: BTreeSet<String> = host
        .registry()
        .list()
        .iter()
        .filter(|command| command.expose.cli && !command.expose.mcp)
        .map(|command| command.name.clone())
        .collect();
    // The doctor is on MCP too, and stays here so it runs when the host does not.
    let local: BTreeSet<String> = LOCAL
        .iter()
        .filter(|name| **name != "workspace-doctor")
        .map(|name| (*name).to_owned())
        .collect();
    assert_eq!(cli_only, local);
    let forwarder = Forwarder::default();
    use umbel::cli::Forward;
    for command in ["host-status", "machine-create", "run-start", "event-list"] {
        assert!(forwarder.forwards(command), "{command}");
    }
    for command in LOCAL {
        assert!(!forwarder.forwards(command), "{command}");
    }
}

#[test]
fn store_show_forwards_only_on_embedded_workspaces_and_stays_local_with_backends() {
    use umbel::cli::Forward;
    let forwarder = Forwarder::default();

    // Embedded-only mode `none` workspace: `store-show` is on MCP and forwards to the server.
    let (_embedded_dir, embedded_root) = crate::support::workspace(crate::support::EXAMPLE);
    assert!(
        forwarder.forwards_in(&embedded_root, "store-show"),
        "embedded mode-none workspace should forward store-show"
    );

    // Workspace with PostgreSQL backend configuration: `store-show` is CLI-only and stays local.
    let pg_dir = tempfile::tempdir().expect("tempdir");
    let pw = pg_dir.path().join("pw");
    std::fs::write(&pw, "secret\n").expect("write pw");
    let toml = format!(
        r#"config_version = 10
default_space = "main"

[spaces.main]
title = "Main"
backend = "pg"

[keyring]
kind = "files"

[backends.pg]
kind = "postgres"
host = "127.0.0.1"
port = 5432
database = "umbel"
user = "umbel_runtime"
password_file = '{}'
"#,
        // With `/` separators: the workspace refuses a `\` in a file path, which a Windows path
        // has (#4130), and reads `C:/...` as the same file.
        pw.display().to_string().replace('\\', "/")
    );
    std::fs::write(pg_dir.path().join("umbel.toml"), &toml).expect("write umbel.toml");
    umbel::workspace::ConfigFile::parse(&toml)
        .and_then(|file| file.into_config(pg_dir.path()))
        .expect("valid v9 pg workspace config");
    assert!(
        !forwarder.forwards_in(pg_dir.path(), "store-show"),
        "backend-configured workspace must route store-show locally instead of forwarding over MCP"
    );

    // Invalid or missing `umbel.toml` must keep `store-show` local (never mask local errors by
    // forwarding over MCP), and reading config must never create a `state/` directory.
    let bad_dir = tempfile::tempdir().expect("bad tempdir");
    std::fs::write(bad_dir.path().join("umbel.toml"), "not valid toml [[[").unwrap();
    assert!(
        !forwarder.forwards_in(bad_dir.path(), "store-show"),
        "invalid umbel.toml must keep store-show local"
    );
    assert!(
        !pg_dir.path().join("state").exists(),
        "forwards_in must inspect config alone without creating state/"
    );
}

/// `loam-os` with the environment that could redirect it removed, on a main-thread stack of
/// `stack_kib` through `ulimit -s` when one is given.
fn binary_on(stack_kib: Option<u32>, root: &Path, args: &[&str]) -> std::process::Command {
    let mut command = match stack_kib {
        Some(kib) => {
            let mut sh = std::process::Command::new("sh");
            sh.args(["-c", &format!("ulimit -s {kib} && exec \"$@\""), "sh"])
                .arg(env!("CARGO_BIN_EXE_loam-os"));
            sh
        }
        None => std::process::Command::new(env!("CARGO_BIN_EXE_loam-os")),
    };
    command
        .arg("--workspace")
        .arg(root)
        .args(args)
        .current_dir(root)
        .env_remove("UMBEL_WORKSPACE")
        .env_remove("UMBEL_LOG")
        .env_remove("UMBEL_HTTP_BIND");
    command
}

fn run_binary(root: &Path, args: &[&str]) -> Printed {
    run_binary_on(None, root, args).0
}

/// [`run_binary`] on [`binary_on`]'s stack, with what it wrote to stderr.
fn run_binary_on(stack_kib: Option<u32>, root: &Path, args: &[&str]) -> (Printed, String) {
    let output = binary_on(stack_kib, root, args).output().unwrap();
    let printed = Printed {
        code: output.status.code().unwrap_or(-1),
        out: String::from_utf8(output.stdout).unwrap(),
    };
    (
        printed,
        String::from_utf8_lossy(&output.stderr).into_owned(),
    )
}

/// The example workspace, on a runtime that is not there: `host-status` answers
/// `reachable: false` without waiting for one.
fn workspace_without_a_runtime() -> (tempfile::TempDir, std::path::PathBuf) {
    let (dir, root) = crate::support::workspace(crate::support::EXAMPLE);
    let missing = root.join("no-runtime");
    // A tree with CRLF line endings has `\r\n` where the replace looks for `\n`, as one on
    // Windows did (#4130); how it got them is unconfirmed, since `.gitattributes` checks TOML
    // out with LF.
    let example = crate::support::EXAMPLE.replace("\r\n", "\n");
    let config = example.replace(
        "[plugins.loamos.config.runtime]\nkind = \"docker\"",
        &format!(
            "[plugins.loamos.config.runtime]\nkind = \"docker\"\ncommand = '{}'",
            missing.display()
        ),
    );
    assert_ne!(config, example);
    std::fs::write(root.join("umbel.toml"), config).unwrap();
    (dir, root)
}

/// `serve --http` on a free port, on [`binary_on`]'s stack, once it printed its listening line.
fn serve_http_on(stack_kib: Option<u32>, root: &Path) -> Child {
    let mut child = binary_on(
        stack_kib,
        root,
        &["serve", "--http", "--bind", "127.0.0.1:0"],
    )
    .stdin(std::process::Stdio::null())
    .stdout(std::process::Stdio::null())
    .stderr(std::process::Stdio::piped())
    .spawn()
    .unwrap();
    let stderr = child.stderr.take().unwrap();
    let server = Child(child);
    let (lines, listening) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        use std::io::BufRead;
        for line in std::io::BufReader::new(stderr)
            .lines()
            .map_while(Result::ok)
        {
            let _ = lines.send(line);
        }
    });
    let line = listening
        .recv_timeout(Duration::from_secs(60))
        .expect("the host printed its listening line");
    assert!(
        line.starts_with("loam-os listening on http://127.0.0.1:"),
        "{line}"
    );
    server
}

/// A `serve` child, killed when dropped.
struct Child(std::process::Child);

impl Drop for Child {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn the_binary_sends_its_calls_to_its_own_serve() {
    let (_dir, root) = workspace_without_a_runtime();

    let refused = run_binary(&root, &["call", "machine-list"]);
    assert_eq!(refused.code, 1, "{}", refused.out);
    assert_eq!(refused.json()["error"]["code"], "SERVICE_UNAVAILABLE");

    let server = serve_http_on(None, &root);

    let listed = run_binary(&root, &["call", "machine-list"]);
    assert_eq!(listed.data()["machines"], json!([]), "{}", listed.out);
    let status = run_binary(&root, &["host", "status"]);
    assert_eq!(
        status.data()["runtime"]["reachable"],
        false,
        "{}",
        status.out
    );
    let help = run_binary(&root, &["help"]);
    assert_eq!(help.code, 0, "{}", help.out);

    // Killed, it leaves its announcement behind, and a call finds nothing answering there.
    drop(server);
    let refused = run_binary(&root, &["call", "machine-list"]);
    assert_eq!(refused.code, 1, "{}", refused.out);
    let error = refused.json()["error"].clone();
    assert_eq!(error["code"], "SERVICE_UNAVAILABLE", "{error}");
    // Windows may let a killed process's lock go a moment late, when the call finds nothing at
    // the port instead: refused all the same.
    let message = error["message"].as_str().unwrap();
    assert!(
        message.contains("has stopped") || message.contains("Nothing answers"),
        "{error}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_host_that_says_nowhere_it_listens_is_never_sent_the_token_elsewhere() {
    // A killed host's announcement names a port another process took; then a host takes the lock
    // that never announces (over stdio, say, or one still starting), as `serve` takes it.
    let seeded = seeded();
    let state = seeded.root.join("state");
    seeded.host.workspace().http_token().unwrap();
    let squatter = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    squatter.set_nonblocking(true).unwrap();
    let address = squatter.local_addr().unwrap();
    std::mem::forget(forward::announce(&state, address, "/mcp").unwrap());
    let _lock = forward::lock_host(&state).unwrap().unwrap();
    assert!(
        forward::listening(&state).is_none(),
        "the lock's holder removed it"
    );
    let printed = cli(&seeded.root, &["call", "machine-list"]).await;
    assert_eq!(printed.code, 1, "{}", printed.out);
    let error = printed.json()["error"].clone();
    assert_eq!(error["code"], "SERVICE_UNAVAILABLE", "{error}");
    assert_eq!(error["retryable"], true, "{error}");
    assert!(
        error["message"]
            .as_str()
            .unwrap()
            .contains("still starting"),
        "{error}"
    );
    assert_eq!(
        squatter.accept().map(|_| ()).unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock,
        "the squatter was sent nothing"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_relayed_proof_from_another_port_is_refused_without_sending_the_token() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let seeded = seeded();
    let state = seeded.root.join("state");
    let token = seeded.host.workspace().http_token().unwrap();
    let _lock = forward::lock_host(&state).unwrap().unwrap();

    // Rogue listener on port A relays the challenge to a different address (port B) and returns
    // that proof. Because proofs are bound to the listener's bound SocketAddr (#3212), the CLI
    // must reject it and NEVER send `Authorization`.
    let rogue = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rogue_addr = rogue.local_addr().unwrap();
    let other_addr: std::net::SocketAddr =
        format!("127.0.0.1:{}", rogue_addr.port().wrapping_add(1).max(1024))
            .parse()
            .unwrap();
    let _announced = forward::announce(&state, rogue_addr, "/mcp").unwrap();

    let saw_auth = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let saw_auth_task = std::sync::Arc::clone(&saw_auth);
    let token_task = token.clone();
    let server = tokio::spawn(async move {
        let (mut stream, _) = rogue.accept().await.unwrap();
        let mut buf = Vec::new();
        let mut chunk = [0u8; 1024];
        loop {
            let n = stream.read(&mut chunk).await.unwrap();
            if n == 0 {
                return;
            }
            buf.extend_from_slice(&chunk[..n]);
            if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                break;
            }
        }
        let head = String::from_utf8_lossy(&buf);
        let nonce = head
            .lines()
            .find_map(|line| {
                let (k, v) = line.split_once(':')?;
                k.eq_ignore_ascii_case(umbel::LOOPBACK_CHALLENGE_HEADER)
                    .then(|| v.trim().to_owned())
            })
            .expect("challenge header present");
        let relayed_proof =
            umbel::loopback_challenge_proof(&token_task, &nonce, other_addr).unwrap();
        let reply = format!(
            "HTTP/1.1 401 Unauthorized\r\ncontent-type: application/json\r\n{}: {relayed_proof}\r\ncontent-length: 2\r\n\r\n{{}}",
            umbel::LOOPBACK_CHALLENGE_PROOF_HEADER
        );
        stream.write_all(reply.as_bytes()).await.unwrap();
        let mut follow = [0u8; 2048];
        if let Ok(Ok(n)) =
            tokio::time::timeout(Duration::from_millis(500), stream.read(&mut follow)).await
            && n > 0
            && String::from_utf8_lossy(&follow[..n])
                .to_ascii_lowercase()
                .contains("authorization:")
        {
            saw_auth_task.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    });

    let printed = cli(&seeded.root, &["call", "machine-list"]).await;
    let _ = server.await;
    assert_eq!(printed.code, 1, "{}", printed.out);
    assert_eq!(printed.json()["error"]["code"], "UNAUTHORIZED");
    assert!(
        !saw_auth.load(std::sync::atomic::Ordering::SeqCst),
        "CLI must never send the bearer token when a relayed proof is bound to another port"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn scenario_18_runs_through_the_command_line_as_a_cell_would() {
    // M1 step 12 (#2924): a cell repairing an ejected branch drives scenario 18 end-to-end
    // through the forwarding `loam-os` CLI against a server backed by the fakes, reading the
    // ejected run, reproducing the failure, verifying the repair, destroying its machine and
    // leaving no active seats behind.
    let scenario = crate::scenarios::load("18-reproduce-a-failure-in-a-machine");
    let steps = scenario["steps"].as_array().unwrap();
    assert_eq!(steps.len(), 9, "scenario 18 step count changed");

    let fixture = crate::scenarios::fixture_of(&scenario);
    let seeded = fixture::seed(&fixture);
    seeded.runtime.reach_timeouts_at_once();
    seeded.started().await;
    let _served = served(&seeded).await;

    let mut outputs: Vec<Value> = Vec::new();
    for (index, step) in steps.iter().enumerate() {
        let command = step["command"].as_str().unwrap();
        if command == "run-wait" {
            seeded.runtime.release_steps();
        }
        let input = crate::scenarios::resolve(step.get("input").unwrap_or(&json!({})), &outputs);
        let printed = if input.as_object().is_some_and(serde_json::Map::is_empty) {
            cli(&seeded.root, &["call", command]).await
        } else {
            let encoded = input.to_string();
            cli(&seeded.root, &["call", command, &encoded]).await
        };
        let expected_ok = step["expect"]["success"].as_bool().unwrap();
        assert_eq!(
            printed.code,
            if expected_ok { 0 } else { 1 },
            "step {index} ({command}) exit code: {}",
            printed.out
        );
        let result = printed.json();
        let failed = crate::scenarios::evaluate(&result, &step["expect"]);
        assert!(
            failed.is_empty(),
            "scenario 18 CLI step {index} ({}): {failed:?}\n{result}",
            step["description"].as_str().unwrap_or("")
        );
        outputs.push(result);
    }

    // Every mutating call reached the server's journal as `agent:loopback`, and the CLI never
    // opened records of its own in the workspace state directory.
    for cmd in ["machine-create", "run-start", "machine-destroy"] {
        let entries = journal_entries(&seeded.root, cmd).await;
        assert!(
            entries.iter().any(|entry| {
                let text = entry.to_string();
                text.contains("\"agent\"") && text.contains("\"loopback\"")
            }),
            "expected agent:loopback journal entry for {cmd}: {entries:?}"
        );
    }
    assert!(
        !seeded
            .root
            .join("state")
            .join("loamos")
            .join("records")
            .exists(),
        "forwarding CLI must not create local record files outside the server"
    );

    // After the cell destroys its machine, a further run-start against that id is refused through
    // the CLI with MACHINE_NOT_READY (the same refusal a cell sees if its machine expired).
    let machine_id = outputs[1]["data"]["machine"]["id"].as_str().unwrap();
    let head = outputs[0]["data"]["run"]["head"].as_str().unwrap();
    let stale_input = json!({
        "machine": machine_id,
        "head": head,
        "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none", "timeoutSeconds": 600 }],
    })
    .to_string();
    let refused = cli(&seeded.root, &["call", "run-start", &stale_input]).await;
    assert_eq!(refused.code, 1, "{}", refused.out);
    let err = &refused.json()["error"];
    assert_eq!(err["code"], "MACHINE_NOT_READY", "{err}");
    assert!(
        err["suggestion"]
            .as_str()
            .is_some_and(|s| s.contains("machine-create")),
        "expected suggestion to name machine-create: {err}"
    );
}

/// `loam-os serve`, over HTTP and stdio, and `loam-os call` each run within half the 1 MiB
/// main-thread stack an MSVC-linked Windows program gets by default (#4523): the server's
/// futures, inline in `main`'s and `serve`'s, overflowed 1 MiB in a debug build, and with them
/// boxed a debug build needs under 384 KiB on Linux. Half leaves headroom for other platforms'
/// frames. This Unix test is what holds the binary to that bound; the Windows job runs on whatever
/// stack the linker gives.
#[cfg(unix)]
#[test]
fn the_binary_serves_and_calls_within_half_a_mib_of_stack() {
    const STACK: Option<u32> = Some(512);
    let (_dir, root) = workspace_without_a_runtime();

    let (refused, stderr) = run_binary_on(STACK, &root, &["call", "machine-list"]);
    assert_eq!(refused.code, 1, "{} {stderr}", refused.out);
    assert_eq!(refused.json()["error"]["code"], "SERVICE_UNAVAILABLE");

    let server = serve_http_on(STACK, &root);
    let (listed, stderr) = run_binary_on(STACK, &root, &["call", "machine-list"]);
    assert_eq!(listed.code, 0, "{} {stderr}", listed.out);
    assert_eq!(listed.data()["machines"], json!([]), "{}", listed.out);
    drop(server);

    // Over stdio: a client that initializes and goes away ends it as it should.
    let (_dir, root) = workspace_without_a_runtime();
    let mut child = binary_on(STACK, &root, &["serve", "--stdio"])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let initialize = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-06-18",
            "capabilities": {},
            "clientInfo": { "name": "forward-test", "version": "0" }
        }
    });
    {
        use std::io::Write;
        let mut stdin = child.stdin.take().unwrap();
        writeln!(stdin, "{initialize}").unwrap();
    }
    let (done, ended) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = done.send(child.wait_with_output());
    });
    let output = ended
        .recv_timeout(Duration::from_secs(60))
        .expect("serve --stdio ended once its client went away")
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("\"serverInfo\""), "{output:?}");
    assert_eq!(output.status.code(), Some(0), "{output:?}");
}
