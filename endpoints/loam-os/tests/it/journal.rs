//! What the journal and the event log hold (M1 step 9, #2921): every command journaled as a
//! digest that keeps only the keys pinned here, so no log line, output file, process or refused
//! step reaches either; and the host's own calls, as `service` actors, beside its callers', each
//! event naming the machine or run it was about (the proposal's The record and job 11).
use std::collections::BTreeMap;
use std::time::Duration;

use afd::CommandResult;
use loam_os_host::runtime::Process;
use loam_os_host::{DIGEST_KEEP, JOURNAL_POLICIES, MANIFEST, call_as_service};
use serde_json::{Value, json};
use umbel::plugins::{JournalMode, Manifest};

use crate::support::call_as;
use crate::support::fakes::StepScript;
use crate::support::fixture::{self, Seeded};

/// A head the fixture's source holds.
const HEAD: &str = "7c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d";

/// What only the machine wrote, or a caller gave and the host refused: none may reach the
/// journal or the event log.
const LOG_LINE: &str = "LOG-LINE-MARKER expected an empty document";
const FILE_TEXT: &str = "OUTPUT-FILE-MARKER the archive's contents";
const REFUSED: &str = "REFUSED-STEP-MARKER";
const ACCEPTED: &str = "ACCEPTED-STEP-MARKER";
const PROCESS: &str = "PROCESS-MARKER --serve";
const SECRET: &str = "EXAMPLE-SECRET-424242";
const REASON: &str = "REASON-MARKER";

fn seeded() -> Seeded {
    fixture::seed(&fixture::load("fixtures/host.json", None))
}

async fn call(host: &umbel::Host, name: &str, input: Value) -> CommandResult<Value> {
    call_as(host, "journal", name, input).await
}

async fn ok(host: &umbel::Host, name: &str, input: Value) -> Value {
    let result = call(host, name, input).await;
    assert!(result.success, "{name}: {result:?}");
    result.data.unwrap()
}

async fn machine(seeded: &Seeded, branch: &str) -> String {
    let data = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": branch }),
    )
    .await;
    data["machine"]["id"].as_str().unwrap().to_owned()
}

/// The journal's file, and what its storage holds ahead of it.
fn journal(seeded: &Seeded) -> (String, String) {
    let file = std::fs::read_to_string(seeded.root.join("state").join("journal.jsonl"))
        .unwrap_or_default();
    let ahead = serde_json::to_string(&seeded.storage.ahead()).unwrap();
    (file, ahead)
}

/// The journal's entries for `command`, from its file.
fn entries(seeded: &Seeded, command: &str) -> Vec<Value> {
    journal(seeded)
        .0
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|entry| entry["command"] == command)
        .collect()
}

/// Every event, as `event-list` gives them.
async fn events(seeded: &Seeded) -> Vec<Value> {
    let data = ok(
        &seeded.host,
        "event-list",
        json!({ "consumer": "journal-test", "limit": 100 }),
    )
    .await;
    data["events"].as_array().unwrap().clone()
}

/// The input keys a digest entry kept, after checking it is one.
fn kept_of(entry: &Value) -> Value {
    let input = &entry["input"];
    assert_eq!(input["dev.umbel/journal"], "digest", "{entry}");
    input["keep"].clone()
}

