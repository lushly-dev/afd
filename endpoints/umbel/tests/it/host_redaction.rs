//! The host's erasure sweep (phase 5 specification, section 8.5; step 11), through a fixture that
//! sweeps (`support/sweeper.rs`) and the memory probe that forgets: a forget notifies the
//! sweeping instance once, with the erased ids, and its sweep redacts what cites them whoever
//! may read it; the sweep is no command on any surface and the plugin's own calls carry no host
//! task; under the task only the instance's own `proposal` records are reached; a sweep that
//! fails leaves its notice, refuses the instance's next call retryably and is swept again; and a
//! notice left by a host that stopped before its sweep finished is swept when the next one opens.
use crate::support;
use afd::{Actor, ActorKind, CommandResult};
use serde_json::{Value, json};
use std::sync::atomic::Ordering;
use support::memory::{MemoryProbe, NOW};
use support::plugins::seal;
use support::sweeper::Sweeper;
use umbel::Host;
use umbel::plugins::sdk;

const SWEEP: &str = "knowledge-erasure-sweep";

fn config() -> String {
    r#"config_version = 10
default_space = "main"

[principal]
local_id = "ada"

[spaces.main]
[spaces.beta]

[plugins]
enabled = ["mem", "sweeper"]

[plugins.mem]
source = "compiled:mem"
[plugins.mem.grants.memory_write]
allow = ["main", "beta"]

[plugins.sweeper]
source = "compiled:knowledge"
[plugins.sweeper.grants.records_write]
allow = ["main", "beta"]
"#
    .to_owned()
}

fn open(dir: &std::path::Path, sweeper: &Sweeper) -> Host {
    seal(dir, |b| {
        b.with_compiled(sdk(MemoryProbe::new()))
            .with_compiled(sdk(sweeper.clone()))
            .with_clock(afd::fixed_clock(NOW))
    })
    .unwrap()
}

fn human(id: &str) -> Actor {
    Actor::new(ActorKind::Human).with_id(id)
}

async fn run(host: &Host, actor: Actor, command: &str, args: Value) -> CommandResult<Value> {
    support::call(
        host,
        actor,
        command,
        json!({ "space": "main", "args": args }),
    )
    .await
}

fn data(outcome: &CommandResult<Value>) -> Value {
    assert!(outcome.success, "{outcome:?}");
    outcome.data.clone().unwrap()
}

async fn remember(host: &Host, n: u64) -> String {
    let outcome = run(
        host,
        human("ada"),
        "mem-remember",
        json!({ "n": n, "principal": "human:ada", "text": format!("Memory text {n}.") }),
    )
    .await;
    data(&outcome)["ids"][0].as_str().unwrap().to_owned()
}

async fn forget(host: &Host, id: &str) -> CommandResult<Value> {
    run(
        host,
        human("ada"),
        "mem-change",
        json!({ "op": "forget", "ids": [id] }),
    )
    .await
}

async fn put(host: &Host, kind: &str, id: &str, cites: &[&str], access: &str) {
    let outcome = run(
        host,
        human("ada"),
        "sweeper-put",
        json!({ "kind": kind, "id": id, "access": access, "body": { "cites": cites, "text": "draft text" } }),
    )
    .await;
    data(&outcome);
}

async fn get(host: &Host, actor: Actor, kind: &str, id: &str) -> CommandResult<Value> {
    run(
        host,
        actor,
        "sweeper-get",
        json!({ "kind": kind, "id": id }),
    )
    .await
}

