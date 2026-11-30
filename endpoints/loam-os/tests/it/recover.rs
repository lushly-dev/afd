//! The host's rebuild from its records and the runtime (M1 step 7, #2919): at its start, a run
//! in flight is settled from the exit codes the runtime kept, or lost, never passed; the journal's
//! intents with no outcome are reconciled with what their effect left; while the runtime cannot
//! be reached a run in flight stays `running`, and it is settled once the runtime answers; and a
//! `run-settle` whose record could not be written is written once it can (the proposal's The
//! record and jobs 10 and 14).
use std::time::Duration;

use afd::CommandResult;
use loam_os_host::records::{MachineState, Records, RunState};
use loam_os_host::recover::{LOST_AT_START, LOST_TO_MACHINE, LOST_TO_RUNTIME};
use loam_os_host::runtime::Runtime;
use serde_json::{Value, json};

use crate::support::call_as;
use crate::support::fakes::{FlakyStorage, StepScript};
use crate::support::fixture::{self, Seeded};

/// A head the fixture's source holds; its steps pass.
const PASSES: &str = "3f9a2c4e5b6d7081928374a5b6c7d8e9f0a1b2c3";

async fn call(host: &umbel::Host, name: &str, input: Value) -> CommandResult<Value> {
    call_as(host, "recover", name, input).await
}

async fn ok(host: &umbel::Host, name: &str, input: Value) -> Value {
    let result = call(host, name, input).await;
    assert!(result.success, "{name}: {result:?}");
    result.data.unwrap()
}

/// The base fixture with `machines` in place of its own: what an earlier host left.
fn left(machines: Value) -> Value {
    let mut fixture = fixture::read("host");
    fixture["machines"] = machines;
    fixture
}

fn steps(labels: &[&str]) -> Value {
    Value::from(
        labels
            .iter()
            .map(|label| json!({ "label": label, "args": ["pnpm", label], "network": "none" }))
            .collect::<Vec<_>>(),
    )
}

/// Every event `event-list` gives.
async fn events(seeded: &Seeded) -> Vec<Value> {
    let data = ok(
        &seeded.host,
        "event-list",
        json!({ "consumer": "recover-test", "limit": 100 }),
    )
    .await;
    data["events"].as_array().unwrap().clone()
}