#[test]
fn every_command_journals_a_digest_of_the_keys_pinned_here() {
    // Each is a name the operator offers, a branch, a state, a number, a record id or a commit
    // id. None holds a log line, an output, a process, a step or a caller's free text (a destroy's
    // reason stays in the machine's record), or the host's own word for when it rebuilt its
    // records. A key added here needs that argument.
    let pinned: [(&str, &[&str]); 16] = [
        ("host-status", &[]),
        // A boolean: whether it was a dry run.
        ("host-prune", &["dryRun"]),
        ("machine-create", &["ttlMinutes"]),
        ("machine-get", &["id"]),
        ("machine-list", &["state", "limit"]),
        ("machine-inspect", &["id"]),
        ("machine-destroy", &["id", "force"]),
        ("run-start", &["head", "base"]),
        ("run-get", &["id"]),
        ("run-wait", &["id"]),
        ("run-stop", &["id"]),
        ("run-log", &["id"]),
        ("run-settle", &["id"]),
        ("host-recover", &["after"]),
        ("checkpoint-create", &[]),
        ("checkpoint-list", &[]),
    ];
    assert_eq!(DIGEST_KEEP, pinned);
    let manifest = Manifest::parse(MANIFEST, "manifests/compiled.toml").unwrap();
    let declared: BTreeMap<&str, Vec<String>> = manifest
        .commands
        .iter()
        .map(|command| {
            let journal = command
                .journal
                .as_ref()
                .unwrap_or_else(|| panic!("{}: journaled in full", command.name));
            assert_eq!(journal.mode, JournalMode::Digest, "{}", command.name);
            (command.name.as_str(), journal.keep.clone())
        })
        .collect();
    let wanted: BTreeMap<&str, Vec<String>> = pinned
        .iter()
        .map(|(name, keep)| (*name, keep.iter().map(|key| (*key).to_owned()).collect()))
        .collect();
    assert_eq!(declared, wanted);
    // One policy for each, and the reads droppable.
    let policies: Vec<&str> = JOURNAL_POLICIES.iter().map(|(name, _)| *name).collect();
    assert_eq!(policies, pinned.map(|(name, _)| name));
    assert!(
        JOURNAL_POLICIES
            .iter()
            .any(|(name, policy)| *name == "checkpoint-create"
                && *policy == umbel::JournalPolicy::Required)
    );
    assert!(
        JOURNAL_POLICIES
            .iter()
            .any(|(name, policy)| *name == "checkpoint-list"
                && *policy == umbel::JournalPolicy::Droppable)
    );
    assert!(
        JOURNAL_POLICIES
            .iter()
            .any(|(name, policy)| *name == "machine-inspect"
                && *policy == umbel::JournalPolicy::Droppable)
    );
}

#[tokio::test]
async fn a_branch_a_list_filter_and_a_refused_name_are_the_callers_text_and_reach_no_entry() {
    // Markers that look like what a caller might paste: a log line's words and a credential, in
    // each field that takes free text before the handler judges it (#3166).
    const BRANCH: &str = "fix/BRANCH-MARKER-EXAMPLE-SECRET-777";
    const REPOSITORY: &str = "LIST-REPOSITORY-MARKER EXAMPLE-SECRET-778";
    const FOR: &str = "LIST-FOR-MARKER-EXAMPLE-SECRET-779";
    let seeded = seeded();
    // A required command: its intent is written before the handler runs.
    let made = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": BRANCH }),
    )
    .await;
    assert_eq!(made["machine"]["for"], BRANCH, "the record keeps it");
    // A read that matches nothing, and one that does.
    let none = ok(
        &seeded.host,
        "machine-list",
        json!({ "repository": REPOSITORY, "for": FOR, "state": "active" }),
    )
    .await;
    assert_eq!(none["machines"], json!([]), "{none}");
    ok(
        &seeded.host,
        "machine-list",
        json!({ "repository": "example-repo", "for": BRANCH }),
    )
    .await;
    // Names the schema accepts and the host refuses: written before the handler, they would be
    // only the caller's text.
    for (command, input, code) in [
        (
            "machine-create",
            json!({ "repository": "private-repo-note", "for": "fix/a" }),
            "REPOSITORY_NOT_ALLOWED",
        ),
        (
            "machine-create",
            json!({ "repository": "example-repo", "for": "fix/b", "image": "private-image-note" }),
            "IMAGE_UNKNOWN",
        ),
        (
            "machine-create",
            json!({ "repository": "example-repo", "for": "fix/c", "size": "private-size-note" }),
            "SIZE_UNKNOWN",
        ),
        (
            "run-start",
            json!({
                "machine": "m-private-machine-note",
                "head": "3f9a2c4e5b6d7081928374a5b6c7d8e9f0a1b2c3",
                "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none" }],
            }),
            "NOT_FOUND",
        ),
    ] {
        let error = call(&seeded.host, command, input).await.error.unwrap();
        assert_eq!(error.code, code, "{command}");
    }
    let (file, ahead) = journal(&seeded);
    assert!(
        file.contains("machine-list"),
        "the journal was read: {file}"
    );
    assert!(
        ahead.contains("machine-create"),
        "the write-ahead was read: {ahead}"
    );
    let events = serde_json::to_string(&events(&seeded).await).unwrap();
    for (place, text) in [
        ("journal", &file),
        ("write-ahead", &ahead),
        ("event log", &events),
    ] {
        for marker in [
            "BRANCH-MARKER",
            "LIST-REPOSITORY-MARKER",
            "LIST-FOR-MARKER",
            "EXAMPLE-SECRET-77",
            "private-repo-note",
            "private-image-note",
            "private-size-note",
            "private-machine-note",
        ] {
            assert!(!text.contains(marker), "{place} holds `{marker}`: {text}");
        }
    }
}

