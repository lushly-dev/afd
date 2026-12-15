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
use crate::support::fakes::{FlakyStorage, StepScript, tree_of};
use crate::support::fixture::{self, HOST_ID, Seeded};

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
/// The machine `machine` is still held for a stop that was not confirmed, however much later
/// stops took (M1 step 8, the owner's conservative holds), and an operator's `machine-destroy`,
/// which confirms its container gone, releases it.
async fn held_then_destroyed(seeded: &Seeded, machine: &str) {
    tokio::time::sleep(Duration::from_millis(300)).await;
    let held = seeded.records.machine(machine).unwrap().unwrap();
    assert!(held.stop_pending, "the hold was released: {held:?}");
    let destroyed = ok(&seeded.host, "machine-destroy", json!({ "id": machine })).await;
    assert_eq!(destroyed["destroyed"], true, "{destroyed}");
    let gone = seeded.records.machine(machine).unwrap().unwrap();
    assert_eq!(gone.state, MachineState::Destroyed, "{gone:?}");
    assert!(!gone.stop_pending && gone.settling.is_none(), "{gone:?}");
}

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
        { "kind": "container", "name": format!("loam-os-{id}"), "madeBy": dispatch, "owner": HOST_ID },
        { "kind": "volume", "name": format!("loam-os-{id}-work"), "madeBy": dispatch, "owner": HOST_ID },
        { "kind": "volume", "name": format!("loam-os-{id}-build"), "madeBy": dispatch, "owner": HOST_ID },
        { "kind": "volume", "name": format!("loam-os-{id}-downloads"), "madeBy": dispatch, "owner": HOST_ID },
        { "kind": "volume", "name": format!("loam-os-cache-{HOST_ID}-example-repo") },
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
    let labelled = seeded.runtime.labelled(HOST_ID).unwrap();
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
            "loam-os-cache-h-0000000000000001-example-repo",
            "loam-os-m-01-build",
            "loam-os-m-01-downloads",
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
async fn a_prune_waits_for_the_starts_rebuild_so_it_never_takes_its_evidence() {
    // A crashed create's objects, which the rebuild at the start ties to its intent, and a first
    // removal that fails, so the rebuild has not succeeded when a caller prunes.
    let (intent, made) = intent_of(
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/a" }),
    )
    .await;
    let id = made["machine"]["id"].as_str().unwrap().to_owned();
    let dispatch = intent["dispatchId"].as_str().unwrap().to_owned();
    let storage = FlakyStorage::default();
    storage.hold_ahead(std::slice::from_ref(&intent));
    let mut fixture = left(json!([]));
    fixture["runtime"] = json!({ "unlisted": [
        { "kind": "container", "name": format!("loam-os-{id}"), "madeBy": dispatch },
        { "kind": "volume", "name": format!("loam-os-{id}-work"), "madeBy": dispatch },
    ] });
    fixture["host"]["runtime"]["removalError"] = json!("device or resource busy");
    let seeded = fixture::seed_over(&fixture, storage, |plugin| plugin);
    seeded.started().await;
    assert!(seeded.supervision.rebuild_due(), "the rebuild has not run");
    // Until it has, a prune that would remove anything is refused, to call again; a dry run
    // still says what would go. Keep removals failing until both calls finish so a background
    // rebuild retry cannot clear the orphans before the dry run runs (#3814).
    let refused = call(&seeded.host, "host-prune", json!({})).await;
    let error = refused.error.as_ref().unwrap();
    assert_eq!(error.code, "HOST_RECOVERING", "{refused:?}");
    assert_eq!(error.retryable, Some(true), "{refused:?}");
    assert!(error.suggestion.is_some(), "{refused:?}");
    let dry = ok(&seeded.host, "host-prune", json!({ "dryRun": true })).await;
    assert_eq!(dry["orphansTotal"], 2, "{dry}");
    seeded.runtime.fail_removals(None);
    // The rebuild then finds its evidence whole: it removes what the create made, and says the
    // host restarted over it.
    eventually("the rebuild runs", || !seeded.supervision.rebuild_due()).await;
    let status = ok(&seeded.host, "host-status", json!({})).await;
    assert!(status["host"]["restartedAt"].is_string(), "{status}");
    assert!(seeded.runtime.listed().containers.is_empty());
    let pruned = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(pruned["dryRun"], false, "{pruned}");
}

#[tokio::test]
async fn a_run_in_flight_on_a_container_from_before_the_workspace_id_is_never_lost() {
    // A run a host from before the workspace's id left running: its container carries no
    // workspace's id, so the new host can neither read nor stop it, and nothing says it ended.
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.started().await;
    let (run, machine) = hanging_run(&seeded, "fix/a", 600).await;
    seeded.runtime.release_steps();
    assert!(seeded.runtime.wait_for_a_hang(Duration::from_secs(10)));
    let record = seeded.records.machine(&machine).unwrap().unwrap();
    let container = record.container.clone().unwrap();
    let restarted = fixture::seed_restarted(&left_over(), seeded.records.snapshot(), |runtime| {
        runtime.hold_container_of(&container, &record.id, 0, None);
        for volume in record.volumes.values() {
            runtime.hold_volume(volume, &record.id, 0);
        }
    });
    restarted.started().await;
    assert_eq!(
        restarted.records.run(&run).unwrap().unwrap().state,
        RunState::Running,
        "a run whose machine still holds it was settled"
    );
    let held = restarted.records.machine(&machine).unwrap().unwrap();
    assert_eq!(held.state, MachineState::Busy, "{held:?}");
    assert!(!restarted.runtime.stopped().contains(&container));
    // A caller's run-stop does not stop it by name either: the stop is held, unconfirmed.
    let stopped = call(&restarted.host, "run-stop", json!({ "id": run })).await;
    assert!(stopped.success, "{stopped:?}");
    assert!(
        !restarted.runtime.stopped().contains(&container),
        "run-stop restarted a container the host does not own"
    );
    let ended = restarted.records.run(&run).unwrap().unwrap();
    assert_eq!(ended.state, RunState::Cancelled, "{ended:?}");
    assert_eq!(ended.stop_unconfirmed, Some(true), "{ended:?}");
    let held = restarted.records.machine(&machine).unwrap().unwrap();
    assert!(
        held.state == MachineState::Busy && held.stop_pending,
        "{held:?}"
    );
}