/// Wait until `check` holds, or fail after ten seconds saying `what`.
async fn eventually(what: &str, mut check: impl FnMut() -> bool) {
    let until = std::time::Instant::now() + Duration::from_secs(10);
    while !check() {
        assert!(std::time::Instant::now() < until, "{what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn a_restart_settles_each_run_in_flight_from_what_the_runtime_kept_or_as_lost() {
    let seeded = fixture::seed(&left(json!([
        {
            "id": "m-01", "repository": "example-repo", "for": "fix/a", "size": "standard",
            "runtime": { "present": true, "exits": { "install": 0, "validate": 1 } },
            "runs": [{ "id": "r-01", "head": PASSES, "stateBeforeRestart": "running", "steps": steps(&["install", "validate"]) }],
        },
        {
            "id": "m-02", "repository": "example-repo", "for": "fix/b", "size": "standard",
            "runtime": { "present": true, "exits": { "install": 0 } },
            "runs": [{ "id": "r-02", "head": PASSES, "stateBeforeRestart": "running", "steps": steps(&["install", "validate"]) }],
        },
        {
            "id": "m-03", "repository": "example-repo", "for": "fix/c", "size": "standard",
            "runtime": { "present": true },
            "runs": [{ "id": "r-03", "head": PASSES, "state": "passed", "steps": steps(&["validate"]) }],
        },
    ])));
    seeded.started().await;

    // Every step's code was kept: settled from them, and said so. One failed: the branch's.
    let failed = ok(&seeded.host, "run-get", json!({ "id": "r-01" })).await["run"].clone();
    assert_eq!(failed["state"], "failed", "{failed}");
    assert_eq!(failed["recovered"], true);
    assert_eq!(failed["failed"], "validate");
    assert_eq!(failed["fault"], "branch");
    assert_eq!(failed["steps"][0]["code"], 0);
    assert_eq!(failed["steps"][1]["code"], 1);
    // The second step's code was not kept: it had not ended, so the run is lost, never passed.
    let lost = ok(&seeded.host, "run-get", json!({ "id": "r-02" })).await["run"].clone();
    assert_eq!(lost["state"], "lost", "{lost}");
    assert_eq!(lost["fault"], "host");
    assert_eq!(lost["reason"], LOST_AT_START);
    assert!(lost.get("recovered").is_none(), "{lost}");
    assert!(lost["endedAt"].is_string(), "{lost}");
    // A wait on it returns at once.
    let started = std::time::Instant::now();
    let waited = ok(
        &seeded.host,
        "run-wait",
        json!({ "id": "r-02", "timeoutMs": 20_000 }),
    )
    .await;
    assert_eq!(waited["waitExpired"], false);
    assert!(started.elapsed() < Duration::from_secs(5));
    // A run that had ended is as it was.
    let passed = ok(&seeded.host, "run-get", json!({ "id": "r-03" })).await["run"].clone();
    assert_eq!(passed["state"], "passed");
    assert!(passed.get("recovered").is_none(), "{passed}");

    // Both machines are ready again, with nothing of their runs left running in them.
    for id in ["m-01", "m-02", "m-03"] {
        let machine = ok(&seeded.host, "machine-get", json!({ "id": id })).await["machine"].clone();
        assert_eq!(machine["state"], "ready", "{machine}");
    }
    let stopped = seeded.runtime.stopped();
    assert!(stopped.contains(&"loam-os-m-01".to_owned()), "{stopped:?}");
    assert!(stopped.contains(&"loam-os-m-02".to_owned()), "{stopped:?}");
    assert!(!stopped.contains(&"loam-os-m-03".to_owned()), "{stopped:?}");

    // The host says when it restarted, and its rebuild is the supervisor's own call in the log.
    let status = ok(&seeded.host, "host-status", json!({})).await;
    assert!(status["host"]["restartedAt"].is_string(), "{status}");
    let rebuilds: Vec<Value> = events(&seeded)
        .await
        .into_iter()
        .filter(|event| event["command"] == "host-recover")
        .collect();
    assert_eq!(rebuilds.len(), 1, "{rebuilds:?}");
    assert_eq!(
        rebuilds[0]["actor"],
        json!({ "kind": "service", "id": "supervisor" })
    );
}

#[tokio::test]
async fn a_host_that_starts_with_nothing_in_flight_rebuilds_nothing_and_says_no_restart() {
    let seeded = fixture::seed(&fixture::load("fixtures/full.json", Some("host.json")));
    seeded.started().await;
    assert!(!seeded.supervision.rebuild_due());
    assert_eq!(seeded.supervision.rebuilds(), 0);
    let status = ok(&seeded.host, "host-status", json!({})).await;
    assert!(status["host"].get("restartedAt").is_none(), "{status}");
    assert!(
        !events(&seeded)
            .await
            .iter()
            .any(|event| event["command"] == "host-recover")
    );
}

#[tokio::test]
async fn a_machine_whose_container_is_gone_is_broken_and_takes_no_run() {
    let seeded = fixture::seed(&left(json!([
        {
            "id": "m-01", "repository": "example-repo", "for": "fix/a", "size": "standard",
            "runtime": { "present": false },
            "runs": [{ "id": "r-01", "head": PASSES, "stateBeforeRestart": "running", "steps": steps(&["validate"]) }],
        },
    ])));
    seeded.started().await;
    let machine = ok(&seeded.host, "machine-get", json!({ "id": "m-01" })).await["machine"].clone();
    assert_eq!(machine["state"], "broken", "{machine}");
    assert!(
        machine["reason"]
            .as_str()
            .unwrap()
            .contains("machine-destroy")
    );
    let error = call(
        &seeded.host,
        "run-start",
        json!({ "machine": "m-01", "head": PASSES, "steps": steps(&["validate"]) }),
    )
    .await
    .error
    .unwrap();
    assert_eq!(error.code, "MACHINE_NOT_READY");
    assert!(
        error
            .suggestion
            .as_deref()
            .unwrap()
            .contains("machine-destroy")
    );
}

/// The intent an earlier host wrote for its call to `command`, and no outcome: what a host that
/// stopped in the middle of the call left in its write-ahead file. Made by a real host's call,
/// whose outcome is then left out.
async fn intent_of(command: &str, input: Value) -> (Value, Value) {
    let earlier = fixture::seed(&fixture::read("host"));
    let result = call(&earlier.host, command, input).await;
    assert!(result.success, "{result:?}");
    let intent = earlier
        .storage
        .ahead()
        .into_iter()
        .find(|record| record["kind"] == "intent" && record["command"] == command)
        .unwrap();
    (intent, result.data.unwrap())
}

#[tokio::test]
async fn a_create_that_stopped_before_its_record_leaves_nothing_behind_after_a_restart() {
    let (intent, made) = intent_of(
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/a" }),
    )
    .await;
    let id = made["machine"]["id"].as_str().unwrap().to_owned();
    let dispatch = intent["dispatchId"].as_str().unwrap().to_owned();
    let storage = FlakyStorage::default();
    storage.hold_ahead(std::slice::from_ref(&intent));
    // The runtime holds what the create made of the machine, labelled with its call, and no
    // record names it; and a machine of another workspace's host on the same runtime, which this
    // host's records do not name either, made by a call of that host's.
    // This host's own machines stay as they are: one recorded with its objects, and one destroyed.
    let mut fixture = left(json!([
        { "id": "m-01", "repository": "example-repo", "for": "fix/kept", "size": "standard" },
        { "id": "m-02", "repository": "example-repo", "for": "fix/gone", "size": "standard", "state": "destroyed" },
    ]));
    fixture["runtime"] = json!({ "unlisted": [
        { "kind": "container", "name": format!("loam-os-{id}"), "madeBy": dispatch },
        { "kind": "volume", "name": format!("loam-os-{id}-work"), "madeBy": dispatch },
        { "kind": "volume", "name": format!("loam-os-{id}-build"), "madeBy": dispatch },
        { "kind": "volume", "name": "loam-os-cache-example-repo" },
        { "kind": "container", "name": "loam-os-m-otherhost1", "madeBy": "another-hosts-call" },
        { "kind": "volume", "name": "loam-os-m-otherhost1-work", "madeBy": "another-hosts-call" },
        { "kind": "container", "name": "loam-os-m-otherhost2" },
    ] });
    // The first removal fails: the rebuild is the runtime's to finish, and is tried again.
    fixture["host"]["runtime"]["removalError"] = json!("device or resource busy");
    let seeded = fixture::seed_over(&fixture, storage, |plugin| plugin);
    seeded.started().await;
    assert!(
        seeded.supervision.rebuild_due(),
        "a failed removal is retried"
    );
    seeded.runtime.fail_removals(None);
    eventually("the rebuild removes what the dead create made", || {
        !seeded.supervision.rebuild_due()
    })
    .await;
    let labelled = seeded.runtime.labelled().unwrap();
    // The other host's machines stay, and so does the shared cache, which is no machine's.
    assert_eq!(
        labelled.containers,
        [
            "loam-os-m-01",
            "loam-os-m-otherhost1",
            "loam-os-m-otherhost2"
        ],
        "{labelled:?}"
    );
    assert_eq!(
        labelled.volumes,
        [
            "loam-os-cache-example-repo",
            "loam-os-m-01-build",
            "loam-os-m-01-work",
            "loam-os-m-otherhost1-work"
        ]
    );
    assert_eq!(seeded.records.machines().unwrap().len(), 2);
    assert_eq!(
        seeded.records.machine("m-01").unwrap().unwrap().state,
        MachineState::Ready
    );
    // The host restarted over what a crashed create left.
    let status = ok(&seeded.host, "host-status", json!({})).await;
    assert!(status["host"]["restartedAt"].is_string(), "{status}");
    // The rebuild's report ties the intent to what it made: no machine.
    let report = loam_os_host::call_as_service(
        &seeded.host,
        "supervisor",
        "host-recover",
        json!({ "after": "start" }),
    )
    .await
    .data
    .unwrap();
    assert_eq!(
        report["intents"][0]["dispatchId"],
        json!(dispatch),
        "{report}"
    );
    assert_eq!(report["intents"][0]["made"], Value::Null, "{report}");
}

#[tokio::test]
async fn a_later_start_over_the_same_intent_changes_nothing_and_says_no_restart() {
    let (intent, _) = intent_of(
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/a" }),
    )
    .await;
    // Umbel reports the intent at every start; the first rebuild removed what it made, so a later
    // host finds nothing of it.
    let storage = FlakyStorage::default();
    storage.hold_ahead(std::slice::from_ref(&intent));
    let seeded = fixture::seed_over(
        &left(json!([
            { "id": "m-01", "repository": "example-repo", "for": "fix/kept", "size": "standard" },
        ])),
        storage,
        |plugin| plugin,
    );
    seeded.started().await;
    let status = ok(&seeded.host, "host-status", json!({})).await;
    assert!(status["host"].get("restartedAt").is_none(), "{status}");
    assert!(!seeded.supervision.rebuild_due());
    assert_eq!(
        seeded.runtime.labelled().unwrap().containers,
        ["loam-os-m-01"]
    );
    // Its rebuild changed nothing, so it projected no event.
    assert!(
        !events(&seeded)
            .await
            .iter()
            .any(|event| event["command"] == "host-recover")
    );
}

#[tokio::test]
async fn a_create_made_by_this_host_carries_its_call_and_the_cache_does_not() {
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.started().await;
    let id = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/a" }),
    )
    .await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let dispatch = seeded
        .records
        .machine(&id)
        .unwrap()
        .unwrap()
        .dispatch_id
        .expect("the record keeps its call's dispatch id");
    let made = seeded.runtime.made_by(&dispatch).unwrap();
    assert_eq!(made.containers, [format!("loam-os-{id}")]);
    assert_eq!(
        made.volumes,
        [format!("loam-os-{id}-build"), format!("loam-os-{id}-work")]
    );
}

#[tokio::test]
async fn a_create_that_stopped_after_its_record_keeps_its_machine() {
    let (intent, made) = intent_of(
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/a" }),
    )
    .await;
    let id = made["machine"]["id"].as_str().unwrap().to_owned();
    let storage = FlakyStorage::default();
    storage.hold_ahead(std::slice::from_ref(&intent));
    // The record was written, with the call's dispatch id, before the host stopped.
    let seeded = fixture::seed_over(
        &left(json!([
            { "id": id, "repository": "example-repo", "for": "fix/a", "size": "standard", "dispatchId": intent["dispatchId"] },
        ])),
        storage,
        |plugin| plugin,
    );
    seeded.started().await;
    // Nothing was due: the intent's machine is recorded, and stays as it was.
    assert_eq!(seeded.supervision.rebuilds(), 0);
    let record = seeded.records.machine(&id).unwrap().unwrap();
    assert_eq!(record.state, MachineState::Ready);
    assert_eq!(record.dispatch_id.as_deref(), intent["dispatchId"].as_str());
    assert_eq!(seeded.runtime.labelled().unwrap().containers.len(), 1);
}

/// A `run-start` intent with no outcome, under `dispatch`: what a host that stopped inside the
/// call left, written by a real host's call.
async fn run_start_intent(dispatch: &str) -> Value {
    let earlier = fixture::seed(&fixture::read("host"));
    let machine = ok(
        &earlier.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/a" }),
    )
    .await["machine"]["id"]
        .clone();
    ok(
        &earlier.host,
        "run-start",
        json!({ "machine": machine, "head": PASSES, "steps": steps(&["validate"]) }),
    )
    .await;
    let mut intent = earlier
        .storage
        .ahead()
        .into_iter()
        .find(|record| record["kind"] == "intent" && record["command"] == "run-start")
        .unwrap();
    intent["dispatchId"] = json!(dispatch);
    intent
}

async fn start_report(seeded: &Seeded) -> Value {
    loam_os_host::call_as_service(
        &seeded.host,
        "supervisor",
        "host-recover",
        json!({ "after": "start" }),
    )
    .await
    .data
    .unwrap()
}

#[tokio::test]
async fn a_run_start_that_stopped_before_its_run_leaves_its_machine_ready() {
    let storage = FlakyStorage::default();
    storage.hold_ahead(&[run_start_intent("d-no-run").await]);
    // The run-start marked its machine busy and stopped before the run's record.
    let seeded = fixture::seed_over(
        &left(json!([
            { "id": "m-01", "repository": "example-repo", "for": "fix/a", "size": "standard", "state": "busy" },
        ])),
        storage,
        |plugin| plugin,
    );
    seeded.started().await;
    let machine = ok(&seeded.host, "machine-get", json!({ "id": "m-01" })).await["machine"].clone();
    assert_eq!(machine["state"], "ready", "{machine}");
    assert!(seeded.records.runs().unwrap().is_empty());
    let report = start_report(&seeded).await;
    assert_eq!(report["intents"][0]["command"], "run-start", "{report}");
    assert_eq!(report["intents"][0]["dispatchId"], "d-no-run", "{report}");
    assert_eq!(report["intents"][0]["made"], Value::Null, "{report}");
    // It takes a run again.
    ok(
        &seeded.host,
        "run-start",
        json!({ "machine": "m-01", "head": PASSES, "steps": steps(&["validate"]) }),
    )
    .await;
}

#[tokio::test]
async fn a_run_start_that_stopped_before_it_changed_anything_needs_no_rebuild() {
    let storage = FlakyStorage::default();
    storage.hold_ahead(&[run_start_intent("d-nothing").await]);
    let seeded = fixture::seed_over(
        &left(json!([
            { "id": "m-01", "repository": "example-repo", "for": "fix/a", "size": "standard" },
        ])),
        storage,
        |plugin| plugin,
    );
    seeded.started().await;
    // Nothing to account for: no rebuild, so no entry for one while a journal is down.
    assert_eq!(seeded.supervision.rebuilds(), 0);
    let report = start_report(&seeded).await;
    assert_eq!(report["changed"], false, "{report}");
    assert_eq!(report["intents"][0]["made"], Value::Null, "{report}");
}

#[tokio::test]
async fn a_run_start_intent_finds_its_run_by_its_dispatch_id() {
    let storage = FlakyStorage::default();
    storage.hold_ahead(&[run_start_intent("d-with-run").await]);
    // Two runs in flight of the same commits on two machines; the intent made only one.
    let seeded = fixture::seed_over(
        &left(json!([
            {
                "id": "m-01", "repository": "example-repo", "for": "fix/a", "size": "standard",
                "runs": [{ "id": "r-01", "head": PASSES, "stateBeforeRestart": "running", "dispatchId": "d-with-run", "steps": steps(&["validate"]) }],
            },
            {
                "id": "m-02", "repository": "example-repo", "for": "fix/b", "size": "standard",
                "runs": [{ "id": "r-02", "head": PASSES, "stateBeforeRestart": "running", "dispatchId": "d-other", "steps": steps(&["validate"]) }],
            },
        ])),
        storage,
        |plugin| plugin,
    );
    seeded.started().await;
    let report = start_report(&seeded).await;
    assert_eq!(report["intents"][0]["dispatchId"], "d-with-run", "{report}");
    assert_eq!(report["intents"][0]["made"], "r-01", "{report}");
    for run in ["r-01", "r-02"] {
        assert_eq!(
            seeded.records.run(run).unwrap().unwrap().state,
            RunState::Lost
        );
    }
}

#[tokio::test]
async fn a_ready_machine_whose_container_is_gone_takes_no_run() {
    // Nothing was in flight, so the start rebuilds nothing; run-start finds the container gone.
    let seeded = fixture::seed(&left(json!([
        { "id": "m-01", "repository": "example-repo", "for": "fix/a", "size": "standard", "runtime": { "present": false } },
    ])));
    seeded.started().await;
    assert_eq!(seeded.supervision.rebuilds(), 0);
    let error = call(
        &seeded.host,
        "run-start",
        json!({ "machine": "m-01", "head": PASSES, "steps": steps(&["validate"]) }),
    )
    .await
    .error
    .unwrap();
    assert_eq!(error.code, "MACHINE_NOT_READY", "{error:?}");
    assert_eq!(error.details.as_ref().unwrap()["container"], "missing");
    assert!(
        error
            .suggestion
            .as_deref()
            .unwrap()
            .contains("machine-destroy")
    );
    assert!(seeded.runtime.ran().is_empty(), "nothing ran");
    // The record says so from now on, and the branch's next create replaces it.
    let machine = ok(&seeded.host, "machine-get", json!({ "id": "m-01" })).await["machine"].clone();
    assert_eq!(machine["state"], "broken", "{machine}");
    let created = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/a" }),
    )
    .await;
    assert_eq!(created["created"], true, "{created}");
    assert_ne!(created["machine"]["id"], "m-01");
}