#[tokio::test]
async fn a_reads_entry_keeps_only_its_kept_keys_and_no_result() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/reads").await;
    ok(&seeded.host, "host-status", json!({})).await;
    ok(&seeded.host, "machine-get", json!({ "id": id })).await;
    ok(
        &seeded.host,
        "machine-list",
        json!({ "repository": "example-repo", "for": "fix/reads", "state": "active", "limit": 5, "cursor": "m-0" }),
    )
    .await;
    ok(&seeded.host, "machine-inspect", json!({ "id": id })).await;
    for (command, kept) in [
        ("host-status", json!({})),
        ("machine-get", json!({ "id": id })),
        ("machine-list", json!({ "state": "active", "limit": 5 })),
        ("machine-inspect", json!({ "id": id })),
    ] {
        let found = entries(&seeded, command);
        let entry = found
            .last()
            .unwrap_or_else(|| panic!("no {command} entry in {}", journal(&seeded).0));
        assert_eq!(kept_of(entry), kept, "{command}: {entry}");
        // A digest keeps neither the result's data nor its text.
        let text = entry.to_string();
        for leaked in ["\"data\"", "processes", "mounts", "capacity", "credentials"] {
            assert!(!text.contains(leaked), "{command} keeps {leaked}: {entry}");
        }
    }
}

#[tokio::test]
async fn log_lines_output_files_processes_and_refused_steps_never_reach_the_journal_or_the_event_log()
 {
    let seeded = seeded();
    let id = machine(&seeded, "fix/content").await;
    seeded.runtime.head(
        HEAD,
        BTreeMap::from([(
            "validate".to_owned(),
            StepScript {
                code: Some(0),
                log: vec![LOG_LINE.to_owned()],
                ..StepScript::default()
            },
        )]),
        BTreeMap::new(),
    );
    seeded.runtime.file_text(HEAD, "report.txt", FILE_TEXT);

    // Refused: an unknown policy, and a value that looks like a credential.
    let refused = |network: &str, env: Value| {
        json!({
            "machine": id,
            "head": HEAD,
            "steps": [{ "label": "validate", "args": ["pnpm", REFUSED], "network": network, "env": env }],
        })
    };
    for (input, code) in [
        (refused("no-such-policy", json!({})), "POLICY_UNKNOWN"),
        (
            refused("none", json!({ "TOKEN": SECRET })),
            "SECRET_IN_INPUT",
        ),
    ] {
        let error = call(&seeded.host, "run-start", input).await.error.unwrap();
        assert_eq!(error.code, code);
    }

    // Accepted: its steps and outputs go into the machine and the run's record, not the journal.
    let started = ok(
        &seeded.host,
        "run-start",
        json!({
            "machine": id,
            "head": HEAD,
            "steps": [{ "label": "validate", "args": ["pnpm", ACCEPTED], "network": "none", "timeoutSeconds": 600 }],
            "outputs": [{ "name": "report", "path": "report.txt" }],
        }),
    )
    .await;
    let run = started["run"]["id"].clone();
    seeded.runtime.release_steps();
    let ended = ok(
        &seeded.host,
        "run-wait",
        json!({ "id": run, "timeoutMs": 10_000 }),
    )
    .await;
    assert_eq!(ended["run"]["state"], "passed", "{ended}");

    // Every read, so each journals its entry.
    let got = ok(&seeded.host, "run-get", json!({ "id": run })).await;
    let log = ok(&seeded.host, "run-log", json!({ "id": run })).await;
    seeded.runtime.set_processes(
        &format!("loam-os-{id}"),
        vec![Process {
            pid: 7,
            command: PROCESS.to_owned(),
            cpu_percent: 1.0,
            memory_bytes: 1,
            elapsed_seconds: Some(1),
        }],
    );
    let inspected = ok(&seeded.host, "machine-inspect", json!({ "id": id })).await;
    ok(&seeded.host, "machine-get", json!({ "id": id })).await;
    ok(&seeded.host, "machine-list", json!({})).await;
    ok(&seeded.host, "host-status", json!({})).await;
    ok(
        &seeded.host,
        "machine-destroy",
        json!({ "id": id, "reason": REASON }),
    )
    .await;

    // The test sees what it looks for: the answers carry it, labelled as the machine's word.
    let output = &got["run"]["outputs"][0];
    let sha = output["sha256"]
        .as_str()
        .unwrap_or_else(|| panic!("{got}"))
        .to_owned();
    let location = output["location"]["path"].as_str().unwrap().to_owned();
    assert_eq!(
        std::fs::read_to_string(&location).unwrap(),
        FILE_TEXT,
        "{output}"
    );
    assert_eq!(got["run"]["log"]["trust"], "content");
    assert!(log.to_string().contains(LOG_LINE), "{log}");
    assert_eq!(log["trust"], "content");
    assert!(got.to_string().contains(ACCEPTED), "{got}");
    assert!(inspected.to_string().contains(PROCESS), "{inspected}");
    assert_eq!(inspected["trust"], "content");

    let (file, ahead) = journal(&seeded);
    assert!(file.contains("run-settle"), "the journal was read: {file}");
    let events = serde_json::to_string(&events(&seeded).await).unwrap();
    assert!(
        events.contains("run-settle"),
        "the event log was read: {events}"
    );
    let location_json = serde_json::to_string(&location).unwrap();
    let location_json = location_json.trim_matches('"');
    for (place, text) in [
        ("journal", &file),
        ("write-ahead", &ahead),
        ("event log", &events),
    ] {
        for marker in [
            LOG_LINE,
            FILE_TEXT,
            REFUSED,
            ACCEPTED,
            PROCESS,
            SECRET,
            REASON,
            "report.txt",
        ] {
            assert!(!text.contains(marker), "{place} holds `{marker}`: {text}");
        }
        assert!(!text.contains(&sha), "{place} holds the output's hash");
        assert!(
            !text.contains(location_json),
            "{place} holds the output's location"
        );
    }
}