#[tokio::test]
async fn a_retried_run_stop_never_restarts_a_container_from_before_the_workspace_id() {
    // A run-stop the runtime did not confirm, left by a host from before the workspace's id: the
    // run is cancelled, its stop held on its machine, and its container carries no workspace id.
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.started().await;
    // Written as that host left it, so no rebuild of this one settles it first.
    let machine = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/a" }),
    )
    .await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let run = "r-held-01".to_owned();
    let mut cancelled: loam_os_host::records::RunRecord = serde_json::from_value(json!({
        "v": 1, "id": run, "machine": machine, "head": PASSES, "state": "cancelled",
        "steps": [], "stopUnconfirmed": true, "endedAt": "2030-02-03T10:00:00Z",
    }))
    .unwrap();
    cancelled.outputs = Vec::new();
    seeded.records.put_run(&cancelled).unwrap();
    let mut record = seeded.records.machine(&machine).unwrap().unwrap();
    record.state = MachineState::Busy;
    record.stop_pending = true;
    record.last_run = Some(run.clone());
    seeded.records.put_machine(&record).unwrap();
    let container = record.container.clone().unwrap();
    let restarted = fixture::seed_restarted(&left_over(), seeded.records.snapshot(), |runtime| {
        runtime.hold_container_of(&container, &record.id, 0, None);
        for volume in record.volumes.values() {
            runtime.hold_volume(volume, &record.id, 0);
        }
    });
    restarted.started().await;
    // The caller retries the stop: a warning that names the container, and no stop.
    let retried = call(&restarted.host, "run-stop", json!({ "id": run })).await;
    assert!(retried.success, "{retried:?}");
    let codes: Vec<&str> = retried
        .warnings
        .iter()
        .flatten()
        .map(|warning| warning.code.as_str())
        .collect();
    assert_eq!(
        codes,
        [loam_os_host::recover::CONTAINER_UNOWNED],
        "{retried:?}"
    );
    assert!(!restarted.runtime.stopped().contains(&container));
    let held = restarted.records.machine(&machine).unwrap().unwrap();
    assert!(
        held.state == MachineState::Busy && held.stop_pending,
        "{held:?}"
    );
    assert_eq!(
        restarted
            .records
            .run(&run)
            .unwrap()
            .unwrap()
            .stop_unconfirmed,
        Some(true)
    );
}

#[tokio::test]
async fn a_rebuild_whose_stop_finds_the_container_removed_leaves_its_machine_broken() {
    // #4321, from review: the rebuild stops what a busy machine with no run in flight left. When
    // that restart is refused for a removal that then finishes, the container is gone: the
    // machine is broken, never ready with no container.
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.started().await;
    let machine = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/rebuild-removing" }),
    )
    .await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut record = seeded.records.machine(&machine).unwrap().unwrap();
    record.state = MachineState::Busy;
    seeded.records.put_machine(&record).unwrap();
    let container = record.container.clone().unwrap();
    let restarted = fixture::seed_restarted(&left_over(), seeded.records.snapshot(), |runtime| {
        runtime.hold_container(&container, &record.id, 0);
        for volume in record.volumes.values() {
            runtime.hold_volume(volume, &record.id, 0);
        }
        runtime.remove_at_the_next_stop();
    });
    restarted.started().await;
    let after = restarted.records.machine(&machine).unwrap().unwrap();
    assert_eq!(after.state, MachineState::Broken, "{after:?}");
    assert!(
        after
            .reason
            .as_deref()
            .is_some_and(|reason| reason.contains("no longer has its container")),
        "{after:?}"
    );
    assert!(!after.stop_pending, "{after:?}");
}

#[tokio::test]
async fn a_rebuild_whose_inspection_fails_keeps_the_run_and_tries_again() {
    // A run left running by a host that restarted, on its own container, which the runtime then
    // cannot inspect while it answers.
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.started().await;
    let (run, machine) = hanging_run(&seeded, "fix/a", 600).await;
    seeded.runtime.release_steps();
    assert!(seeded.runtime.wait_for_a_hang(Duration::from_secs(10)));
    let record = seeded.records.machine(&machine).unwrap().unwrap();
    let container = record.container.clone().unwrap();
    let restarted = fixture::seed_restarted(&left_over(), seeded.records.snapshot(), |runtime| {
        runtime.hold_container(&container, &record.id, 0);
        for volume in record.volumes.values() {
            runtime.hold_volume(volume, &record.id, 0);
        }
        runtime.fail_inspections(Some("container inspect timed out"));
    });
    restarted.started().await;
    // Nothing is known of whose it is: no refusal, so the machine is not broken and the run
    // stays running, for a rebuild once it can be read.
    assert!(restarted.supervision.rebuild_due(), "it is tried again");
    assert_eq!(
        restarted.records.run(&run).unwrap().unwrap().state,
        RunState::Running
    );
    assert_ne!(
        restarted.records.machine(&machine).unwrap().unwrap().state,
        MachineState::Broken
    );
    // Nor is the stop confirmed: the run and its machine are held already, before any retry
    // (#3675).
    let held = restarted.records.run(&run).unwrap().unwrap();
    assert_eq!(held.stop_unconfirmed, Some(true), "{held:?}");
    assert_eq!(
        held.stop.as_ref().map(|stop| stop.code.as_str()),
        Some("STOP_UNCONFIRMED"),
        "{held:?}"
    );
    assert!(
        restarted
            .records
            .machine(&machine)
            .unwrap()
            .unwrap()
            .stop_pending
    );
    restarted.runtime.fail_inspections(None);
    eventually("the rebuild settles the run once it can inspect", || {
        restarted
            .records
            .run(&run)
            .unwrap()
            .is_some_and(|run| run.state == RunState::Lost)
    })
    .await;
    eventually("the rebuild finishes", || {
        !restarted.supervision.rebuild_due()
    })
    .await;
    // The retry's stop took, and released nothing: held until an operator's destroy.
    assert_eq!(
        restarted
            .records
            .run(&run)
            .unwrap()
            .unwrap()
            .stop_unconfirmed,
        Some(true)
    );
    held_then_destroyed(&restarted, &machine).await;
}