#[tokio::test]
async fn a_ready_machine_its_engine_left_stopped_is_started_again_for_its_run() {
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.started().await;
    let machine = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/a" }),
    )
    .await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    // The runtime's own computer restarted: every container is there, and stopped.
    seeded.runtime.restart_engine();
    let container = format!("loam-os-{machine}");
    assert!(!seeded.runtime.running(&container).unwrap());
    let run = ok(
        &seeded.host,
        "run-start",
        json!({ "machine": machine, "head": PASSES, "steps": steps(&["validate"]) }),
    )
    .await["run"]["id"]
        .clone();
    assert!(seeded.runtime.running(&container).unwrap());
    seeded.runtime.release_steps();
    let waited = ok(
        &seeded.host,
        "run-wait",
        json!({ "id": run, "timeoutMs": 10_000 }),
    )
    .await;
    assert_eq!(waited["run"]["state"], "passed", "{waited}");
}

#[tokio::test]
async fn a_machine_whose_leftovers_cannot_be_stopped_is_broken_not_freed() {
    let mut fixture = left(json!([
        {
            "id": "m-01", "repository": "example-repo", "for": "fix/a", "size": "standard",
            "runs": [{ "id": "r-01", "head": PASSES, "stateBeforeRestart": "running", "steps": steps(&["validate"]) }],
        },
    ]));
    fixture["host"]["runtime"]["stopError"] = json!("the engine did not answer the restart");
    let seeded = fixture::seed(&fixture);
    seeded.started().await;
    assert_eq!(
        seeded.records.run("r-01").unwrap().unwrap().state,
        RunState::Lost
    );
    let machine = seeded.records.machine("m-01").unwrap().unwrap();
    assert_eq!(machine.state, MachineState::Broken, "{machine:?}");
    assert!(
        machine
            .reason
            .as_deref()
            .unwrap()
            .contains("machine-destroy"),
        "{machine:?}"
    );
}