#[tokio::test]
async fn the_hosts_own_calls_show_as_service_actors_beside_callers() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/actors").await;
    let started = ok(
        &seeded.host,
        "run-start",
        json!({
            "machine": id,
            "head": "3f9a2c4e5b6d7081928374a5b6c7d8e9f0a1b2c3",
            "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none" }],
        }),
    )
    .await;
    let run = started["run"]["id"].as_str().unwrap().to_owned();
    seeded.runtime.release_steps();
    ok(
        &seeded.host,
        "run-wait",
        json!({ "id": run, "timeoutMs": 10_000 }),
    )
    .await;
    // The reaper destroys an expired machine through the same door: the registry, as the
    // `service` actor `reaper` (`clearing.rs` runs the reaper itself).
    let destroyed = call_as_service(
        &seeded.host,
        loam_os_host::reaper::REAPER,
        "machine-destroy",
        json!({ "id": id, "reason": "expired" }),
    )
    .await;
    assert!(destroyed.success, "{destroyed:?}");

    let seen: Vec<Value> = events(&seeded)
        .await
        .iter()
        .map(|event| {
            json!({
                "command": event["command"],
                "actor": event["actor"],
                "record": event["record"],
            })
        })
        .collect();
    let test = json!({ "kind": "test", "id": "journal" });
    assert_eq!(
        seen,
        [
            json!({ "command": "machine-create", "actor": test, "record": { "kind": "machine", "id": id } }),
            json!({ "command": "run-start", "actor": test, "record": { "kind": "run", "id": run } }),
            json!({ "command": "run-settle", "actor": { "kind": "service", "id": "supervisor" }, "record": { "kind": "run", "id": run } }),
            json!({ "command": "machine-destroy", "actor": { "kind": "service", "id": "reaper" }, "record": { "kind": "machine", "id": id } }),
        ]
    );
    let machine = ok(&seeded.host, "machine-get", json!({ "id": id })).await;
    assert_eq!(
        machine["machine"]["destroyedBy"],
        json!({ "kind": "service", "id": "reaper" })
    );
}