/// A machine held for its run's unconfirmed stop, over a host restart whose runtime has, at the
/// machine's container's name, a container `place` puts there: the machine's id, its container's
/// name, the run's id and the restarted host.
async fn held_over_a_restart(
    branch: &str,
    run: &str,
    place: impl FnOnce(&crate::support::fakes::FakeRuntime, &str),
) -> (String, String, String, Seeded) {
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.started().await;
    let machine = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": branch }),
    )
    .await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut cancelled: loam_os_host::records::RunRecord = serde_json::from_value(json!({
        "v": 1, "id": run, "machine": machine, "head": PASSES, "state": "cancelled",
        "steps": [], "stopUnconfirmed": true, "endedAt": "2030-02-03T10:00:00Z",
    }))
    .unwrap();
    cancelled.outputs = Vec::new();
    seeded.records.put_run(&cancelled).unwrap();
    let mut record = seeded.records.machine(&machine).unwrap().unwrap();
    record.state = MachineState::Busy;
    record.stop_pending = true;
    record.last_run = Some(run.to_owned());
    seeded.records.put_machine(&record).unwrap();
    let container = record.container.clone().unwrap();
    let restarted = fixture::seed_restarted(&left_over(), seeded.records.snapshot(), |runtime| {
        place(runtime, &container);
    });
    restarted.started().await;
    (machine, container, run.to_owned(), restarted)
}

#[tokio::test]
async fn a_held_machine_whose_name_another_container_took_stays_held_through_the_rebuild() {
    // Another workspace's container, and one with no Loam OS label, at the held machine's
    // container's name: neither is this workspace's, so neither is listed as its, and neither
    // proves the machine's own container gone.
    let foreign = |runtime: &crate::support::fakes::FakeRuntime, name: &str| {
        runtime.hold_container_of(name, "theirs", 0, Some("h-ffffffffffffffff"));
    };
    let unrelated = |runtime: &crate::support::fakes::FakeRuntime, name: &str| {
        runtime.hold_unrelated_container(name);
    };
    for (branch, run, place, code) in [
        (
            "fix/foreign-at-name",
            "r-held-03",
            &foreign as &dyn Fn(&crate::support::fakes::FakeRuntime, &str),
            "CONTAINER_FOREIGN",
        ),
        (
            "fix/unrelated-at-name",
            "r-held-04",
            &unrelated as &dyn Fn(&crate::support::fakes::FakeRuntime, &str),
            "CONTAINER_UNOWNED",
        ),
    ] {
        let (machine, container, run, restarted) =
            held_over_a_restart(branch, run, |runtime, name| place(runtime, name)).await;
        eventually("the rebuild leaves the machine broken", || {
            restarted
                .records
                .machine(&machine)
                .unwrap()
                .is_some_and(|record| record.state == MachineState::Broken)
        })
        .await;
        let kept = restarted.records.machine(&machine).unwrap().unwrap();
        assert!(kept.stop_pending, "{code}: the hold was released: {kept:?}");
        assert_eq!(
            restarted
                .records
                .run(&run)
                .unwrap()
                .unwrap()
                .stop_unconfirmed,
            Some(true),
            "{code}"
        );
        // The rebuild says whose container it is.
        let rebuilt = loam_os_host::call_as_service(
            &restarted.host,
            "supervisor",
            "host-recover",
            json!({ "after": "start" }),
        )
        .await;
        assert!(
            rebuilt
                .warnings
                .as_deref()
                .unwrap_or(&[])
                .iter()
                .any(|warning| warning.code == code),
            "{code}: {rebuilt:?}"
        );
        // Nor does a destroy release it while that container is there; once it is gone, it does.
        let first = call(&restarted.host, "machine-destroy", json!({ "id": machine })).await;
        assert!(first.success, "{code}: {first:?}");
        assert_eq!(
            first.data.as_ref().unwrap()["destroyed"],
            false,
            "{code}: {first:?}"
        );
        assert!(
            restarted
                .records
                .machine(&machine)
                .unwrap()
                .unwrap()
                .stop_pending
        );
        restarted.runtime.forget_container(&container);
        let second = ok(&restarted.host, "machine-destroy", json!({ "id": machine })).await;
        assert_eq!(second["destroyed"], true, "{code}: {second}");
        assert_eq!(
            restarted
                .records
                .run(&run)
                .unwrap()
                .unwrap()
                .stop_unconfirmed,
            None,
            "{code}"
        );
    }
}

#[tokio::test]
async fn a_held_machine_whose_container_is_gone_is_released_by_the_rebuild() {
    // A run-stop the runtime did not confirm holds the run and its machine; the host restarts,
    // and the runtime no longer has the machine's container.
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
    let run = "r-held-02".to_owned();
    let mut cancelled: loam_os_host::records::RunRecord = serde_json::from_value(json!({
        "v": 1, "id": run, "machine": machine, "head": PASSES, "state": "cancelled",
        "steps": [], "stopUnconfirmed": true, "endedAt": "2030-02-03T10:00:00Z",
    }))
    .unwrap();
    cancelled.outputs = Vec::new();
    seeded.records.put_run(&cancelled).unwrap();
    let mut record = seeded.records.machine(&machine).unwrap().unwrap();
    record.state = MachineState::Busy;
    record.stop_pending = true;
    record.last_run = Some(run.clone());
    seeded.records.put_machine(&record).unwrap();
    let restarted = fixture::seed_restarted(&left_over(), seeded.records.snapshot(), |_| {});
    restarted.started().await;
    // Its container gone, nothing of it runs: the rebuild releases the hold, on the machine and
    // its run, and the machine is broken, to be destroyed.
    eventually("the rebuild releases the hold", || {
        restarted
            .records
            .machine(&machine)
            .unwrap()
            .is_some_and(|record| !record.stop_pending)
    })
    .await;
    let released = restarted.records.machine(&machine).unwrap().unwrap();
    assert_eq!(released.state, MachineState::Broken, "{released:?}");
    assert_eq!(
        restarted
            .records
            .run(&run)
            .unwrap()
            .unwrap()
            .stop_unconfirmed,
        None
    );
}