#[tokio::test]
async fn a_step_whose_machine_stopped_under_it_is_never_the_branchs_failure() {
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.started().await;
    let machine = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/a" }),
    )
    .await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    seeded.runtime.script(
        &format!("loam-os-{machine}"),
        [StepScript {
            hangs: true,
            ..StepScript::default()
        }],
    );
    let run = ok(
        &seeded.host,
        "run-start",
        json!({ "machine": machine, "head": PASSES, "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none", "timeoutSeconds": 600 }] }),
    )
    .await["run"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    seeded.runtime.release_steps_to_hang();
    assert!(
        tokio::task::spawn_blocking({
            let runtime = std::sync::Arc::clone(&seeded.runtime);
            move || runtime.wait_for_a_hang(Duration::from_secs(10))
        })
        .await
        .unwrap()
    );
    // The engine restarts at once: the step's `exec` ends non-zero, and the runtime answers
    // throughout, so only the stopped container says the step's end was not seen.
    seeded.runtime.restart_engine();
    eventually("the rebuild settles the run as lost", || {
        seeded
            .records
            .run(&run)
            .unwrap()
            .is_some_and(|run| run.state == RunState::Lost)
    })
    .await;
    let lost = ok(&seeded.host, "run-get", json!({ "id": run })).await["run"].clone();
    assert_eq!(lost["fault"], "host", "{lost}");
    assert_eq!(lost["reason"], LOST_TO_MACHINE);
    // The rebuild started the machine again, and it takes the next run.
    assert!(
        seeded
            .runtime
            .running(&format!("loam-os-{machine}"))
            .unwrap()
    );
    let machine =
        ok(&seeded.host, "machine-get", json!({ "id": machine })).await["machine"].clone();
    assert_eq!(machine["state"], "ready", "{machine}");
}

#[tokio::test]
async fn a_run_in_flight_stays_running_while_the_runtime_is_away_and_is_settled_when_it_returns() {
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.started().await;
    let machine = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/a" }),
    )
    .await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    // A second machine, idle, for a run-start that reaches the runtime.
    let idle = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/idle" }),
    )
    .await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let container = format!("loam-os-{machine}");
    seeded.runtime.script(
        &container,
        [StepScript {
            hangs: true,
            ..StepScript::default()
        }],
    );
    let run = ok(
        &seeded.host,
        "run-start",
        json!({ "machine": machine, "head": PASSES, "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none", "timeoutSeconds": 600 }] }),
    )
    .await["run"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    seeded.runtime.release_steps_to_hang();
    assert!(
        tokio::task::spawn_blocking({
            let runtime = std::sync::Arc::clone(&seeded.runtime);
            move || runtime.wait_for_a_hang(Duration::from_secs(10))
        })
        .await
        .unwrap()
    );

    // The engine goes away under the step: the step's `exec` ends, and the run stays running.
    seeded.runtime.set_version(None);
    eventually("the supervisor sees the runtime go", || {
        seeded.supervision.rebuild_due()
    })
    .await;
    let seen = seeded.supervision.rebuilds();
    eventually("a rebuild is tried while the runtime is away", || {
        seeded.supervision.rebuilds() > seen
    })
    .await;
    let running = ok(&seeded.host, "run-get", json!({ "id": run })).await["run"].clone();
    assert_eq!(running["state"], "running", "{running}");
    assert!(seeded.supervision.rebuild_due(), "it is tried again");
    // Nothing new starts meanwhile, and the refusals say it is the host's trouble.
    for (name, input) in [
        (
            "machine-create",
            json!({ "repository": "example-repo", "for": "fix/b" }),
        ),
        (
            "run-start",
            json!({ "machine": idle, "head": PASSES, "steps": steps(&["validate"]) }),
        ),
    ] {
        let error = call(&seeded.host, name, input).await.error.unwrap();
        assert_eq!(error.code, "RUNTIME_UNAVAILABLE", "{name}: {error:?}");
        assert_eq!(error.retryable, Some(true), "{name}");
    }

    // The runtime returns: it kept no end of the step, so the run is lost, the host's fault.
    seeded.runtime.set_version(Some(fixture::RUNTIME_VERSION));
    eventually(
        "the rebuild settles the run once the runtime answers",
        || {
            // The run record turns lost inside `host-recover`, before the supervisor marks the
            // rebuild done, so wait for both rather than read `rebuild_due` in between.
            seeded
                .records
                .run(&run)
                .unwrap()
                .is_some_and(|run| run.state == RunState::Lost)
                && !seeded.supervision.rebuild_due()
        },
    )
    .await;
    let lost = ok(&seeded.host, "run-get", json!({ "id": run })).await["run"].clone();
    assert_eq!(lost["fault"], "host", "{lost}");
    assert_eq!(lost["reason"], LOST_TO_RUNTIME);
    let machine =
        ok(&seeded.host, "machine-get", json!({ "id": machine })).await["machine"].clone();
    assert_eq!(machine["state"], "ready", "{machine}");
    // The host did not restart.
    let status = ok(&seeded.host, "host-status", json!({})).await;
    assert!(status["host"].get("restartedAt").is_none(), "{status}");
}