#[tokio::test]
async fn a_forget_sweeps_what_cites_it_and_only_the_proposals_are_reached() {
    let dir = support::workspace(&config());
    let sweeper = Sweeper::new();
    let host = open(dir.path(), &sweeper);
    let erased = remember(&host, 1).await;
    let kept = remember(&host, 2).await;
    // Bo's private draft, which ada cannot read and the sweep reaches all the same.
    put(&host, "proposal", "p-bo", &[&erased], "principal:human:bo").await;
    put(&host, "proposal", "p-kept", &[&kept], "space").await;
    put(&host, "note", "n-1", &[&erased], "space").await;
    assert!(sweeper.seen().is_empty(), "nothing erased yet");

    data(&forget(&host, &erased).await);
    let seen = sweeper.seen();
    assert_eq!(seen.len(), 1, "swept once, after the forget: {seen:?}");
    let seen = &seen[0];
    assert_eq!(seen.ids, std::slice::from_ref(&erased));
    assert_eq!(seen.command, SWEEP);
    assert_eq!(seen.space.as_deref(), Some("main"));
    assert_eq!(
        (seen.interface.as_str(), seen.actor_kind.as_str()),
        ("", ""),
        "no caller"
    );
    // Under the task: no memory, no documents, no other kind; every proposal of its own.
    let refused: Vec<(&str, &str)> = seen
        .refused
        .iter()
        .map(|(what, kind)| (what.as_str(), kind.as_str()))
        .collect();
    assert_eq!(
        refused,
        [
            ("memory", "NOT_GRANTED"),
            ("documents", "NOT_GRANTED"),
            ("note-list", "NOT_GRANTED"),
            ("lane-read", "NOT_GRANTED"),
            ("note-put", "NOT_GRANTED"),
        ]
    );
    assert_eq!(seen.listed, ["p-bo", "p-kept"]);

    // Bo's draft is redacted, the other proposal and the note are not.
    let bo = data(&get(&host, human("bo"), "proposal", "p-bo").await);
    assert_eq!(bo["body"], json!({ "redacted": true }));
    assert_eq!(
        bo["hostTask"], false,
        "a command never carries the host's task"
    );
    let other = data(&get(&host, human("ada"), "proposal", "p-kept").await);
    assert_eq!(other["body"]["text"], "draft text");
    let note = data(&get(&host, human("ada"), "note", "n-1").await);
    assert_eq!(
        note["body"]["text"], "draft text",
        "only proposals are swept"
    );
    // The notice was taken: the calls above swept nothing more.
    assert_eq!(sweeper.seen().len(), 1);
}

#[tokio::test]
async fn the_sweep_is_on_no_surface() {
    let dir = support::workspace(&config());
    let sweeper = Sweeper::new();
    let host = open(dir.path(), &sweeper);
    assert!(
        !host
            .registry()
            .list()
            .iter()
            .any(|command| command.name.contains("erasure")),
        "no registered command sweeps"
    );
    let called = support::call(&host, human("ada"), SWEEP, json!({ "space": "main" })).await;
    assert!(!called.success, "{called:?}");
    assert!(
        sweeper.seen().is_empty(),
        "no call by name reaches the sweep"
    );
}

#[tokio::test]
async fn a_failed_sweep_stays_refuses_the_next_call_and_is_swept_again() {
    let dir = support::workspace(&config());
    let sweeper = Sweeper::new();
    let host = open(dir.path(), &sweeper);
    let erased = remember(&host, 1).await;
    put(&host, "proposal", "p-1", &[&erased], "space").await;
    // The sweep after the forget fails, and so does the one before the next call.
    sweeper.fail_next.store(2, Ordering::SeqCst);
    data(&forget(&host, &erased).await);
    assert_eq!(sweeper.seen().len(), 1);
    let refused = get(&host, human("ada"), "proposal", "p-1").await;
    let error = refused
        .error
        .as_ref()
        .expect("refused while the sweep fails");
    // A busy store, in its own words: nothing tells the caller that a record was erased.
    assert_eq!(error.code, "STORE_BUSY");
    assert_eq!(error.retryable, Some(true));
    assert!(
        !format!("{error:?}").to_lowercase().contains("eras"),
        "{error:?}"
    );
    assert_eq!(sweeper.seen().len(), 2);
    // The next call sweeps it again, now successfully, and is served the redacted draft.
    let served = data(&get(&host, human("ada"), "proposal", "p-1").await);
    assert_eq!(served["body"], json!({ "redacted": true }));
    let seen = sweeper.seen();
    assert_eq!(seen.len(), 3);
    assert!(seen.iter().all(|seen| seen.ids == [erased.clone()]));
    // Taken once it succeeded.
    data(&get(&host, human("ada"), "proposal", "p-1").await);
    assert_eq!(sweeper.seen().len(), 3);
}