#[tokio::test]
async fn a_machine_whose_record_names_no_container_is_held_and_never_released() {
    // A record made or damaged by hand: its machine names no container, and its run's stop was
    // not confirmed. Nothing can be inspected or removed by its name (#3675).
    // Its container is still there after the restart, so the start's rebuild keeps the hold.
    let (machine, _container, run, restarted) =
        held_over_a_restart("fix/unnamed", "r-held-05", |runtime, name| {
            runtime.hold_container(name, "held", 0);
        })
        .await;
    assert!(
        restarted
            .records
            .machine(&machine)
            .unwrap()
            .unwrap()
            .stop_pending
    );
    // Then the name is taken out of its record.
    let mut record = restarted.records.machine(&machine).unwrap().unwrap();
    record.container = None;
    restarted.records.put_machine(&record).unwrap();
    let rebuilt = loam_os_host::call_as_service(
        &restarted.host,
        "supervisor",
        "host-recover",
        json!({ "after": "runtime" }),
    )
    .await;
    assert!(rebuilt.success, "{rebuilt:?}");
    assert!(
        rebuilt
            .warnings
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .any(|warning| warning.code == "CONTAINER_UNRECORDED"),
        "{rebuilt:?}"
    );
    let kept = restarted.records.machine(&machine).unwrap().unwrap();
    assert_eq!(kept.state, MachineState::Broken, "{kept:?}");
    assert!(kept.stop_pending, "the rebuild released the hold: {kept:?}");
    assert_eq!(
        restarted
            .records
            .run(&run)
            .unwrap()
            .unwrap()
            .stop_unconfirmed,
        Some(true)
    );
    // Nor does an operator's destroy release it: nothing shows the container gone.
    let destroy = call(&restarted.host, "machine-destroy", json!({ "id": machine })).await;
    assert!(destroy.success, "{destroy:?}");
    assert_eq!(
        destroy.data.as_ref().unwrap()["destroyed"],
        false,
        "{destroy:?}"
    );
    assert!(
        destroy
            .warnings
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .any(|warning| warning.code == "CONTAINER_UNRECORDED"),
        "{destroy:?}"
    );
    let kept = restarted.records.machine(&machine).unwrap().unwrap();
    assert_eq!(kept.state, MachineState::Broken, "{kept:?}");
    assert!(kept.stop_pending, "the destroy released the hold: {kept:?}");
    assert_eq!(
        restarted
            .records
            .run(&run)
            .unwrap()
            .unwrap()
            .stop_unconfirmed,
        Some(true)
    );
}

#[tokio::test]
async fn a_hold_written_on_the_machine_alone_is_put_on_its_run_by_the_rebuild() {
    // A run in flight when the host stopped, whose machine took a hold whose run write did not
    // follow (#3675).
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.started().await;
    let (run, machine) = hanging_run(&seeded, "fix/machine-half", 600).await;
    seeded.runtime.release_steps();
    assert!(seeded.runtime.wait_for_a_hang(Duration::from_secs(10)));
    let mut record = seeded.records.machine(&machine).unwrap().unwrap();
    record.stop_pending = true;
    seeded.records.put_machine(&record).unwrap();
    let container = record.container.clone().unwrap();
    let restarted = fixture::seed_restarted(&left_over(), seeded.records.snapshot(), |runtime| {
        runtime.hold_container(&container, &record.id, 0);
        for volume in record.volumes.values() {
            runtime.hold_volume(volume, &record.id, 0);
        }
    });
    restarted.started().await;
    let ended = restarted.records.run(&run).unwrap().unwrap();
    assert_eq!(ended.state, RunState::Lost, "{ended:?}");
    assert_eq!(ended.stop_unconfirmed, Some(true), "{ended:?}");
    held_then_destroyed(&restarted, &machine).await;
}

#[tokio::test]
async fn a_hold_written_on_the_run_alone_is_put_on_its_busy_machine_by_the_rebuild() {
    // A busy machine with nothing running, whose run took a hold whose machine write did not
    // follow (#3675): the rebuild's stop of it takes, and the machine is held, not freed.
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.started().await;
    let machine = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/run-half" }),
    )
    .await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut cancelled: loam_os_host::records::RunRecord = serde_json::from_value(json!({
        "v": 1, "id": "r-half-01", "machine": machine, "head": PASSES, "state": "cancelled",
        "steps": [], "stopUnconfirmed": true, "endedAt": "2030-02-03T10:00:00Z",
    }))
    .unwrap();
    cancelled.outputs = Vec::new();
    seeded.records.put_run(&cancelled).unwrap();
    let mut record = seeded.records.machine(&machine).unwrap().unwrap();
    record.state = MachineState::Busy;
    record.last_run = Some(cancelled.id.clone());
    seeded.records.put_machine(&record).unwrap();
    let container = record.container.clone().unwrap();
    let restarted = fixture::seed_restarted(&left_over(), seeded.records.snapshot(), |runtime| {
        runtime.hold_container(&container, &record.id, 0);
    });
    restarted.started().await;
    let kept = restarted.records.machine(&machine).unwrap().unwrap();
    assert_ne!(kept.state, MachineState::Ready, "{kept:?}");
    held_then_destroyed(&restarted, &machine).await;
}