#[tokio::test]
async fn an_end_whose_record_could_not_be_written_is_written_once_it_can() {
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.started().await;
    let machine = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/a" }),
    )
    .await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let run = ok(
        &seeded.host,
        "run-start",
        json!({ "machine": machine, "head": PASSES, "steps": steps(&["install", "validate"]) }),
    )
    .await["run"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    // The disk under the records fills as the run ends: its settle cannot be written.
    seeded
        .records
        .set_runs_unwritable(Some("No space left on device"));
    seeded.runtime.release_steps();
    // The supervisor tries five times, two seconds apart, then holds it for its beats.
    let until = std::time::Instant::now() + Duration::from_secs(30);
    while seeded.supervision.settles_held() == 0 {
        assert!(
            std::time::Instant::now() < until,
            "the settle was never held"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(
        seeded.records.run(&run).unwrap().unwrap().state,
        RunState::Running
    );
    // A rebuild now leaves it alone: this host holds what it saw of the run.
    let rebuilt = loam_os_host::call_as_service(
        &seeded.host,
        "supervisor",
        "host-recover",
        json!({ "after": "runtime" }),
    )
    .await;
    assert!(rebuilt.success, "{rebuilt:?}");
    assert_eq!(rebuilt.data.unwrap()["runs"], json!([]));
    assert_eq!(
        seeded.records.run(&run).unwrap().unwrap().state,
        RunState::Running
    );
    seeded.records.set_runs_unwritable(None);
    eventually(
        "the held settle is written once the records take it",
        || {
            seeded
                .records
                .run(&run)
                .unwrap()
                .is_some_and(|run| run.state == RunState::Passed)
        },
    )
    .await;
    let machine =
        ok(&seeded.host, "machine-get", json!({ "id": machine })).await["machine"].clone();
    assert_eq!(machine["state"], "ready", "{machine}");
}

#[tokio::test]
async fn host_recover_is_the_supervisors_alone() {
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.started().await;
    let error = call(&seeded.host, "host-recover", json!({ "after": "start" }))
        .await
        .error
        .unwrap();
    assert_eq!(error.code, "FORBIDDEN", "{error:?}");
    let manifest =
        umbel::plugins::Manifest::parse(loam_os_host::MANIFEST, "manifests/compiled.toml").unwrap();
    let recover = manifest
        .commands
        .iter()
        .find(|command| command.name == "host-recover")
        .unwrap();
    assert!(
        !recover.expose.mcp
            && !recover.expose.agent
            && !recover.expose.cli
            && !recover.expose.palette
    );
    // As the supervisor, with nothing to account for, it changes nothing.
    let result = loam_os_host::call_as_service(
        &seeded.host,
        "supervisor",
        "host-recover",
        json!({ "after": "runtime" }),
    )
    .await;
    assert!(result.success, "{result:?}");
    assert_eq!(result.data.unwrap()["changed"], false);
}

/// A machine of the base fixture's size with one run in flight, whose runtime kept `exits` and
/// whose container holds `disk_bytes` and saw `oom_kills` kills at its memory limit.
fn in_flight(exits: Value, disk_bytes: u64, oom_kills: u64) -> Value {
    left(json!([
        {
            "id": "m-01", "repository": "example-repo", "for": "fix/a", "size": "standard",
            "runtime": { "present": true, "exits": exits, "diskBytes": disk_bytes, "oomKills": oom_kills },
            "runs": [{ "id": "r-01", "head": PASSES, "stateBeforeRestart": "running", "steps": steps(&["install", "validate"]) }],
        },
    ]))
}

#[tokio::test]
async fn kept_codes_of_zero_pass_a_run_only_within_its_limits() {
    // The standard size gives 60 GB: a last step that exited 0 after it wrote past that was over
    // its limit, as the supervisor would have found at the step's end.
    let seeded = fixture::seed(&in_flight(
        json!({ "install": 0, "validate": 0 }),
        61_000_000_000,
        0,
    ));
    seeded.started().await;
    let run = ok(&seeded.host, "run-get", json!({ "id": "r-01" })).await["run"].clone();
    assert_eq!(run["state"], "over-limit", "{run}");
    assert_eq!(run["limit"], "disk", "{run}");
    assert_eq!(run["fault"], "branch", "{run}");
    assert_eq!(run["recovered"], true, "{run}");

    // A process killed at the memory limit: which step's, nothing says, so it is lost.
    let seeded = fixture::seed(&in_flight(json!({ "install": 0, "validate": 0 }), 0, 1));
    seeded.started().await;
    let run = ok(&seeded.host, "run-get", json!({ "id": "r-01" })).await["run"].clone();
    assert_eq!(run["state"], "lost", "{run}");

    // Within both, the kept codes pass it.
    let seeded = fixture::seed(&in_flight(json!({ "install": 0, "validate": 0 }), 1_000, 0));
    seeded.started().await;
    let run = ok(&seeded.host, "run-get", json!({ "id": "r-01" })).await["run"].clone();
    assert_eq!(run["state"], "passed", "{run}");
}

#[tokio::test]
async fn a_runtime_that_goes_away_during_the_rebuild_leaves_its_run_running() {
    let mut fixture = in_flight(json!({}), 0, 0);
    fixture["host"]["runtime"]["awayAtTheNextStop"] = json!(true);
    let seeded = fixture::seed(&fixture);
    seeded.started().await;
    // The stop found the runtime gone: not a refusal of the stop, so nothing is settled on it.
    assert_eq!(
        seeded.records.run("r-01").unwrap().unwrap().state,
        RunState::Running
    );
    let machine = seeded.records.machine("m-01").unwrap().unwrap();
    assert_ne!(machine.state, MachineState::Broken, "{machine:?}");
    assert!(seeded.supervision.rebuild_due());
    seeded.runtime.set_version(Some(fixture::RUNTIME_VERSION));
    eventually(
        "the rebuild settles the run once the runtime answers",
        || {
            seeded
                .records
                .run("r-01")
                .unwrap()
                .is_some_and(|run| run.state == RunState::Lost)
        },
    )
    .await;
    assert_eq!(
        seeded.records.machine("m-01").unwrap().unwrap().state,
        MachineState::Ready
    );
}

/// A machine for `branch` with a run whose one step hangs; the run's id and the machine's.
async fn hanging_run(seeded: &Seeded, branch: &str, timeout_seconds: u64) -> (String, String) {
    let machine = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": branch }),
    )
    .await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    seeded.runtime.script(
        &format!("loam-os-{machine}"),
        [StepScript {
            hangs: true,
            ..StepScript::default()
        }],
    );
    let run = ok(
        &seeded.host,
        "run-start",
        json!({ "machine": machine, "head": PASSES, "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none", "timeoutSeconds": timeout_seconds }] }),
    )
    .await["run"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    (run, machine)
}

#[tokio::test]
async fn a_stop_the_runtime_did_not_confirm_keeps_its_machine_until_the_rebuild_stops_it() {
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.started().await;
    let (run, machine) = hanging_run(&seeded, "fix/a", 600).await;
    seeded.runtime.release_steps_to_hang();
    assert!(
        tokio::task::spawn_blocking({
            let runtime = std::sync::Arc::clone(&seeded.runtime);
            move || runtime.wait_for_a_hang(Duration::from_secs(10))
        })
        .await
        .unwrap()
    );
    // The runtime goes away: the run is left to the rebuild, with no supervisor to stop it.
    seeded.runtime.set_version(None);
    eventually("the supervisor lets the run go", || {
        seeded.supervision.rebuild_due()
    })
    .await;
    let stopped = call(&seeded.host, "run-stop", json!({ "id": run })).await;
    assert!(stopped.success, "{stopped:?}");
    assert_eq!(stopped.data.as_ref().unwrap()["run"]["state"], "cancelled");
    // The stop is still to be carried out: the machine is busy, and says so on its record.
    let record = seeded.records.machine(&machine).unwrap().unwrap();
    assert_eq!(record.state, MachineState::Busy, "{record:?}");
    assert!(record.stop_pending, "{record:?}");
    let container = format!("loam-os-{machine}");
    let before = seeded
        .runtime
        .stopped()
        .iter()
        .filter(|name| **name == container)
        .count();
    seeded.runtime.set_version(Some(fixture::RUNTIME_VERSION));
    eventually("the rebuild stops the machine and frees it", || {
        seeded
            .records
            .machine(&machine)
            .unwrap()
            .is_some_and(|record| record.state == MachineState::Ready && !record.stop_pending)
    })
    .await;
    let after = seeded
        .runtime
        .stopped()
        .iter()
        .filter(|name| **name == container)
        .count();
    assert!(after > before, "the rebuild delivered the stop");
    // The run stays as the caller stopped it.
    assert_eq!(
        seeded.records.run(&run).unwrap().unwrap().state,
        RunState::Cancelled
    );
}