#[tokio::test]
async fn a_notice_left_when_the_host_stopped_is_swept_at_the_next_open() {
    let dir = support::workspace(&config());
    let erased = {
        let failing = Sweeper::new();
        failing.fail_next.store(u32::MAX, Ordering::SeqCst);
        let host = open(dir.path(), &failing);
        let erased = remember(&host, 1).await;
        put(&host, "proposal", "p-1", &[&erased], "space").await;
        data(&forget(&host, &erased).await);
        assert_eq!(failing.seen().len(), 1, "it failed, and the notice stayed");
        erased
    };
    let sweeper = Sweeper::new();
    let host = open(dir.path(), &sweeper);
    let seen = sweeper.seen();
    assert_eq!(seen.len(), 1, "swept when the host opened: {seen:?}");
    assert_eq!(seen[0].ids, [erased]);
    let served = data(&get(&host, human("ada"), "proposal", "p-1").await);
    assert_eq!(served["body"], json!({ "redacted": true }));
    assert_eq!(sweeper.seen().len(), 1, "and taken");
}

#[tokio::test]
async fn a_command_that_reads_no_draft_is_served_while_the_sweep_fails() {
    let dir = support::workspace(&config());
    let sweeper = Sweeper::new();
    let host = open(dir.path(), &sweeper);
    let erased = remember(&host, 1).await;
    put(&host, "proposal", "p-1", &[&erased], "space").await;
    sweeper.fail_next.store(u32::MAX, Ordering::SeqCst);
    data(&forget(&host, &erased).await);
    // `sweeper-put` is not one the plugin sweeps before: it runs, and tries no sweep.
    put(&host, "note", "n-2", &[], "space").await;
    assert_eq!(sweeper.seen().len(), 1, "only the drain after the forget");
    let refused = get(&host, human("ada"), "proposal", "p-1").await;
    assert_eq!(
        refused.error.as_ref().map(|e| e.code.as_str()),
        Some("STORE_BUSY")
    );
}

#[tokio::test]
async fn an_instance_disabled_through_a_forget_sweeps_it_when_enabled_again() {
    let full = config();
    let without = full[..full.find("[plugins.sweeper]").unwrap()]
        .replace(r#"enabled = ["mem", "sweeper"]"#, r#"enabled = ["mem"]"#);
    let dir = support::workspace(&without);
    let erased = {
        let host = seal(dir.path(), |b| {
            b.with_compiled(sdk(MemoryProbe::new()))
                .with_clock(afd::fixed_clock(NOW))
        })
        .unwrap();
        let erased = remember(&host, 1).await;
        data(&forget(&host, &erased).await);
        erased
    };
    std::fs::write(dir.path().join("umbel.toml"), config()).unwrap();
    let sweeper = Sweeper::new();
    let _host = open(dir.path(), &sweeper);
    let seen = sweeper.seen();
    assert_eq!(seen.len(), 1, "swept at open: {seen:?}");
    assert_eq!(seen[0].ids, [erased]);
}

#[tokio::test]
async fn a_plugin_that_is_not_knowledge_is_never_swept() {
    let dir = support::workspace(&config().replace("compiled:knowledge", "compiled:sweeper"));
    let impostor = Sweeper::impostor();
    let host = open(dir.path(), &impostor);
    let erased = remember(&host, 1).await;
    put(&host, "proposal", "p-1", &[&erased], "space").await;
    data(&forget(&host, &erased).await);
    data(&get(&host, human("ada"), "proposal", "p-1").await);
    assert!(
        impostor.seen().is_empty(),
        "it asked to sweep, and was given nothing"
    );
}