#[tokio::test]
async fn a_hold_written_on_the_run_alone_is_put_on_its_ready_machine_by_the_rebuild() {
    // A ready machine whose run took a hold whose machine write did not follow (#3675).
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.started().await;
    let machine = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/ready-half" }),
    )
    .await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut cancelled: loam_os_host::records::RunRecord = serde_json::from_value(json!({
        "v": 1, "id": "r-half-02", "machine": machine, "head": PASSES, "state": "cancelled",
        "steps": [], "stopUnconfirmed": true, "endedAt": "2030-02-03T10:00:00Z",
    }))
    .unwrap();
    cancelled.outputs = Vec::new();
    seeded.records.put_run(&cancelled).unwrap();
    let mut record = seeded.records.machine(&machine).unwrap().unwrap();
    record.last_run = Some(cancelled.id.clone());
    seeded.records.put_machine(&record).unwrap();
    let rebuilt = loam_os_host::call_as_service(
        &seeded.host,
        "supervisor",
        "host-recover",
        json!({ "after": "runtime" }),
    )
    .await;
    assert!(rebuilt.success, "{rebuilt:?}");
    let kept = seeded.records.machine(&machine).unwrap().unwrap();
    assert!(kept.stop_pending, "the machine is not held: {kept:?}");
    assert_ne!(kept.state, MachineState::Ready, "{kept:?}");
}