#[tokio::test]
async fn a_stop_names_its_run_and_a_change_that_was_none_projects_nothing() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/stop").await;
    // A repeat of the same machine changed nothing.
    machine(&seeded, "fix/stop").await;
    let started = ok(
        &seeded.host,
        "run-start",
        json!({
            "machine": id,
            "head": "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d",
            "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none", "timeoutSeconds": 600 }],
        }),
    )
    .await;
    let run = started["run"]["id"].as_str().unwrap().to_owned();
    seeded.runtime.release_steps();
    assert!(seeded.runtime.wait_for_a_hang(Duration::from_secs(10)));
    ok(&seeded.host, "run-stop", json!({ "id": run })).await;
    ok(&seeded.host, "run-stop", json!({ "id": run })).await;
    let stops: Vec<Value> = events(&seeded)
        .await
        .into_iter()
        .filter(|event| event["command"] == "run-stop")
        .collect();
    assert_eq!(stops.len(), 1, "{stops:?}");
    assert_eq!(stops[0]["record"], json!({ "kind": "run", "id": run }));
    let creates = events(&seeded)
        .await
        .into_iter()
        .filter(|event| event["command"] == "machine-create")
        .count();
    assert_eq!(creates, 1);
}

#[tokio::test]
async fn stops_are_carried_out_and_held_while_the_journal_is_down_and_written_when_it_returns() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/full-disk").await;
    let other = machine(&seeded, "fix/other").await;
    let started = ok(
        &seeded.host,
        "run-start",
        json!({
            "machine": id,
            "head": HEAD,
            "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none", "timeoutSeconds": 600 }],
        }),
    )
    .await;
    let run = started["run"]["id"].as_str().unwrap().to_owned();

    seeded.storage.set_down(Some("No space left on device"));
    // Nothing starts: neither a machine nor a run.
    for (name, input) in [
        (
            "machine-create",
            json!({ "repository": "example-repo", "for": "fix/new" }),
        ),
        (
            "run-start",
            json!({ "machine": other, "head": HEAD, "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none" }] }),
        ),
    ] {
        let error = call(&seeded.host, name, input).await.error.unwrap();
        assert_eq!(error.code, "JOURNAL_UNAVAILABLE", "{name}");
        assert_eq!(error.retryable, Some(true), "{name}");
    }
    // Stops are carried out, and their entries held.
    let stopped = ok(&seeded.host, "run-stop", json!({ "id": run })).await;
    assert_eq!(stopped["run"]["state"], "cancelled");
    let destroyed = ok(&seeded.host, "machine-destroy", json!({ "id": id })).await;
    assert_eq!(destroyed["destroyed"], true);
    assert!(entries(&seeded, "run-stop").is_empty());
    let status = ok(&seeded.host, "host-status", json!({})).await;
    assert_eq!(status["journal"]["writable"], false, "{status}");
    // The stop and the destroy, and the supervisor's settle of the stopped run if it came first.
    let pending = status["journal"]["pending"].as_u64().unwrap();
    assert!(pending >= 2, "{status}");

    // The journal takes writes again: the held entries are written first, in order, by the next
    // entry's write.
    seeded.storage.set_down(None);
    ok(&seeded.host, "host-status", json!({})).await;
    let status = ok(&seeded.host, "host-status", json!({})).await;
    assert_eq!(status["journal"]["pending"], 0, "{status}");
    // `writable` is the last write to the write-ahead file's (Umbel D224), so it says so once a
    // start's intent has been written again: starts take again.
    machine(&seeded, "fix/new").await;
    let status = ok(&seeded.host, "host-status", json!({})).await;
    assert_eq!(status["journal"]["writable"], true, "{status}");
    let (file, _) = journal(&seeded);
    let at = |command: &str| {
        file.lines()
            .position(|line| line.contains(&format!("\"command\":\"{command}\"")))
            .unwrap_or_else(|| panic!("no {command} entry in {file}"))
    };
    let stop = at("run-stop");
    let destroy = at("machine-destroy");
    assert!(stop < destroy, "{file}");
    // Written before the read whose write drained them.
    let read_after = file
        .lines()
        .enumerate()
        .filter(|(_, line)| line.contains("\"command\":\"host-status\""))
        .map(|(index, _)| index)
        .find(|index| *index > destroy);
    assert!(read_after.is_some(), "{file}");
    assert_eq!(entries(&seeded, "run-stop")[0]["input"]["keep"]["id"], run);
}
