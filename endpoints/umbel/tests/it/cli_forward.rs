//! The command line with a [`Forward`] (D227): a command the forwarder takes is parsed here and
//! sent to it, never run in this process, and its result prints as a local one does; the rest run
//! here as before; `--yes` is sent as the acknowledgement and `--approve` refused on a forwarded
//! call; a batch goes whole to the forwarder or not at all.
use crate::support;
use afd::{CommandResult, success};
use serde_json::{Value, json};
use std::path::Path;
use std::sync::{Arc, Mutex};
use support::{Run, Scripted, fixture};
use umbel::cli::{Console, Environment, Forward, Forwarded};
use umbel::workspace::Overrides;

/// Takes the commands named `remote-*`, answers each with its own name and input, and records
/// what it was sent.
#[derive(Default)]
struct Recorder {
    calls: Mutex<Vec<(String, Value)>>,
    batches: Mutex<Vec<Value>>,
}

impl Forward for Recorder {
    fn forwards(&self, command: &str) -> bool {
        command.starts_with("remote-")
    }

    fn call<'a>(
        &'a self,
        workspace: &'a Path,
        command: &'a str,
        input: Value,
        confirmed: bool,
    ) -> Forwarded<'a, CommandResult<Value>> {
        assert!(
            workspace.join("umbel.toml").is_file(),
            "{}",
            workspace.display()
        );
        self.calls
            .lock()
            .unwrap()
            .push((command.to_owned(), input.clone()));
        Box::pin(async move {
            success(json!({ "forwarded": command, "input": input, "confirmed": confirmed }))
        })
    }

    fn batch<'a>(
        &'a self,
        workspace: &'a Path,
        request: Value,
    ) -> Forwarded<'a, Result<Value, CommandResult<Value>>> {
        assert!(
            workspace.join("umbel.toml").is_file(),
            "{}",
            workspace.display()
        );
        self.batches.lock().unwrap().push(request);
        Box::pin(async {
            Ok(json!({
                "success": true,
                "results": [],
                "summary": { "total": 2, "successCount": 1, "failureCount": 1, "skippedCount": 0 },
            }))
        })
    }
}

/// Takes every command, and fails the test when one reaches it.
struct Everything;

impl Forward for Everything {
    fn forwards(&self, _: &str) -> bool {
        true
    }

    fn call<'a>(
        &'a self,
        _: &'a Path,
        command: &'a str,
        _: Value,
        _: bool,
    ) -> Forwarded<'a, CommandResult<Value>> {
        panic!("{command} was forwarded")
    }

    fn batch<'a>(
        &'a self,
        _: &'a Path,
        _: Value,
    ) -> Forwarded<'a, Result<Value, CommandResult<Value>>> {
        panic!("a batch was forwarded")
    }
}

/// `local-echo` runs in this process; `remote-echo` is registered too, so a forwarded call that
/// ran here would answer without `forwarded`.
fn configure(builder: umbel::HostBuilder) -> umbel::HostBuilder {
    builder
        .register_with_schema(
            fixture("local-echo", |input, _| success(json!({ "local": input }))),
            json!({ "type": "object" }),
        )
        .register_with_schema(
            fixture("remote-echo", |input, _| success(json!({ "local": input }))),
            json!({ "type": "object" }),
        )
}

async fn forwarding(
    dir: &Path,
    args: &[&str],
    console: Arc<dyn Console>,
    forward: &dyn Forward,
) -> Run {
    let environment = Environment {
        cwd: dir.to_path_buf(),
        workspace: None,
        overrides: Overrides::default(),
        console,
        vars: std::collections::BTreeMap::new(),
        clock: None,
    };
    let mut stdout = Vec::new();
    let code = umbel::cli::run_forwarding(
        std::iter::once("umbel").chain(args.iter().copied()),
        &environment,
        &mut stdout,
        configure,
        forward,
    )
    .await;
    Run {
        code,
        stdout: String::from_utf8(stdout).unwrap(),
    }
}