#[tokio::test]
async fn a_held_stop_on_a_container_from_before_the_workspace_id_stays_held() {
    // A machine whose stop was not confirmed, left by a host from before the workspace's id: its
    // container, still running, carries the host's label and no workspace's id.
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.started().await;
    let created = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/a" }),
    )
    .await;
    let id = created["machine"]["id"].as_str().unwrap().to_owned();
    let mut record = seeded.records.machine(&id).unwrap().unwrap();
    record.state = MachineState::Busy;
    record.stop_pending = true;
    seeded.records.put_machine(&record).unwrap();
    let container = record.container.clone().unwrap();
    let left = record.clone();
    let restarted = fixture::seed_restarted(&left_over(), seeded.records.snapshot(), |runtime| {
        runtime.hold_container_of(&container, &left.id, 0, None);
        for volume in left.volumes.values() {
            runtime.hold_volume(volume, &left.id, 0);
        }
    });
    restarted.started().await;
    // Neither taken as gone nor stopped: the hold stays, for the operator.
    let held = restarted.records.machine(&id).unwrap().unwrap();
    assert_eq!(held.state, MachineState::Busy, "{held:?}");
    assert!(held.stop_pending, "{held:?}");
    assert!(
        !restarted.runtime.stopped().contains(&container),
        "the host stopped a container it does not own"
    );
    // The rebuild names it, with what to do.
    let report = loam_os_host::call_as_service(
        &restarted.host,
        "supervisor",
        "host-recover",
        json!({ "after": "start" }),
    )
    .await;
    assert_eq!(
        report.data.as_ref().unwrap()["unowned"],
        json!([{ "machine": id, "container": container }]),
        "{report:?}"
    );
    let warning = report
        .warnings
        .as_ref()
        .and_then(|warnings| {
            warnings
                .iter()
                .find(|warning| warning.code == loam_os_host::recover::CONTAINER_UNOWNED)
        })
        .unwrap_or_else(|| panic!("no CONTAINER_UNOWNED warning: {report:?}"));
    assert!(warning.message.contains(&container), "{warning:?}");
    let held = restarted.records.machine(&id).unwrap().unwrap();
    assert!(
        held.stop_pending && held.state == MachineState::Busy,
        "{held:?}"
    );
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
        seeded.runtime.labelled(HOST_ID).unwrap().containers,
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
async fn a_create_made_by_this_host_carries_its_call_on_all_three_private_volumes() {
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
    let made = seeded.runtime.made_by(&dispatch, HOST_ID).unwrap();
    assert_eq!(made.containers, [format!("loam-os-{id}")]);
    assert_eq!(
        made.volumes,
        [
            format!("loam-os-{id}-build"),
            format!("loam-os-{id}-downloads"),
            format!("loam-os-{id}-work"),
        ]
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
    assert_eq!(
        seeded.runtime.labelled(HOST_ID).unwrap().containers.len(),
        1
    );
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
    // The refusal holds the run and the machine, on the machine's own record too, so an operator
    // finds it held.
    assert_eq!(
        seeded
            .records
            .run("r-01")
            .unwrap()
            .unwrap()
            .stop_unconfirmed,
        Some(true)
    );
    assert!(machine.stop_pending, "{machine:?}");
    let status = ok(&seeded.host, "host-status", json!({})).await;
    assert_eq!(
        status["capacity"]["machines"]["held"],
        json!(["m-01"]),
        "{status}"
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
async fn a_stop_refused_because_the_container_is_being_removed_holds_nothing_once_it_is_gone() {
    // #4321: the reaper's removal of an expired machine's container outlived its call, and a run
    // started in the machine meanwhile. Its step ended as the container went, and the host's own
    // stop, which restarts the container, was refused: "marked for removal". Once an inspection
    // answers the container missing, nothing of the run can run on: the stop is confirmed, not
    // held for an operator, and the machine can be replaced.
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.started().await;
    let machine = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/removing" }),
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
    // The container stops under the step, and the next restart is refused as the removal ends.
    seeded.runtime.remove_at_the_next_stop();
    seeded.runtime.restart_engine();
    eventually("the run is settled as lost", || {
        seeded
            .records
            .run(&run)
            .unwrap()
            .is_some_and(|run| run.state.is_final())
    })
    .await;
    let lost = ok(&seeded.host, "run-get", json!({ "id": run })).await["run"].clone();
    assert_eq!(lost["state"], "lost", "{lost}");
    assert_eq!(lost["reason"], LOST_TO_MACHINE, "{lost}");
    assert!(
        lost.get("stopUnconfirmed").is_none_or(Value::is_null),
        "{lost}"
    );
    let got = ok(&seeded.host, "machine-get", json!({ "id": machine })).await["machine"].clone();
    assert_ne!(got["held"], json!(true), "{got}");
    let record = seeded.records.machine(&machine).unwrap().unwrap();
    assert!(!record.stop_pending, "{got}");
    // Its container is gone: broken, never ready with nothing to run in.
    assert_eq!(record.state, MachineState::Broken, "{got}");
    // So the branch's machine can be replaced: no MACHINE_HELD.
    ok(&seeded.host, "machine-destroy", json!({ "id": machine })).await;
    ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/removing" }),
    )
    .await;
}

#[tokio::test]
async fn a_start_whose_restart_finds_the_container_being_removed_starts_nothing() {
    // #4321, from review: `run-start` restarts a machine's stopped container before a run. When
    // that restart is refused because the container is being removed, and the removal then
    // finishes, the container is gone: the start refuses as for any gone container.
    let seeded = fixture::seed(&fixture::read("host"));
    seeded.started().await;
    let machine = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/start-removing" }),
    )
    .await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    seeded.runtime.restart_engine();
    seeded.runtime.remove_at_the_next_stop();
    let refused = call(
        &seeded.host,
        "run-start",
        json!({ "machine": machine, "head": PASSES, "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none", "timeoutSeconds": 600 }] }),
    )
    .await;
    let error = refused.error.expect("refused");
    assert_eq!(error.code, "MACHINE_NOT_READY", "{error:?}");
    let got = ok(&seeded.host, "machine-get", json!({ "id": machine })).await["machine"].clone();
    assert_eq!(got["runsTotal"], 0, "{got}");
    assert_eq!(got["state"], "broken", "{got}");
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
    // The run's record is the rebuild's first write: its machine's, and the rebuild's own end,
    // follow it.
    eventually("the rebuild finishes", || !seeded.supervision.rebuild_due()).await;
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
    // The stop found the runtime gone: not a refusal of the stop, so nothing is settled on it;
    // nor a confirmation, so the run and its machine are held (#3675).
    let run = seeded.records.run("r-01").unwrap().unwrap();
    assert_eq!(run.state, RunState::Running);
    assert_eq!(run.stop_unconfirmed, Some(true), "{run:?}");
    let machine = seeded.records.machine("m-01").unwrap().unwrap();
    assert_ne!(machine.state, MachineState::Broken, "{machine:?}");
    assert!(machine.stop_pending, "{machine:?}");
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
    // The later stop that took releases nothing.
    held_then_destroyed(&seeded, "m-01").await;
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
    eventually("the rebuild stops what is left in the machine", || {
        seeded
            .runtime
            .stopped()
            .iter()
            .filter(|name| **name == container)
            .count()
            > before
    })
    .await;
    // It stays held: a stop the rebuild delivers is no proof its container is gone.
    held_then_destroyed(&seeded, &machine).await;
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
    // The rebuild stops what is left, and the machine stays held until an operator destroys it.
    held_then_destroyed(&seeded, &machine).await;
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
    let labelled = seeded.runtime.labelled(HOST_ID).unwrap();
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
async fn a_create_never_takes_an_id_another_workspace_has_on_the_runtime() {
    // Another workspace's machine `m-theirs`, labelled with that workspace's id (M1 step 8):
    // its objects are not this workspace's to list or remove, but its id is still taken.
    let seeded = fixture::seed_with(&fixture::read("host"), |plugin| {
        plugin.with_drawn_ids(["m-theirs".to_owned(), "m-fresh".to_owned()])
    });
    seeded.started().await;
    seeded.runtime.hold_owned(
        "loam-os-m-theirs",
        "loam-os-m-theirs-work",
        "h-ffffffffffffffff",
        0,
    );
    let created = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/a" }),
    )
    .await;
    assert_eq!(created["machine"]["id"], "m-fresh", "{created}");
    let labelled = seeded.runtime.labelled(HOST_ID).unwrap();
    assert_eq!(labelled.other_containers, ["loam-os-m-theirs"]);
    assert_eq!(labelled.other_volumes, ["loam-os-m-theirs-work"]);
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
    let labelled = seeded.runtime.labelled(HOST_ID).unwrap();
    assert!(labelled.containers.is_empty(), "{labelled:?}");
    assert_eq!(labelled.volumes, ["loam-os-m-other-work"], "{labelled:?}");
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
    // The stop is tried again and takes: the run is lost and the machine not broken. The first
    // try was not confirmed, though, so both are held, for an operator's destroy (#3675).
    let run = seeded.records.run("r-01").unwrap().unwrap();
    assert_eq!(run.state, RunState::Lost);
    assert_eq!(run.stop_unconfirmed, Some(true), "{run:?}");
    assert_eq!(
        run.stop.as_ref().map(|stop| stop.code.as_str()),
        Some("STOP_UNCONFIRMED"),
        "{run:?}"
    );
    let machine = seeded.records.machine("m-01").unwrap().unwrap();
    assert_ne!(machine.state, MachineState::Broken, "{machine:?}");
    held_then_destroyed(&seeded, "m-01").await;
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
    // No container was made on it, and its volume is the other host's still: it carries no
    // workspace's id of this one.
    let labelled = seeded.runtime.labelled(HOST_ID).unwrap();
    assert!(labelled.containers.is_empty(), "{labelled:?}");
    assert!(
        labelled
            .other_volumes
            .contains(&"loam-os-m-race-work".to_owned()),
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
    // Held for its own run's unconfirmed stop, until an operator's destroy releases it.
    held_then_destroyed(&seeded, &machine).await;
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
    // And why its stop did not go ahead, which the machine's record carried across the restart.
    assert_eq!(
        ended.stop.as_ref().map(|stop| stop.code.as_str()),
        Some("STOP_UNCONFIRMED"),
        "{ended:?}"
    );
    assert_eq!(ended.fault.as_deref(), Some("branch"), "{ended:?}");
    // The machine stays held across the restart, until an operator's destroy releases it.
    held_then_destroyed(&restarted, &machine).await;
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
    // The rebuild stops what is left, and the machine stays held until an operator destroys it.
    eventually("the rebuild stops what is left in the machine", || {
        seeded
            .runtime
            .stopped()
            .iter()
            .filter(|name| **name == container)
            .count()
            > before
    })
    .await;
    held_then_destroyed(&seeded, &machine).await;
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
    // While that stop is open, the step ends with what it started still alive. Its supervisor,
    // told of the stop, cannot build its settle meanwhile: its own restart waits for the
    // lifecycle lock the run-stop holds, so it settles knowing how that stop ended.
    seeded.runtime.release_steps();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        seeded.supervision.settles_begun(),
        begun,
        "a settle was built while the run-stop's restart was in flight"
    );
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
    // Writes and stops take again.
    seeded.runtime.fail_stops(None);
    seeded.records.set_machines_unwritable(None);
    eventually("a stop is delivered", || count(&seeded) > before).await;
    // It stays held, never freed by a later stop, until an operator destroys it.
    held_then_destroyed(&seeded, &machine).await;
    assert_eq!(
        seeded.records.run(&run).unwrap().unwrap().state,
        RunState::Cancelled
    );
}