#[tokio::test]
async fn a_timeout_the_host_saw_stays_timed_out_when_its_cleanup_is_not_confirmed() {
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.runtime.reach_timeouts_at_once();
    seeded.started().await;
    let (run, machine) = hanging_run(&seeded, "fix/a", 60).await;
    // The stop after the timeout finds the runtime gone.
    seeded.runtime.go_away_at_the_next_stop();
    seeded.runtime.release_steps();
    eventually("the run is settled timed out", || {
        seeded
            .records
            .run(&run)
            .unwrap()
            .is_some_and(|run| run.state.is_final())
    })
    .await;
    let ended = seeded.records.run(&run).unwrap().unwrap();
    assert_eq!(ended.state, RunState::TimedOut, "{ended:?}");
    // What it left running may still run: the machine waits for the rebuild's stop.
    let record = seeded.records.machine(&machine).unwrap().unwrap();
    assert_eq!(record.state, MachineState::Busy, "{record:?}");
    assert!(record.stop_pending, "{record:?}");
    seeded.runtime.set_version(Some(fixture::RUNTIME_VERSION));
    eventually("the rebuild stops the machine and frees it", || {
        seeded
            .records
            .machine(&machine)
            .unwrap()
            .is_some_and(|record| record.state == MachineState::Ready)
    })
    .await;
    // Never lost, so the lane does not validate the branch again (the owner's decision).
    assert_eq!(
        seeded.records.run(&run).unwrap().unwrap().state,
        RunState::TimedOut
    );
}

#[tokio::test]
async fn a_create_never_takes_or_removes_another_workspaces_machine_of_the_same_name() {
    // Another workspace's host on the same runtime has a machine `m-taken`, made by its own call.
    let mut fixture = fixture::read("host");
    fixture["runtime"] = json!({ "unlisted": [
        { "kind": "container", "name": "loam-os-m-taken", "madeBy": "another-hosts-call" },
        { "kind": "volume", "name": "loam-os-m-taken-work", "madeBy": "another-hosts-call" },
        { "kind": "volume", "name": "loam-os-m-taken-build", "madeBy": "another-hosts-call" },
    ] });
    let seeded = fixture::seed_with(&fixture, |plugin| {
        plugin.with_drawn_ids(["m-taken".to_owned(), "m-fresh".to_owned()])
    });
    seeded.started().await;
    let created = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/a" }),
    )
    .await;
    // The taken id was drawn again, and the other's objects are as they were.
    assert_eq!(created["machine"]["id"], "m-fresh", "{created}");
    let labelled = seeded.runtime.labelled().unwrap();
    assert!(
        labelled.containers.contains(&"loam-os-m-taken".to_owned()),
        "{labelled:?}"
    );
    for volume in ["loam-os-m-taken-work", "loam-os-m-taken-build"] {
        assert!(
            labelled.volumes.contains(&volume.to_owned()),
            "{labelled:?}"
        );
    }
}

#[tokio::test]
async fn a_failed_create_removes_only_what_it_made() {
    // A create whose container cannot be made rolls back only what carries its own call: the
    // shared cache, and anything of another's, stays.
    let mut fixture = fixture::read("host");
    fixture["runtime"] = json!({ "unlisted": [
        { "kind": "volume", "name": "loam-os-m-other-work", "madeBy": "another-hosts-call" },
    ] });
    let seeded = fixture::seed(&fixture);
    seeded.started().await;
    seeded
        .runtime
        .fail_containers(Some("the engine refused the container"));
    let error = call(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/a" }),
    )
    .await
    .error
    .unwrap();
    assert_eq!(error.code, "RUNTIME_UNAVAILABLE", "{error:?}");
    let labelled = seeded.runtime.labelled().unwrap();
    assert!(labelled.containers.is_empty(), "{labelled:?}");
    assert_eq!(
        labelled.volumes,
        ["loam-os-cache-example-repo", "loam-os-m-other-work"],
        "{labelled:?}"
    );
}

#[tokio::test]
async fn kept_codes_pass_no_run_whose_quota_is_unknown() {
    // A record that kept no limits, of a size the operator has since removed.
    let seeded = fixture::seed(&left(json!([
        {
            "id": "m-01", "repository": "example-repo", "for": "fix/a", "size": "retired",
            "runtime": { "present": true, "exits": { "install": 0, "validate": 0 } },
            "runs": [{ "id": "r-01", "head": PASSES, "stateBeforeRestart": "running", "steps": steps(&["install", "validate"]) }],
        },
    ])));
    seeded.started().await;
    let run = ok(&seeded.host, "run-get", json!({ "id": "r-01" })).await["run"].clone();
    assert_eq!(run["state"], "lost", "{run}");
}

#[tokio::test]
async fn one_dropped_connection_is_no_refusal_of_a_stop() {
    let mut fixture = in_flight(json!({}), 0, 0);
    fixture["host"]["runtime"]["droppedStops"] = json!(1);
    let seeded = fixture::seed(&fixture);
    seeded.started().await;
    // The stop is tried again and takes: the run is lost and the machine ready, not broken.
    assert_eq!(
        seeded.records.run("r-01").unwrap().unwrap().state,
        RunState::Lost
    );
    let machine = seeded.records.machine("m-01").unwrap().unwrap();
    assert_eq!(machine.state, MachineState::Ready, "{machine:?}");
}

#[tokio::test]
async fn a_stop_whose_machine_cannot_be_read_is_refused_not_skipped() {
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.started().await;
    let (run, machine) = hanging_run(&seeded, "fix/a", 600).await;
    seeded.runtime.release_steps_to_hang();
    assert!(
        tokio::task::spawn_blocking({
            let runtime = std::sync::Arc::clone(&seeded.runtime);
            move || runtime.wait_for_a_hang(Duration::from_secs(10))
        })
        .await
        .unwrap()
    );
    seeded
        .records
        .set_machines_unreadable(Some("Input/output error"));
    let error = call(&seeded.host, "run-stop", json!({ "id": run }))
        .await
        .error
        .unwrap();
    assert_eq!(error.code, "RECORDS_UNREADABLE", "{error:?}");
    assert_eq!(error.retryable, Some(true));
    seeded.records.set_machines_unreadable(None);
    // Nothing was taken for stopped: the run runs, the machine is busy.
    assert_eq!(
        seeded.records.run(&run).unwrap().unwrap().state,
        RunState::Running
    );
    assert_eq!(
        seeded.records.machine(&machine).unwrap().unwrap().state,
        MachineState::Busy
    );
    ok(&seeded.host, "run-stop", json!({ "id": run })).await;
}

#[tokio::test]
async fn a_create_never_mounts_a_volume_another_host_made_since_its_draw() {
    let seeded = fixture::seed_with(&fixture::read("host"), |plugin| {
        plugin.with_drawn_ids(["m-race".to_owned()])
    });
    seeded.started().await;
    // Another workspace's host makes `m-race`'s work volume after the draw looked.
    seeded
        .runtime
        .plant_a_volume_before_the_next_create("loam-os-m-race-work", "another-hosts-call");
    let error = call(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/a" }),
    )
    .await
    .error
    .unwrap();
    assert_eq!(error.code, "RUNTIME_UNAVAILABLE", "{error:?}");
    // No container was made on it, and its volume is the other host's still.
    let labelled = seeded.runtime.labelled().unwrap();
    assert!(labelled.containers.is_empty(), "{labelled:?}");
    assert!(
        labelled.volumes.contains(&"loam-os-m-race-work".to_owned()),
        "{labelled:?}"
    );
    assert!(
        !labelled
            .volumes
            .contains(&"loam-os-m-race-build".to_owned())
    );
    assert_eq!(seeded.records.machine("m-race").unwrap(), None);
}

