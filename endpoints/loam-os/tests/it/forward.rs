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
use loam_os_host::forward::{self, Announced, Forwarder, HostLock, LOCAL};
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

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_call_the_host_takes_and_never_answers_is_an_unknown_outcome() {
    let seeded = seeded();
    let state = seeded.root.join("state");
    // A host that holds the lock and accepts a connection, then says nothing.
    seeded.host.workspace().http_token().unwrap();
    let _lock = forward::lock_host(&state).unwrap().unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let _announced = forward::announce(&state, listener.local_addr().unwrap(), "/mcp").unwrap();
    let held = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        tokio::time::sleep(Duration::from_secs(30)).await;
        drop(stream);
    });
    let mut environment = umbel::cli::Environment::from_process();
    environment.cwd = seeded.root.clone();
    environment.workspace = None;
    let mut out = Vec::new();
    let code = umbel::cli::run_forwarding(
        ["loam-os", "call", "machine-list"],
        &environment,
        &mut out,
        |builder| builder,
        &Forwarder::with_timeout(Duration::from_secs(1)),
    )
    .await;
    held.abort();
    let printed = Printed {
        code,
        out: String::from_utf8(out).unwrap(),
    };
    assert_eq!(printed.code, 1, "{}", printed.out);
    let error = printed.json()["error"].clone();
    assert_eq!(error["code"], "OUTCOME_UNKNOWN", "{error}");
    assert_eq!(error["retryable"], false, "{error}");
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

/// `loam-os` with the environment that could redirect it removed.
fn binary(root: &Path, args: &[&str]) -> std::process::Command {
    let mut command = std::process::Command::new(env!("CARGO_BIN_EXE_loam-os"));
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
    let output = binary(root, args).output().unwrap();
    Printed {
        code: output.status.code().unwrap_or(-1),
        out: String::from_utf8(output.stdout).unwrap(),
    }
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
    // The example workspace, on a runtime that is not there: `host-status` answers
    // `reachable: false` without waiting for one.
    let (_dir, root) = crate::support::workspace(crate::support::EXAMPLE);
    let missing = root.join("no-runtime");
    let config = crate::support::EXAMPLE.replace(
        "[plugins.loamos.config.runtime]\nkind = \"docker\"",
        &format!(
            "[plugins.loamos.config.runtime]\nkind = \"docker\"\ncommand = '{}'",
            missing.display()
        ),
    );
    assert_ne!(config, crate::support::EXAMPLE);
    std::fs::write(root.join("umbel.toml"), config).unwrap();

    let refused = run_binary(&root, &["call", "machine-list"]);
    assert_eq!(refused.code, 1, "{}", refused.out);
    assert_eq!(refused.json()["error"]["code"], "SERVICE_UNAVAILABLE");

    let mut child = binary(&root, &["serve", "--http", "--bind", "127.0.0.1:0"])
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