/// A run in flight whose step still runs in its machine (#4464): `install`'s code was kept,
/// `validate` still runs with 5 s behind it and the relay port it was told, and `report` has not
/// started.
fn still_running(code: i32) -> Value {
    still_running_in(json!(code), 5_000, &["install", "validate", "report"])
}

/// [`still_running`]'s machine with a run of the steps `labels`, the second still running for
/// `elapsed_ms` and ending with `code` (`null`: the machine keeps none).
fn still_running_in(code: Value, elapsed_ms: u64, labels: &[&str]) -> Value {
    // Pin the 2 h default timeout these elapsed-time boundary tests measure against, independent
    // of host.json's steps.maxTimeoutSeconds (raised to 18,000 s for M2 warm checkpoints).
    let mut fixture = left(json!([
        {
            "id": "m-01", "repository": "example-repo", "for": "fix/a", "size": "standard",
            "runtime": {
                "present": true,
                "exits": { "loam-os:checkout": 0, "install": 0 },
                "running": { "label": "validate", "elapsedMs": elapsed_ms, "proxyPort": 40_100, "code": code },
            },
            "runs": [{ "id": "r-01", "head": PASSES, "stateBeforeRestart": "running", "steps": steps(labels) }],
        },
    ]));
    fixture["steps"]["maxTimeoutSeconds"] = json!(7_200);
    fixture
}

async fn settled(seeded: &Seeded, run: &str) -> Value {
    eventually("the run is settled", || {
        seeded
            .records
            .run(run)
            .unwrap()
            .is_some_and(|run| run.state != RunState::Running)
    })
    .await;
    ok(&seeded.host, "run-get", json!({ "id": run })).await["run"].clone()
}

#[tokio::test]
async fn a_step_still_running_after_a_restart_is_followed_and_its_run_carries_on() {
    let seeded = fixture::seed(&still_running(0));
    seeded.runtime.release_steps();
    seeded.started().await;
    let run = settled(&seeded, "r-01").await;
    // Settled from the step's real end and the step after it, not lost, with the tree its
    // checkout had, which the lane checks before it pushes.
    assert_eq!(run["state"], "passed", "{run}");
    assert_eq!(run["tree"], tree_of(PASSES), "{run}");
    assert_eq!(run["steps"][0]["code"], 0, "{run}");
    assert_eq!(run["steps"][1]["code"], 0, "{run}");
    assert_eq!(run["steps"][2]["code"], 0, "{run}");
    // Nothing ran again: no checkout, and of the steps only the one that had not started.
    let container = "loam-os-m-01";
    assert!(seeded.runtime.checkouts(container).is_empty());
    let ran: Vec<String> = seeded
        .runtime
        .ran()
        .into_iter()
        .map(|(_, label, _)| label)
        .collect();
    assert_eq!(ran, ["report"]);
    // The step was followed for the time it had left, on the port it was told.
    let followed = seeded.runtime.followed();
    let validate = followed
        .iter()
        .find(|(_, label, _)| label == "validate")
        .unwrap();
    // Less the time since the machine described it.
    assert!(
        validate.2 <= Duration::from_secs(7_200 - 5)
            && validate.2 > Duration::from_secs(7_200 - 5 - 60),
        "{followed:?}"
    );
    assert_eq!(
        seeded.runtime.relay_ports(),
        [(container.to_owned(), 40_100)]
    );
    assert_eq!(
        run["steps"][1]["hostEnv"]["HTTPS_PROXY"], "http://127.0.0.1:40100",
        "{run}"
    );
    // Its log was made again from the machine: the checkout's, then each step's, in order, with
    // each step's place in it.
    let record = seeded.records.run("r-01").unwrap().unwrap();
    let log = std::fs::read_to_string(record.log.as_deref().unwrap()).unwrap();
    assert!(
        log.starts_with("loam-os:checkout output\ninstall output\nvalidate output\n"),
        "{log}"
    );
    let part = |index: usize| {
        let step = &record.steps[index];
        let at = |value: Option<u64>| usize::try_from(value.unwrap()).unwrap();
        log[at(step.log_start)..at(step.log_end)].to_owned()
    };
    assert_eq!(part(0), "install output\n");
    assert_eq!(part(1), "validate output\n");
    // The machine is ready for its next run, and the host says it restarted.
    let machine = ok(&seeded.host, "machine-get", json!({ "id": "m-01" })).await["machine"].clone();
    assert_eq!(machine["state"], "ready", "{machine}");
    let status = ok(&seeded.host, "host-status", json!({})).await;
    assert!(status["host"]["restartedAt"].is_string(), "{status}");
}