#[tokio::test]
async fn a_forwarded_command_is_parsed_here_and_runs_there() {
    let dir = support::minimal();
    let forward = Recorder::default();
    for args in [
        &["call", "remote-echo", "a=1", "b=two"][..],
        &["remote", "echo", r#"{"a":1,"b":"two"}"#],
    ] {
        let run = forwarding(dir.path(), args, Scripted::no_terminal(), &forward).await;
        assert_eq!(run.code, 0, "{}", run.stdout);
        assert_eq!(run.json()["data"]["forwarded"], "remote-echo");
        assert_eq!(run.json()["data"]["input"], json!({ "a": 1, "b": "two" }));
        assert!(run.stdout.starts_with("{\n  \""), "{}", run.stdout);
    }
    // `@-` is read here, then sent.
    let stdin = br#"{"from":"stdin"}"#.to_vec();
    let run = forwarding(
        dir.path(),
        &["call", "remote-echo", "@-"],
        Scripted::with_stdin(false, false, stdin),
        &forward,
    )
    .await;
    assert_eq!(run.json()["data"]["input"], json!({ "from": "stdin" }));
    // The text layout is this process's.
    let run = forwarding(
        dir.path(),
        &["--format", "text", "call", "remote-echo"],
        Scripted::no_terminal(),
        &forward,
    )
    .await;
    assert!(run.stdout.starts_with("✓ Success\n"), "{}", run.stdout);
    assert_eq!(forward.calls.lock().unwrap().len(), 4);
}

#[tokio::test]
async fn a_command_the_forwarder_leaves_runs_here() {
    let dir = support::minimal();
    let forward = Recorder::default();
    let run = forwarding(
        dir.path(),
        &["call", "local-echo", "a=1"],
        Scripted::no_terminal(),
        &forward,
    )
    .await;
    assert_eq!(run.code, 0, "{}", run.stdout);
    assert_eq!(run.json()["data"]["local"], json!({ "a": 1 }));
    assert!(forward.calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn yes_is_sent_as_the_acknowledgement_and_approve_is_refused() {
    let dir = support::minimal();
    let forward = Recorder::default();
    let run = forwarding(
        dir.path(),
        &["call", "remote-echo", "--yes"],
        Scripted::no_terminal(),
        &forward,
    )
    .await;
    assert_eq!(run.json()["data"]["confirmed"], true, "{}", run.stdout);
    let run = forwarding(
        dir.path(),
        &["call", "remote-echo"],
        Scripted::no_terminal(),
        &forward,
    )
    .await;
    assert_eq!(run.json()["data"]["confirmed"], false, "{}", run.stdout);
    let run = forwarding(
        dir.path(),
        &["call", "remote-echo", "--approve"],
        Scripted::no_terminal(),
        &forward,
    )
    .await;
    assert_eq!(run.code, 1, "{}", run.stdout);
    assert_eq!(run.error_code(), "INVALID_INPUT");
    assert_eq!(forward.calls.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn a_batch_goes_whole_to_the_forwarder_or_not_at_all() {
    let dir = support::minimal();
    let forward = Recorder::default();
    let remote = json!({ "commands": [
        { "id": "1", "command": "remote-echo", "input": {} },
        { "id": "2", "command": "remote-other", "input": {} },
    ], "context": { "dev.umbel/human-present": "remote-echo" } })
    .to_string();
    let run = forwarding(
        dir.path(),
        &["batch", &remote],
        Scripted::no_terminal(),
        &forward,
    )
    .await;
    // The forwarder's batch result, with `batch`'s exit code for one that partly failed.
    assert_eq!(run.code, 2, "{}", run.stdout);
    assert_eq!(run.json()["summary"]["failureCount"], 1);
    let sent = forward.batches.lock().unwrap().clone();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0]["commands"][1]["command"], "remote-other");
    assert!(
        sent[0].get("context").is_none(),
        "the context is dropped: {}",
        sent[0]
    );

    let mixed = json!({ "commands": [
        { "id": "1", "command": "remote-echo", "input": {} },
        { "id": "2", "command": "local-echo", "input": {} },
    ] })
    .to_string();
    let run = forwarding(
        dir.path(),
        &["batch", &mixed],
        Scripted::no_terminal(),
        &forward,
    )
    .await;
    assert_eq!(run.code, 1, "{}", run.stdout);
    assert_eq!(run.error_code(), "INVALID_INPUT");
    assert_eq!(forward.batches.lock().unwrap().len(), 1);

    // An empty batch goes there too, so nothing here opens the workspace for it.
    let run = forwarding(
        dir.path(),
        &["batch", r#"{"commands":[]}"#],
        Scripted::no_terminal(),
        &forward,
    )
    .await;
    assert_eq!(run.code, 2, "{}", run.stdout);
    assert_eq!(forward.batches.lock().unwrap().len(), 2);

    let local =
        json!({ "commands": [{ "id": "1", "command": "local-echo", "input": {} }] }).to_string();
    let run = forwarding(
        dir.path(),
        &["batch", &local],
        Scripted::no_terminal(),
        &forward,
    )
    .await;
    assert_eq!(run.code, 0, "{}", run.stdout);
    assert_eq!(run.json()["summary"]["successCount"], 1);
    assert_eq!(forward.batches.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn help_docs_and_schema_read_this_processs_registry() {
    let dir = support::minimal();
    for args in [&["help"][..], &["docs"], &["schema"]] {
        let run = forwarding(dir.path(), args, Scripted::no_terminal(), &Everything).await;
        assert_eq!(run.code, 0, "{args:?}: {}", run.stdout);
    }
}

#[tokio::test]
async fn plugin_new_and_plugin_check_stay_local_and_workspace_free_under_forwarding() {
    let empty = tempfile::tempdir().unwrap();
    let target = empty.path().join("packdemo");
    let new_run = forwarding(
        empty.path(),
        &[
            "plugin",
            "new",
            "kind=pack",
            "id=packdemo",
            &format!("dir={}", target.display()),
        ],
        Scripted::no_terminal(),
        &Everything,
    )
    .await;
    assert_eq!(new_run.code, 0, "{}", new_run.stdout);
    assert!(target.join("umbel-plugin.toml").is_file());

    let check_run = forwarding(
        empty.path(),
        &["plugin", "check", &format!("path={}", target.display())],
        Scripted::no_terminal(),
        &Everything,
    )
    .await;
    assert_eq!(check_run.code, 0, "{}", check_run.stdout);
    assert_eq!(check_run.json()["data"]["healthy"], true);
}