#[tokio::test]
async fn a_container_gone_between_the_look_and_its_restart_is_gone() {
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.started().await;
    let machine = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/a" }),
    )
    .await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    // Stopped by an engine's restart, then removed before the host starts it again.
    seeded.runtime.restart_engine();
    seeded.runtime.vanish_at_the_next_stop();
    let error = call(
        &seeded.host,
        "run-start",
        json!({ "machine": machine, "head": PASSES, "steps": steps(&["validate"]) }),
    )
    .await
    .error
    .unwrap();
    assert_eq!(error.code, "MACHINE_NOT_READY", "{error:?}");
    assert_eq!(
        seeded.records.machine(&machine).unwrap().unwrap().state,
        MachineState::Broken
    );
}

#[tokio::test]
async fn a_timed_out_run_reads_as_ended_only_once_its_machine_holds_the_stop() {
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.runtime.reach_timeouts_at_once();
    seeded.started().await;
    let (run, machine) = hanging_run(&seeded, "fix/a", 60).await;
    seeded.runtime.go_away_at_the_next_stop();
    // The machine's record cannot be written as the run ends.
    seeded
        .records
        .set_machines_unwritable(Some("No space left on device"));
    seeded.runtime.release_steps();
    let until = std::time::Instant::now() + Duration::from_secs(30);
    while seeded.supervision.settles_held() == 0 {
        assert!(
            std::time::Instant::now() < until,
            "the settle was never held"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    // The run does not read as ended while its machine cannot hold the stop, so no stop of an
    // ended run can free the machine first.
    assert_eq!(
        seeded.records.run(&run).unwrap().unwrap().state,
        RunState::Running
    );
    seeded.records.set_machines_unwritable(None);
    eventually("the held settle is written", || {
        seeded
            .records
            .run(&run)
            .unwrap()
            .is_some_and(|run| run.state == RunState::TimedOut)
    })
    .await;
    assert!(
        seeded
            .records
            .machine(&machine)
            .unwrap()
            .unwrap()
            .stop_pending
    );
}

#[tokio::test]
async fn a_late_settle_never_holds_a_later_runs_machine() {
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.started().await;
    let machine = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/a" }),
    )
    .await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let first = ok(
        &seeded.host,
        "run-start",
        json!({ "machine": machine, "head": PASSES, "steps": steps(&["validate"]) }),
    )
    .await["run"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    seeded.runtime.release_steps();
    ok(
        &seeded.host,
        "run-wait",
        json!({ "id": first, "timeoutMs": 10_000 }),
    )
    .await;
    // The second run's step runs on until it is stopped: it is in flight when the late settle
    // comes.
    seeded.runtime.script(
        &format!("loam-os-{machine}"),
        [StepScript {
            hangs: true,
            ..StepScript::default()
        }],
    );
    let second = ok(
        &seeded.host,
        "run-start",
        json!({ "machine": machine, "head": PASSES, "steps": steps(&["validate"]) }),
    )
    .await["run"]["id"]
        .clone();
    // A settle of the first run that says its cleanup was not confirmed arrives late.
    let late = loam_os_host::call_as_service(
        &seeded.host,
        "supervisor",
        "run-settle",
        json!({ "id": first, "state": "passed", "unstopped": true }),
    )
    .await;
    assert!(late.success, "{late:?}");
    let record = seeded.records.machine(&machine).unwrap().unwrap();
    assert!(!record.stop_pending, "{record:?}");
    assert_eq!(
        seeded
            .records
            .run(second.as_str().unwrap())
            .unwrap()
            .unwrap()
            .state,
        RunState::Running
    );
    // The second run is stopped, and its machine is ready again.
    ok(&seeded.host, "run-stop", json!({ "id": second })).await;
    assert_eq!(
        seeded.records.machine(&machine).unwrap().unwrap().state,
        MachineState::Ready
    );
}

#[tokio::test]
async fn a_stop_refused_for_its_machines_record_tells_no_supervisor_to_stop() {
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.started().await;
    let (run, machine) = hanging_run(&seeded, "fix/a", 600).await;
    seeded.runtime.release_steps_to_hang();
    assert!(
        tokio::task::spawn_blocking({
            let runtime = std::sync::Arc::clone(&seeded.runtime);
            move || runtime.wait_for_a_hang(Duration::from_secs(10))
        })
        .await
        .unwrap()
    );
    let container = format!("loam-os-{machine}");
    let stops = |seeded: &Seeded| {
        seeded
            .runtime
            .stopped()
            .iter()
            .filter(|name| **name == container)
            .count()
    };
    let before = stops(&seeded);
    seeded
        .records
        .set_machines_unreadable(Some("Input/output error"));
    let error = call(&seeded.host, "run-stop", json!({ "id": run }))
        .await
        .error
        .unwrap();
    assert_eq!(error.code, "RECORDS_UNREADABLE", "{error:?}");
    // The supervisor's watch looks for a stop every 200 ms: none was signalled, so it stops
    // nothing and the run runs on.
    tokio::time::sleep(Duration::from_millis(800)).await;
    seeded.records.set_machines_unreadable(None);
    assert_eq!(stops(&seeded), before, "nothing was stopped");
    assert_eq!(
        seeded.records.run(&run).unwrap().unwrap().state,
        RunState::Running
    );
}

#[tokio::test]
async fn a_late_settle_never_holds_a_machine_whose_later_run_has_ended() {
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.started().await;
    let machine = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/a" }),
    )
    .await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    seeded.runtime.release_steps();
    // Two runs started in the same second (the clock is stopped), both ended.
    let mut ids = Vec::new();
    for _ in 0..2 {
        let id = ok(
            &seeded.host,
            "run-start",
            json!({ "machine": machine, "head": PASSES, "steps": steps(&["validate"]) }),
        )
        .await["run"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let waited = ok(
            &seeded.host,
            "run-wait",
            json!({ "id": id, "timeoutMs": 10_000 }),
        )
        .await;
        assert_eq!(waited["run"]["state"], "passed", "{waited}");
        ids.push(id);
    }
    let late = loam_os_host::call_as_service(
        &seeded.host,
        "supervisor",
        "run-settle",
        json!({ "id": ids[0], "state": "passed", "unstopped": true }),
    )
    .await;
    assert!(late.success, "{late:?}");
    let record = seeded.records.machine(&machine).unwrap().unwrap();
    assert_eq!(record.state, MachineState::Ready, "{record:?}");
    assert!(!record.stop_pending, "{record:?}");
    assert_eq!(record.last_run.as_deref(), Some(ids[1].as_str()));
    // The same settle of the run that last took it does hold it, for the rebuild's stop.
    let own = loam_os_host::call_as_service(
        &seeded.host,
        "supervisor",
        "run-settle",
        json!({ "id": ids[1], "state": "passed", "unstopped": true }),
    )
    .await;
    assert!(own.success, "{own:?}");
    eventually("the rebuild stops and frees the held machine", || {
        seeded
            .records
            .machine(&machine)
            .unwrap()
            .is_some_and(|record| record.state == MachineState::Ready && !record.stop_pending)
    })
    .await;
}

#[tokio::test]
async fn a_restart_between_the_machines_write_and_the_runs_keeps_the_hosts_verdict() {
    // The host times a step out at its own deadline; its cleanup is not confirmed, so the settle
    // holds the machine with the verdict, then the run's own write fails.
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.runtime.reach_timeouts_at_once();
    seeded.started().await;
    let (run, machine) = hanging_run(&seeded, "fix/a", 60).await;
    seeded.runtime.go_away_at_the_next_stop();
    seeded
        .records
        .set_runs_unwritable(Some("No space left on device"));
    seeded.runtime.release_steps();
    let until = std::time::Instant::now() + Duration::from_secs(30);
    while seeded.supervision.settles_held() == 0 {
        assert!(
            std::time::Instant::now() < until,
            "the settle was never held"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let held = seeded.records.machine(&machine).unwrap().unwrap();
    assert!(held.stop_pending, "{held:?}");
    assert_eq!(
        seeded.records.run(&run).unwrap().unwrap().state,
        RunState::Running
    );

    // The host's process restarts there: a new host over the same records, whose runtime still
    // has the machine.
    let container = format!("loam-os-{machine}");
    let left = held.clone();
    let restarted = fixture::seed_restarted(&left_over(), seeded.records.snapshot(), |runtime| {
        runtime.hold_container(&container, &left.id, 0);
        for volume in left.volumes.values() {
            runtime.hold_volume(volume, &left.id, 0);
        }
    });
    restarted.started().await;
    // The run is the timeout the host saw, never lost, so no second validation follows.
    let ended = restarted.records.run(&run).unwrap().unwrap();
    assert_eq!(ended.state, RunState::TimedOut, "{ended:?}");
    assert_eq!(ended.fault.as_deref(), Some("branch"), "{ended:?}");
    let freed = restarted.records.machine(&machine).unwrap().unwrap();
    assert_eq!(freed.state, MachineState::Ready, "{freed:?}");
    assert!(!freed.stop_pending && freed.settling.is_none(), "{freed:?}");
}

/// The base fixture with no machines of its own: a restarted host's records come from the
/// earlier host.
fn left_over() -> Value {
    left(json!([]))
}

#[tokio::test]
async fn a_stop_that_is_not_confirmed_or_recorded_still_holds_its_machine() {
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.started().await;
    let machine = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/a" }),
    )
    .await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let run = ok(
        &seeded.host,
        "run-start",
        json!({ "machine": machine, "head": PASSES, "steps": steps(&["validate"]) }),
    )
    .await["run"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    // The stop's restart is lost, and so is the supervisor's own stop when it sees the stop; and
    // the machine's record cannot be written.
    seeded.runtime.drop_the_next_stops(2);
    seeded
        .records
        .set_machines_unwritable(Some("No space left on device"));
    let error = call(&seeded.host, "run-stop", json!({ "id": run }))
        .await
        .error
        .unwrap();
    assert_eq!(error.code, "RECORDS_UNWRITABLE", "{error:?}");
    // The step ends; its supervisor settles the run as stopped, its cleanup not confirmed.
    seeded.runtime.release_steps();
    let until = std::time::Instant::now() + Duration::from_secs(30);
    while seeded.supervision.settles_held() == 0 {
        assert!(
            std::time::Instant::now() < until,
            "the settle was never held"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let container = format!("loam-os-{machine}");
    let before = seeded
        .runtime
        .stopped()
        .iter()
        .filter(|name| **name == container)
        .count();
    seeded.records.set_machines_unwritable(None);
    // The machine is held until the rebuild stops what is left, and only then ready.
    eventually("the rebuild stops the machine before it is ready", || {
        let stops = seeded
            .runtime
            .stopped()
            .iter()
            .filter(|name| **name == container)
            .count();
        stops > before
            && seeded
                .records
                .machine(&machine)
                .unwrap()
                .is_some_and(|record| record.state == MachineState::Ready)
    })
    .await;
    assert_eq!(
        seeded.records.run(&run).unwrap().unwrap().state,
        RunState::Cancelled
    );
}

#[tokio::test]
async fn a_settle_built_before_an_unconfirmed_stop_failed_still_holds_the_machine() {
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.started().await;
    let machine = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/a" }),
    )
    .await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let run = ok(
        &seeded.host,
        "run-start",
        json!({ "machine": machine, "head": PASSES, "steps": steps(&["validate"]) }),
    )
    .await["run"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    // The step has started (and is held), so its supervisor settles only once it ends: a stop
    // reaching the worker before `validate` began would settle first, before the baseline.
    eventually("the step starts", || {
        seeded
            .runtime
            .ran()
            .iter()
            .any(|(_, label, _)| label == "validate")
    })
    .await;
    let begun = seeded.supervision.settles_begun();
    // The run-stop's restart is held open, and then refused; every stop meanwhile is refused too.
    // A test that fails while it is held lets it go, so nothing is left waiting.
    struct LetGo(std::sync::Arc<crate::support::fakes::FakeRuntime>);
    impl Drop for LetGo {
        fn drop(&mut self) {
            self.0.let_the_held_stop_go();
        }
    }
    let _let_go = LetGo(std::sync::Arc::clone(&seeded.runtime));
    seeded.runtime.hold_the_next_stop();
    seeded
        .runtime
        .fail_stops(Some("the engine refused the restart"));
    let stopping = tokio::spawn({
        let host = std::sync::Arc::clone(&seeded.host);
        let run = run.clone();
        async move { call(&host, "run-stop", json!({ "id": run })).await }
    });
    assert!(
        tokio::task::spawn_blocking({
            let runtime = std::sync::Arc::clone(&seeded.runtime);
            move || runtime.wait_for_the_held_stop(Duration::from_secs(10))
        })
        .await
        .unwrap()
    );
    // While that stop is open, the step ends with what it started still alive, and its
    // supervisor, told of the stop, builds and queues a settle of a stopped run.
    seeded.runtime.release_steps();
    eventually("the run's settle is queued", || {
        seeded.supervision.settles_begun() > begun
    })
    .await;
    // The stop is refused, and the machine's record cannot be written.
    seeded
        .records
        .set_machines_unwritable(Some("No space left on device"));
    seeded.runtime.let_the_held_stop_go();
    let stopped = stopping.await.unwrap();
    assert_eq!(
        stopped.error.as_ref().map(|error| error.code.as_str()),
        Some("RECORDS_UNWRITABLE"),
        "{stopped:?}"
    );
    let container = format!("loam-os-{machine}");
    let count = |seeded: &Seeded| {
        seeded
            .runtime
            .stopped()
            .iter()
            .filter(|name| **name == container)
            .count()
    };
    let before = count(&seeded);
    // Writes and stops take again: the machine is held until a stop is delivered, never freed
    // with no confirmed stop.
    seeded.runtime.fail_stops(None);
    seeded.records.set_machines_unwritable(None);
    eventually("a stop is delivered before the machine is ready", || {
        count(&seeded) > before
            && seeded
                .records
                .machine(&machine)
                .unwrap()
                .is_some_and(|record| record.state == MachineState::Ready)
    })
    .await;
    assert_eq!(
        seeded.records.run(&run).unwrap().unwrap().state,
        RunState::Cancelled
    );
}