#[tokio::test]
async fn a_taken_up_run_is_stopped_at_its_end_like_any_other() {
    // The followed step is the run's last, so no step boundary restarts the container: only the
    // run's own last restart stops what its steps left running.
    let seeded = fixture::seed(&still_running_in(json!(0), 5_000, &["install", "validate"]));
    seeded.started().await;
    let run = settled(&seeded, "r-01").await;
    assert_eq!(run["state"], "passed", "{run}");
    assert_eq!(seeded.runtime.stopped(), ["loam-os-m-01"]);
    let machine = ok(&seeded.host, "machine-get", json!({ "id": "m-01" })).await["machine"].clone();
    assert_eq!(machine["state"], "ready", "{machine}");
}

#[tokio::test]
async fn a_taken_up_run_whose_log_cannot_be_made_again_is_lost_and_stopped() {
    // The machine no longer has the output of a step that ended, so the run's log cannot be made
    // again: the step still runs, so the run goes back to the rebuild, which settles it lost and
    // stops it, rather than freeing a machine its step still uses.
    let seeded = fixture::seed(&still_running(0));
    seeded.runtime.lose_output("install");
    seeded.started().await;
    let run = settled(&seeded, "r-01").await;
    assert_eq!(run["state"], "lost", "{run}");
    assert_eq!(run["fault"], "host", "{run}");
    assert_eq!(run["reason"], "host-restarted", "{run}");
    let followed = seeded.runtime.followed();
    assert!(
        !followed.iter().any(|(_, label, _)| label == "validate"),
        "{followed:?}"
    );
    assert!(seeded.runtime.ran().is_empty());
    eventually("the machine is stopped", || {
        seeded
            .runtime
            .stopped()
            .contains(&"loam-os-m-01".to_owned())
    })
    .await;
    let machine = ok(&seeded.host, "machine-get", json!({ "id": "m-01" })).await["machine"].clone();
    assert_eq!(machine["state"], "ready", "{machine}");
}

#[tokio::test]
async fn a_followed_step_that_ended_in_its_timeouts_last_seconds_with_no_code_timed_out() {
    // The wrapper keeps no code for a step that ends in its timeout's last 10 s; followed, such a
    // step is the timeout's, as the host that started it would have stopped it, not a failure.
    let seeded = fixture::seed(&still_running_in(
        Value::Null,
        7_195_000,
        &["install", "validate", "report"],
    ));
    seeded.started().await;
    let run = settled(&seeded, "r-01").await;
    assert_eq!(run["state"], "timed-out", "{run}");
    assert!(seeded.runtime.ran().is_empty());
}

#[tokio::test]
async fn a_followed_step_already_past_its_timeout_gets_the_grace_to_copy_its_output() {
    // Past its 2 h timeout when the rebuild found it: followed for the supervisor's minute of
    // grace, not for nothing, so what it wrote is still copied before it is stopped.
    let seeded = fixture::seed(&still_running_in(
        Value::Null,
        7_260_000,
        &["install", "validate", "report"],
    ));
    seeded.started().await;
    let run = settled(&seeded, "r-01").await;
    assert_eq!(run["state"], "timed-out", "{run}");
    let followed = seeded.runtime.followed();
    let validate = followed
        .iter()
        .find(|(_, label, _)| label == "validate")
        .unwrap();
    assert_eq!(validate.2, Duration::from_secs(60), "{followed:?}");
}

#[tokio::test]
async fn a_followed_step_that_fails_ends_its_run_there() {
    let seeded = fixture::seed(&still_running(2));
    seeded.started().await;
    let run = settled(&seeded, "r-01").await;
    assert_eq!(run["state"], "failed", "{run}");
    assert_eq!(run["failed"], "validate", "{run}");
    assert_eq!(run["fault"], "branch", "{run}");
    assert_eq!(run["steps"][1]["code"], 2, "{run}");
    assert!(seeded.runtime.ran().is_empty());
}

#[tokio::test]
async fn a_followed_step_whose_network_is_not_given_back_fails_as_the_hosts() {
    let mut fixture = still_running(1);
    fixture["machines"][0]["runs"][0]["steps"][1]["network"] = json!("registries");
    let seeded = fixture::seed(&fixture);
    seeded
        .runtime
        .fail_relays(Some("the relay could not listen on its port"));
    seeded.started().await;
    let run = settled(&seeded, "r-01").await;
    assert_eq!(run["state"], "failed", "{run}");
    assert_eq!(run["failed"], "validate", "{run}");
    assert_eq!(run["fault"], "host", "{run}");
    assert!(
        run["reason"]
            .as_str()
            .unwrap()
            .contains("its relay was not started again after the host restarted"),
        "{run}"
    );
}

#[tokio::test]
async fn a_followed_step_with_no_hosts_to_reach_fails_as_its_own_without_its_relay() {
    // Its policy names no host, so the relay it did not get back carried nothing it could use.
    let seeded = fixture::seed(&still_running(1));
    seeded
        .runtime
        .fail_relays(Some("the relay could not listen on its port"));
    seeded.started().await;
    let run = settled(&seeded, "r-01").await;
    assert_eq!(run["state"], "failed", "{run}");
    assert_eq!(run["failed"], "validate", "{run}");
    assert_eq!(run["fault"], "branch", "{run}");
}

#[tokio::test]
async fn a_run_whose_step_before_failed_is_not_followed_but_settled() {
    // A step after one that exited non-zero never starts: whatever runs is not the run's.
    let mut fixture = still_running(0);
    fixture["machines"][0]["runtime"]["exits"]["install"] = json!(1);
    let seeded = fixture::seed(&fixture);
    seeded.started().await;
    let run = settled(&seeded, "r-01").await;
    assert_eq!(run["state"], "lost", "{run}");
    assert_eq!(run["reason"], LOST_AT_START, "{run}");
    assert!(seeded.runtime.followed().is_empty());
}
