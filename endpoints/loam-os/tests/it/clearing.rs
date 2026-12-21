//! Clearing (M1 step 8, #2920): the reaper, which destroys idle machines past their time on a
//! schedule and prunes on another, and `host-prune`'s rules beyond scenario 16: nothing of an
//! active machine goes (#3167), a log goes before its record, a leftover the runtime keeps is
//! named, a prune is carried out with the journal down, and the mirror drops only the commits no
//! record names, against real `git`.
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use afd::CommandResult;
use loam_os_host::reaper::{EXPIRED, REAPER, Reaped, Reaper};
use loam_os_host::records::Records;
use loam_os_host::source::{GitMirror, Source, commit_ref};
use serde_json::{Value, json};

use crate::support::call_as;
use crate::support::fixture::{self, Seeded};
use crate::support::held_cleanup::{
    LetGo, start_waits_for_the_held_stop, stopped_with_its_cleanup_held,
};

/// A head whose steps pass, one whose validate step never ends, and the base branch's head.
const PASSES: &str = "3f9a2c4e5b6d7081928374a5b6c7d8e9f0a1b2c3";
const HANGS: &str = "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d";
const MAIN: &str = "0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f";

const MINUTE: i64 = 60_000;
const DAY: i64 = 86_400_000;

fn seeded() -> Seeded {
    fixture::seed(&fixture::load("fixtures/host.json", None))
}

fn leftovers() -> Seeded {
    fixture::seed(&fixture::load("fixtures/leftovers.json", Some("host.json")))
}

async fn call(host: &umbel::Host, name: &str, input: Value) -> CommandResult<Value> {
    call_as(host, "clearing", name, input).await
}

async fn ok(host: &umbel::Host, name: &str, input: Value) -> Value {
    let result = call(host, name, input).await;
    assert!(result.success, "{name}: {result:?}");
    result.data.unwrap()
}

async fn machine(seeded: &Seeded, input: Value) -> String {
    let data = ok(&seeded.host, "machine-create", input).await;
    data["machine"]["id"].as_str().unwrap().to_owned()
}

async fn start(seeded: &Seeded, machine: &str, head: &str) -> String {
    let data = ok(
        &seeded.host,
        "run-start",
        json!({
            "machine": machine,
            "head": head,
            "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none", "timeoutSeconds": 600 }],
        }),
    )
    .await;
    data["run"]["id"].as_str().unwrap().to_owned()
}

async fn wait(seeded: &Seeded, run: &str) -> Value {
    seeded.runtime.release_steps();
    let data = ok(
        &seeded.host,
        "run-wait",
        json!({ "id": run, "timeoutMs": 10_000 }),
    )
    .await;
    assert_eq!(data["waitExpired"], false, "{data}");
    data["run"].clone()
}

async fn state_of(seeded: &Seeded, id: &str) -> String {
    let data = ok(&seeded.host, "machine-get", json!({ "id": id })).await;
    data["machine"]["state"].as_str().unwrap().to_owned()
}

/// Wait up to five seconds for `id` to be destroyed.
async fn destroyed_soon(seeded: &Seeded, id: &str) -> bool {
    let until = Instant::now() + Duration::from_secs(5);
    while Instant::now() < until {
        if state_of(seeded, id).await == "destroyed" {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    false
}

fn reaper(seeded: &Seeded) -> Reaper {
    Reaper::new(Arc::clone(&seeded.records) as Arc<dyn Records>)
}

/// Run `reaper` beside the host, as `serve` runs it beside the server.
fn run_beside(seeded: &Seeded, reaper: Reaper) -> tokio::task::JoinHandle<()> {
    let host = Arc::clone(&seeded.host);
    tokio::spawn(async move { reaper.run(&host).await })
}

/// The commands the event log holds, with their actors, in order.
async fn events(seeded: &Seeded) -> Vec<(String, Value)> {
    let data = ok(
        &seeded.host,
        "event-list",
        json!({ "consumer": "clearing-test", "limit": 100 }),
    )
    .await;
    data["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|event| {
            (
                event["command"].as_str().unwrap().to_owned(),
                event["actor"].clone(),
            )
        })
        .collect()
}

#[tokio::test]
async fn the_reaper_destroys_idle_machines_past_their_time_on_its_schedule() {
    let seeded = seeded();
    let clock = seeded.clock.clone().unwrap();
    // Two of the default 120 minutes, one of 300.
    let idle = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/idle" }),
    )
    .await;
    let busy = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/busy" }),
    )
    .await;
    let young = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/young", "ttlMinutes": 300 }),
    )
    .await;
    let run = start(&seeded, &busy, HANGS).await;
    seeded.runtime.release_steps();
    assert!(seeded.runtime.wait_for_a_hang(Duration::from_secs(10)));

    // Nothing has expired yet; the fixture's destroyed machine has no expiry and is not active.
    let reaper = reaper(&seeded);
    assert_eq!(reaper.reap(&seeded.host).await, Reaped::default());

    // Past the two machines' time: the idle one goes, the busy one is left while its run runs,
    // and the young one is not yet due.
    clock.advance(121 * MINUTE);
    assert_eq!(
        reaper.reap(&seeded.host).await,
        Reaped {
            destroyed: vec![idle.clone()],
            left: vec![busy.clone()],
        }
    );
    let gone = ok(&seeded.host, "machine-get", json!({ "id": idle })).await;
    assert_eq!(
        gone["machine"]["destroyedBy"],
        json!({ "kind": "service", "id": REAPER })
    );
    assert_eq!(gone["machine"]["reason"], EXPIRED);
    assert_eq!(state_of(&seeded, &busy).await, "busy");
    assert_eq!(state_of(&seeded, &young).await, "ready");
    // Its run still runs: the reaper never forces.
    let running = ok(&seeded.host, "run-get", json!({ "id": run })).await;
    assert_eq!(running["run"]["state"], "running", "{running}");
    // A round that read the machine before its run began: the record it chose from says ready,
    // so it asks, and `machine-destroy` refuses it under the lock (`RUN_ACTIVE`). With `force`
    // it would be gone, and its run cancelled.
    let mut stale = seeded.records.machine(&busy).unwrap().unwrap();
    stale.state = loam_os_host::records::MachineState::Ready;
    let busy_record = seeded.records.machine(&busy).unwrap().unwrap();
    seeded.records.put_machine(&stale).unwrap();
    assert_eq!(
        reaper.reap(&seeded.host).await,
        Reaped {
            destroyed: vec![],
            left: vec![busy.clone()],
        }
    );
    let running = ok(&seeded.host, "run-get", json!({ "id": run })).await;
    assert_eq!(running["run"]["state"], "running", "{running}");
    seeded.records.put_machine(&busy_record).unwrap();

    // On its schedule, beside the host: once the run ends, a later round destroys the busy one.
    let beside = run_beside(
        &seeded,
        reaper.with_schedule(Duration::from_millis(50), Duration::from_secs(3600)),
    );
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(
        state_of(&seeded, &busy).await,
        "busy",
        "left while its run runs"
    );
    ok(&seeded.host, "run-stop", json!({ "id": run })).await;
    assert!(
        destroyed_soon(&seeded, &busy).await,
        "the next round takes it"
    );
    let stopped = ok(&seeded.host, "run-get", json!({ "id": run })).await;
    assert_eq!(stopped["run"]["state"], "cancelled", "{stopped}");
    assert_eq!(state_of(&seeded, &young).await, "ready");
    // And the young one when its own time comes.
    clock.advance(180 * MINUTE);
    assert!(destroyed_soon(&seeded, &young).await);
    beside.abort();

    // Each destroy is the reaper's, in the event log beside the callers' calls.
    let destroys: Vec<Value> = events(&seeded)
        .await
        .into_iter()
        .filter(|(command, _)| command == "machine-destroy")
        .map(|(_, actor)| actor)
        .collect();
    assert_eq!(
        destroys,
        vec![json!({ "kind": "service", "id": REAPER }); 3],
        "{destroys:?}"
    );
}

#[tokio::test]
async fn no_run_starts_in_a_machine_past_its_time_whatever_the_reaper_has_done() {
    // #4321: a machine expired while its run ran, the run passed, and the next run was started
    // in it while the reaper's removal of its container went on past the reaper's call (here,
    // a removal the runtime did not confirm): the run was lost under it. A machine past its
    // `expiresAt` is the reaper's, so `run-start` refuses it, before and after the reaper's try.
    let seeded = seeded();
    let clock = seeded.clock.clone().unwrap();
    let id = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/expired" }),
    )
    .await;
    let first = start(&seeded, &id, PASSES).await;
    assert_eq!(wait(&seeded, &first).await["state"], "passed");
    clock.advance(121 * MINUTE);
    let input = json!({
        "machine": id,
        "head": PASSES,
        "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none", "timeoutSeconds": 600 }],
    });
    let refused = call(&seeded.host, "run-start", input.clone()).await;
    let error = refused.error.expect("refused");
    assert_eq!(error.code, "MACHINE_EXPIRED", "{error:?}");
    assert!(
        error
            .suggestion
            .as_deref()
            .is_some_and(|s| s.contains("machine-create")),
        "{error:?}"
    );
    // The reaper's destroy does not take (its removal outlives the call): the machine is still
    // ready in its record, and still refused.
    seeded
        .runtime
        .fail_removals(Some("`docker rm --force` did not answer within 5000 ms"));
    let reaped = reaper(&seeded).reap(&seeded.host).await;
    assert!(reaped.destroyed.is_empty(), "{reaped:?}");
    assert_eq!(state_of(&seeded, &id).await, "ready");
    let again = call(&seeded.host, "run-start", input).await;
    assert_eq!(again.error.expect("refused").code, "MACHINE_EXPIRED");
    // The branch's run goes to a new machine once this one is destroyed.
    seeded.runtime.fail_removals(None);
    ok(&seeded.host, "machine-destroy", json!({ "id": id })).await;
    let fresh = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/expired" }),
    )
    .await;
    assert_ne!(fresh, id);
    let next = start(&seeded, &fresh, PASSES).await;
    assert_eq!(wait(&seeded, &next).await["state"], "passed");
}

#[tokio::test]
async fn a_start_that_waited_for_the_lock_past_its_machines_time_is_refused() {
    // #4321, from review: a start judges expiry at admission, under the lock, not when it was
    // asked: one that waited behind another call's lock until its machine expired starts nothing.
    let seeded = seeded();
    let clock = seeded.clock.clone().unwrap();
    let holder = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/holder", "ttlMinutes": 300 }),
    )
    .await;
    let waiting = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/waiting" }),
    )
    .await;
    let run = start(&seeded, &holder, HANGS).await;
    seeded.runtime.release_steps();
    assert!(seeded.runtime.wait_for_a_hang(Duration::from_secs(10)));
    struct LetGo(Arc<crate::support::fakes::FakeRuntime>);
    impl Drop for LetGo {
        fn drop(&mut self) {
            self.0.let_the_held_stop_go();
        }
    }
    let _let_go = LetGo(Arc::clone(&seeded.runtime));
    // A run-stop holds the lifecycle lock while its restart is held.
    seeded.runtime.hold_the_next_stop();
    let stopping = tokio::spawn({
        let host = Arc::clone(&seeded.host);
        let run = run.clone();
        async move { call(&host, "run-stop", json!({ "id": run })).await }
    });
    assert!(
        tokio::task::spawn_blocking({
            let runtime = Arc::clone(&seeded.runtime);
            move || runtime.wait_for_the_held_stop(Duration::from_secs(10))
        })
        .await
        .unwrap()
    );
    // Asked within the machine's time, it waits for the lock while the time passes.
    let starting = tokio::spawn({
        let host = Arc::clone(&seeded.host);
        let waiting = waiting.clone();
        async move {
            call(
                &host,
                "run-start",
                json!({
                    "machine": waiting,
                    "head": PASSES,
                    "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none", "timeoutSeconds": 600 }],
                }),
            )
            .await
        }
    });
    tokio::time::sleep(Duration::from_millis(500)).await;
    clock.advance(121 * MINUTE);
    seeded.runtime.let_the_held_stop_go();
    assert!(stopping.await.unwrap().success);
    let started = starting.await.unwrap();
    let error = started.error.expect("refused");
    assert_eq!(error.code, "MACHINE_EXPIRED", "{error:?}");
}

#[tokio::test]
async fn the_reaper_leaves_a_machine_whose_stop_or_settle_is_still_to_be_carried_out() {
    // Past their time, one machine's stop was not confirmed and another's run's end is kept on
    // its record until the run's own record holds it (M1 step 7): what a run left may still run
    // in either, so neither is destroyed until the rebuild has carried it out, even when its
    // record says ready.
    let seeded = seeded();
    let clock = seeded.clock.clone().unwrap();
    let pending = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/pending" }),
    )
    .await;
    let settling = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/settling" }),
    )
    .await;
    let mut record = seeded.records.machine(&pending).unwrap().unwrap();
    record.stop_pending = true;
    seeded.records.put_machine(&record).unwrap();
    let mut record = seeded.records.machine(&settling).unwrap().unwrap();
    record.settling = Some(loam_os_host::records::SettlingRecord {
        run: "r-settling".to_owned(),
        state: loam_os_host::records::RunState::Failed,
        fault: Some("branch".to_owned()),
        failed: None,
        limit: None,
        reason: None,
        ended_at: None,
        stop: None,
    });
    seeded.records.put_machine(&record).unwrap();
    // And one whose last run was cancelled without the runtime confirming its stop (#3240): the
    // active index names it, though the machine's record says ready.
    let unconfirmed = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/unconfirmed" }),
    )
    .await;
    let mut cancelled = old_run("r-unconfirmed", MAIN);
    cancelled.machine.clone_from(&unconfirmed);
    cancelled.state = loam_os_host::records::RunState::Cancelled;
    cancelled.stop_unconfirmed = Some(true);
    seeded.records.put_run(&cancelled).unwrap();
    clock.advance(121 * MINUTE);
    let mut left = vec![pending.clone(), settling.clone(), unconfirmed.clone()];
    left.sort();
    assert_eq!(
        reaper(&seeded).reap(&seeded.host).await,
        Reaped {
            destroyed: vec![],
            left,
        }
    );
    assert_eq!(state_of(&seeded, &pending).await, "ready");
    assert_eq!(state_of(&seeded, &settling).await, "ready");
    assert_eq!(state_of(&seeded, &unconfirmed).await, "ready");
}

/// A destroyed machine's record, destroyed long ago.
fn destroyed_machine(id: &str) -> loam_os_host::records::MachineRecord {
    loam_os_host::records::MachineRecord {
        v: loam_os_host::records::RECORD_VERSION,
        id: id.to_owned(),
        repository: "afd".to_owned(),
        branch: format!("fix/{id}"),
        size: Some("lane".to_owned()),
        limits: None,
        image: None,
        state: loam_os_host::records::MachineState::Destroyed,
        created_at: None,
        expires_at: None,
        destroyed_at: Some(loam_os_host::records::instant_text(0)),
        destroyed_by: None,
        reason: None,
        container: None,
        volumes: BTreeMap::new(),
        dispatch_id: None,
        stop_pending: false,
        last_run: None,
        settling: None,
        from: None,
        checkpointing: None,
        baseline_bytes: BTreeMap::new(),
    }
}

#[tokio::test]
async fn a_prune_keeps_each_machines_run_index_to_the_runs_left() {
    use loam_os_host::records::{FileRecords, RunState};
    // The records on disk, with their per-machine index (#3247): a destroyed machine with two
    // runs past their time, one recent and one cancelled without the runtime confirming its stop;
    // another with one run past its time; and one whose index names a run whose file is gone.
    let (_dir, root) = crate::support::workspace(crate::support::EXAMPLE);
    let records = FileRecords::in_state(&root.join("state"));
    for id in ["m-kept", "m-gone", "m-stale"] {
        records.put_machine(&destroyed_machine(id)).unwrap();
    }
    let run = |id: &str, machine: &str, ended: &str| {
        let mut run = old_run(id, MAIN);
        run.machine = machine.to_owned();
        run.ended_at = Some(ended.to_owned());
        run
    };
    let long_ago = loam_os_host::records::instant_text(0);
    for record in [
        run("r-old-1", "m-kept", &long_ago),
        run("r-old-2", "m-kept", &long_ago),
        run("r-recent", "m-kept", "2030-02-28T00:00:00Z"),
        run("r-gone", "m-gone", &long_ago),
        run("r-stale", "m-stale", &long_ago),
    ] {
        records.put_run(&record).unwrap();
    }
    let mut unconfirmed = run("r-unconfirmed", "m-kept", &long_ago);
    unconfirmed.state = RunState::Cancelled;
    unconfirmed.stop_unconfirmed = Some(true);
    records.put_run(&unconfirmed).unwrap();
    let index = root.join("state/loamos/records");
    std::fs::remove_file(index.join("runs/r-stale.json")).unwrap();
    assert!(index.join("by-machine/m-stale.json").is_file());

    let runtime = Arc::new(crate::support::fakes::FakeRuntime::reachable(
        "fake", "29.9.3",
    ));
    let plugin = loam_os_host::LoamOs::default()
        .with_runtime(runtime)
        .with_host_id(fixture::HOST_ID);
    let now = afd::ClockInstant::parse("2030-03-01T00:00:00Z").unwrap();
    let host = crate::support::host(&root, plugin, None, Some(now));
    let result = call(&host, "host-prune", json!({})).await;
    // The unconfirmed stop is never even tried: no removal of it was refused.
    assert!(result.success && result.warnings.is_none(), "{result:?}");
    let pruned = result.data.unwrap();
    assert_eq!(pruned["expired"]["runs"], 3, "{pruned}");

    // A new process's view: each index lists exactly the runs left, the active one still names
    // the unconfirmed stop, and a machine whose runs all went has no index files left.
    let after = FileRecords::in_state(&root.join("state"));
    let ids = |runs: Vec<loam_os_host::records::RunRecord>| -> Vec<String> {
        runs.into_iter().map(|run| run.id).collect()
    };
    assert_eq!(
        ids(after.machine_runs("m-kept").unwrap()),
        ["r-recent", "r-unconfirmed"]
    );
    assert_eq!(
        ids(after.active_machine_runs("m-kept").unwrap()),
        ["r-unconfirmed"]
    );
    let listed: Value =
        serde_json::from_slice(&std::fs::read(index.join("by-machine/m-kept.json")).unwrap())
            .unwrap();
    assert_eq!(listed["runs"], json!(["r-recent", "r-unconfirmed"]));
    assert!(
        after.machine("m-kept").unwrap().is_some(),
        "it still has runs"
    );
    for gone in ["m-gone", "m-stale"] {
        assert!(after.machine(gone).unwrap().is_none(), "{gone}: {pruned}");
        assert!(
            !index.join(format!("by-machine/{gone}.json")).exists(),
            "{gone}"
        );
        assert!(
            !index.join(format!("active/{gone}.json")).exists(),
            "{gone}"
        );
    }
}

#[tokio::test]
async fn a_crash_between_a_runs_record_and_its_active_entry_never_blocks_cleanup() {
    use loam_os_host::records::{FileRecords, RunState};
    let (_dir, root) = crate::support::workspace(crate::support::EXAMPLE);
    let index = root.join("state/loamos/records");
    {
        let records = FileRecords::in_state(&root.join("state"));
        for id in ["m-ended", "m-started"] {
            records.put_machine(&destroyed_machine(id)).unwrap();
        }
        // At a run's end: its final record was written and the host stopped before its entry
        // left `active/`.
        let mut running = old_run("r-ended", MAIN);
        running.machine = "m-ended".to_owned();
        running.state = RunState::Running;
        records.put_run(&running).unwrap();
    }
    let mut ended = old_run("r-ended", MAIN);
    ended.machine = "m-ended".to_owned();
    std::fs::write(
        index.join("runs/r-ended.json"),
        serde_json::to_vec_pretty(&ended).unwrap(),
    )
    .unwrap();
    assert!(index.join("active/m-ended.json").is_file());
    // At a run's start: its `active/` entry was written and the host stopped before its record.
    std::fs::write(
        index.join("active/m-started.json"),
        br#"{ "v": 1, "runs": ["r-never-written"] }"#,
    )
    .unwrap();

    // A new host over the same state prunes both, and leaves no index of either.
    let runtime = Arc::new(crate::support::fakes::FakeRuntime::reachable(
        "fake", "29.9.3",
    ));
    let plugin = loam_os_host::LoamOs::default()
        .with_runtime(runtime)
        .with_host_id(fixture::HOST_ID);
    let now = afd::ClockInstant::parse("2030-03-01T00:00:00Z").unwrap();
    let host = crate::support::host(&root, plugin, None, Some(now));
    let result = call(&host, "host-prune", json!({})).await;
    assert!(result.success && result.warnings.is_none(), "{result:?}");
    let after = FileRecords::in_state(&root.join("state"));
    assert!(after.run("r-ended").unwrap().is_none(), "{result:?}");
    for machine in ["m-ended", "m-started"] {
        assert!(
            after.machine(machine).unwrap().is_none(),
            "{machine}: {result:?}"
        );
        for dir in ["by-machine", "active"] {
            assert!(
                !index.join(format!("{dir}/{machine}.json")).exists(),
                "{dir}/{machine}"
            );
        }
    }
}

#[tokio::test]
async fn destroying_a_machine_whose_stop_was_refused_clears_its_runs_hold() {
    // A run-stop the runtime did not confirm, then a rebuild that could not stop it either, which
    // leaves the machine broken and says to destroy it.
    let seeded = seeded();
    let id = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/refused" }),
    )
    .await;
    let run = start(&seeded, &id, HANGS).await;
    seeded.runtime.release_steps();
    assert!(seeded.runtime.wait_for_a_hang(Duration::from_secs(10)));
    seeded
        .runtime
        .fail_stops(Some("the engine refused the restart"));
    ok(&seeded.host, "run-stop", json!({ "id": run })).await;
    let mut record = seeded.records.machine(&id).unwrap().unwrap();
    record.state = loam_os_host::records::MachineState::Broken;
    record.stop_pending = false;
    seeded.records.put_machine(&record).unwrap();
    assert_eq!(
        seeded.records.run(&run).unwrap().unwrap().stop_unconfirmed,
        Some(true)
    );
    // The operator destroys it: its container goes, and with it the hold on its run.
    ok(&seeded.host, "machine-destroy", json!({ "id": id })).await;
    assert_eq!(state_of(&seeded, &id).await, "destroyed");
    assert_eq!(
        seeded.records.run(&run).unwrap().unwrap().stop_unconfirmed,
        None
    );
    assert!(seeded.records.active_machine_runs(&id).unwrap().is_empty());
}

#[tokio::test]
async fn the_reapers_destroy_refuses_a_machine_that_took_a_hold_since_its_scan() {
    // Under the lifecycle lock, after the reaper chose it: a machine whose run was cancelled
    // without the runtime confirming its stop, and one with a stop still to carry out.
    let seeded = seeded();
    let unconfirmed = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/held" }),
    )
    .await;
    let mut cancelled = old_run("r-held", MAIN);
    cancelled.machine.clone_from(&unconfirmed);
    cancelled.state = loam_os_host::records::RunState::Cancelled;
    cancelled.stop_unconfirmed = Some(true);
    seeded.records.put_run(&cancelled).unwrap();
    let pending = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/pending" }),
    )
    .await;
    let mut record = seeded.records.machine(&pending).unwrap().unwrap();
    record.stop_pending = true;
    seeded.records.put_machine(&record).unwrap();
    for id in [&unconfirmed, &pending] {
        let refused = loam_os_host::call_as_service(
            &seeded.host,
            REAPER,
            "machine-destroy",
            json!({ "id": id, "reason": EXPIRED }),
        )
        .await;
        assert_eq!(
            refused.error.as_ref().map(|error| error.code.as_str()),
            Some("RUN_ACTIVE"),
            "{id}: {refused:?}"
        );
        assert_eq!(state_of(&seeded, id).await, "ready");
    }
}

/// A ready machine whose last run was cancelled without the runtime confirming its stop: the
/// machine's id, its container's name and the run's id.
async fn held_stop(seeded: &Seeded, branch: &str) -> (String, String, String) {
    let id = machine(
        seeded,
        json!({ "repository": "example-repo", "for": branch }),
    )
    .await;
    let container = seeded
        .records
        .machine(&id)
        .unwrap()
        .unwrap()
        .container
        .unwrap();
    let run = format!("r-held-{}", &id[2..]);
    let mut cancelled = old_run(&run, MAIN);
    cancelled.machine.clone_from(&id);
    cancelled.state = loam_os_host::records::RunState::Cancelled;
    cancelled.stop_unconfirmed = Some(true);
    seeded.records.put_run(&cancelled).unwrap();
    (id, container, run)
}

fn warnings_of(result: &CommandResult<Value>) -> Vec<(String, String)> {
    result
        .warnings
        .iter()
        .flatten()
        .map(|warning| (warning.code.clone(), warning.message.clone()))
        .collect()
}

#[tokio::test]
async fn a_retried_stop_never_restarts_an_unrelated_container_at_the_recorded_name() {
    // Another client removed the machine's container and made its own, with no Loam OS label,
    // under the name.
    let seeded = seeded();
    let (_, container, run) = held_stop(&seeded, "fix/renamed").await;
    seeded.runtime.hold_unrelated_container(&container);
    let retried = call(&seeded.host, "run-stop", json!({ "id": run })).await;
    assert!(retried.success, "{retried:?}");
    let warnings = warnings_of(&retried);
    assert_eq!(warnings.len(), 1, "{retried:?}");
    assert_eq!(warnings[0].0, "CONTAINER_UNOWNED", "{retried:?}");
    assert!(warnings[0].1.contains("not Loam OS's"), "{retried:?}");
    assert!(
        !seeded.runtime.stopped().contains(&container),
        "a container that is not the host's was restarted"
    );
    assert_eq!(
        seeded.records.run(&run).unwrap().unwrap().stop_unconfirmed,
        Some(true)
    );
}

#[tokio::test]
async fn a_refused_retry_of_a_stop_held_only_on_its_run_holds_its_machine_too() {
    // A record from before the machine's own flag: the hold is on the run alone, and the
    // container is another workspace's, so the retried stop is refused.
    let seeded = seeded();
    let (id, container, run) = held_stop(&seeded, "fix/run-only").await;
    assert!(!seeded.records.machine(&id).unwrap().unwrap().stop_pending);
    seeded
        .runtime
        .label_owner(&container, Some("h-ffffffffffffffff"));
    let retried = call(&seeded.host, "run-stop", json!({ "id": run })).await;
    assert_eq!(
        warnings_of(&retried)[0].0,
        "CONTAINER_FOREIGN",
        "{retried:?}"
    );
    // It wrote the machine's hold, and says it changed something; a repeat changes nothing.
    assert_eq!(
        retried.data.as_ref().unwrap()["changed"],
        true,
        "{retried:?}"
    );
    let again = call(&seeded.host, "run-stop", json!({ "id": run })).await;
    assert_eq!(again.data.as_ref().unwrap()["changed"], false, "{again:?}");
    // Held on both records now (#3675).
    let machine = seeded.records.machine(&id).unwrap().unwrap();
    assert!(machine.stop_pending, "the machine is not held: {machine:?}");
    assert_ne!(
        machine.state,
        loam_os_host::records::MachineState::Ready,
        "{machine:?}"
    );
    assert_eq!(
        seeded.records.run(&run).unwrap().unwrap().stop_unconfirmed,
        Some(true)
    );
}

#[tokio::test]
async fn a_destroy_of_a_machine_whose_record_names_no_container_holds_it() {
    // A record made or damaged by hand, with no hold before: nothing can be inspected or removed
    // by its name, so nothing is removed and it is held, never destroyed (#3675).
    let seeded = seeded();
    let id = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/no-name" }),
    )
    .await;
    let mut record = seeded.records.machine(&id).unwrap().unwrap();
    let container = record.container.take().unwrap();
    seeded.records.put_machine(&record).unwrap();
    for changed in [true, false] {
        let destroy = call(&seeded.host, "machine-destroy", json!({ "id": id })).await;
        assert!(destroy.success, "{destroy:?}");
        assert_eq!(
            destroy.data.as_ref().unwrap()["destroyed"],
            false,
            "{destroy:?}"
        );
        // The first holds it; a repeat writes nothing and says so.
        assert_eq!(
            destroy.data.as_ref().unwrap()["changed"],
            changed,
            "{destroy:?}"
        );
        let warnings = warnings_of(&destroy);
        assert_eq!(warnings[0].0, "CONTAINER_UNRECORDED", "{destroy:?}");
        assert!(warnings[0].1.contains(&container), "{destroy:?}");
        let kept = seeded.records.machine(&id).unwrap().unwrap();
        assert_eq!(kept.state, loam_os_host::records::MachineState::Broken);
        assert!(kept.stop_pending, "{kept:?}");
    }
    // Nothing of it was removed.
    let listed = seeded.runtime.listed();
    assert!(listed.containers.contains(&container), "{listed:?}");
    for volume in record.volumes.values() {
        assert!(listed.volumes.contains(volume), "{volume}: {listed:?}");
    }
}

#[tokio::test]
async fn a_retried_stop_never_holds_or_restarts_a_machine_a_later_run_has_taken() {
    // An old run held on its own record alone; the machine has since taken a later run, which
    // has ended, so the container at the name is that run's.
    let seeded = seeded();
    let (id, container, run) = held_stop(&seeded, "fix/moved-on").await;
    let mut later = old_run("r-later-run", MAIN);
    later.machine.clone_from(&id);
    later.state = loam_os_host::records::RunState::Passed;
    seeded.records.put_run(&later).unwrap();
    let mut record = seeded.records.machine(&id).unwrap().unwrap();
    record.last_run = Some(later.id.clone());
    seeded.records.put_machine(&record).unwrap();
    let retried = call(&seeded.host, "run-stop", json!({ "id": run })).await;
    assert!(retried.success, "{retried:?}");
    // Neither held nor restarted for the old run (#3675).
    assert!(
        !seeded.runtime.stopped().contains(&container),
        "a later run's container was restarted for an earlier run"
    );
    let kept = seeded.records.machine(&id).unwrap().unwrap();
    assert!(!kept.stop_pending, "{kept:?}");
    assert_eq!(kept.state, loam_os_host::records::MachineState::Ready);
}

#[tokio::test]
async fn a_running_run_on_a_machine_whose_record_names_no_container_is_held_when_stopped() {
    // Two machines, each running a step, whose records then lose their container's name: one is
    // stopped with run-stop, the other destroyed with force. Nothing can be inspected or stopped
    // by a name, so both the run and its machine are held, with CONTAINER_UNRECORDED (#3675).
    let seeded = seeded();
    let mut started = Vec::new();
    for branch in ["fix/unnamed-stop", "fix/unnamed-force"] {
        let id = machine(
            &seeded,
            json!({ "repository": "example-repo", "for": branch }),
        )
        .await;
        let run = start(&seeded, &id, HANGS).await;
        seeded.runtime.release_steps();
        started.push((id, run));
    }
    let until = Instant::now() + Duration::from_secs(10);
    while seeded
        .runtime
        .ran()
        .iter()
        .filter(|(_, label, _)| label == "validate")
        .count()
        < 2
    {
        assert!(Instant::now() < until, "the steps never began");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    for (id, _) in &started {
        let mut record = seeded.records.machine(id).unwrap().unwrap();
        record.container = None;
        seeded.records.put_machine(&record).unwrap();
    }
    let stopped = call(&seeded.host, "run-stop", json!({ "id": started[0].1 })).await;
    assert!(stopped.success, "{stopped:?}");
    assert!(
        warnings_of(&stopped)
            .iter()
            .any(|(code, _)| code == "CONTAINER_UNRECORDED"),
        "{stopped:?}"
    );
    let forced = call(
        &seeded.host,
        "machine-destroy",
        json!({ "id": started[1].0, "force": true }),
    )
    .await;
    assert!(forced.success, "{forced:?}");
    assert_eq!(
        forced.data.as_ref().unwrap()["destroyed"],
        false,
        "{forced:?}"
    );
    assert_eq!(
        warnings_of(&forced)[0].0,
        "CONTAINER_UNRECORDED",
        "{forced:?}"
    );
    for (id, run) in &started {
        let held = seeded.records.run(run).unwrap().unwrap();
        assert_eq!(held.stop_unconfirmed, Some(true), "{held:?}");
        let machine = seeded.records.machine(id).unwrap().unwrap();
        assert!(machine.stop_pending, "{machine:?}");
        assert_ne!(
            machine.state,
            loam_os_host::records::MachineState::Ready,
            "{machine:?}"
        );
    }
}

#[tokio::test]
async fn a_retried_stop_on_another_workspaces_container_says_whose_it_is() {
    let seeded = seeded();
    let (_, container, run) = held_stop(&seeded, "fix/theirs").await;
    seeded
        .runtime
        .label_owner(&container, Some("h-ffffffffffffffff"));
    let retried = call(&seeded.host, "run-stop", json!({ "id": run })).await;
    let warnings = warnings_of(&retried);
    assert_eq!(warnings.len(), 1, "{retried:?}");
    assert_eq!(warnings[0].0, "CONTAINER_FOREIGN", "{retried:?}");
    // That workspace's to resolve: named, and never a removal here.
    assert!(warnings[0].1.contains("h-ffffffffffffffff"), "{retried:?}");
    assert!(!warnings[0].1.contains("rm --force"), "{retried:?}");
    assert!(!seeded.runtime.stopped().contains(&container));
}

#[tokio::test]
async fn a_destroy_held_by_a_container_it_cannot_remove_finishes_once_it_is_gone() {
    // A broken machine, its run's stop held, whose container is from before the workspace's id.
    let seeded = seeded();
    let (id, container, run) = held_stop(&seeded, "fix/legacy").await;
    let mut record = seeded.records.machine(&id).unwrap().unwrap();
    record.state = loam_os_host::records::MachineState::Broken;
    seeded.records.put_machine(&record).unwrap();
    seeded.runtime.label_owner(&container, None);
    // The destroy cannot confirm the container gone: the machine stays broken, with its
    // container's name and the hold, and says why.
    let first = call(&seeded.host, "machine-destroy", json!({ "id": id })).await;
    assert!(first.success, "{first:?}");
    assert_eq!(
        first.data.as_ref().unwrap()["destroyed"],
        false,
        "{first:?}"
    );
    assert_eq!(warnings_of(&first)[0].0, "CONTAINER_UNOWNED", "{first:?}");
    // A repeat finds it so, removes nothing, and says it changed nothing (#3675).
    let repeat = call(&seeded.host, "machine-destroy", json!({ "id": id })).await;
    assert_eq!(
        repeat.data.as_ref().unwrap()["changed"],
        false,
        "{repeat:?}"
    );
    let kept = seeded.records.machine(&id).unwrap().unwrap();
    assert_eq!(kept.state, loam_os_host::records::MachineState::Broken);
    assert_eq!(kept.container.as_deref(), Some(container.as_str()));
    assert_eq!(
        seeded.records.run(&run).unwrap().unwrap().stop_unconfirmed,
        Some(true)
    );
    // The operator removes it with the runtime; the next destroy confirms and finishes.
    seeded.runtime.forget_container(&container);
    let second = ok(&seeded.host, "machine-destroy", json!({ "id": id })).await;
    assert_eq!(second["destroyed"], true, "{second}");
    assert_eq!(state_of(&seeded, &id).await, "destroyed");
    assert_eq!(
        seeded.records.run(&run).unwrap().unwrap().stop_unconfirmed,
        None
    );
}

#[tokio::test]
async fn a_live_supervisors_stop_never_restarts_a_replacement_container() {
    // A step runs; another client removes the machine's container and makes its own, with no
    // Loam OS label, under the name; then the run is stopped.
    let seeded = seeded();
    let id = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/replaced" }),
    )
    .await;
    let run = start(&seeded, &id, HANGS).await;
    seeded.runtime.release_steps();
    assert!(seeded.runtime.wait_for_a_hang(Duration::from_secs(10)));
    let container = format!("loam-os-{id}");
    seeded.runtime.hold_unrelated_container(&container);
    let stopped = call(&seeded.host, "run-stop", json!({ "id": run })).await;
    assert!(stopped.success, "{stopped:?}");
    // The first answer says whose it is, as a retry does.
    let codes: Vec<String> = warnings_of(&stopped)
        .into_iter()
        .map(|(code, _)| code)
        .collect();
    assert_eq!(codes, ["CONTAINER_UNOWNED"], "{stopped:?}");
    // The supervisor, told of the stop, retries it while its step is pending and as it settles:
    // never by the name.
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert!(
        !seeded.runtime.stopped().contains(&container),
        "the supervisor restarted a container that is not the host's"
    );
}

#[tokio::test]
async fn a_held_destroy_whose_inspection_fails_keeps_the_hold_and_advises_no_removal() {
    let seeded = seeded();
    let (id, container, run) = held_stop(&seeded, "fix/unread").await;
    let mut record = seeded.records.machine(&id).unwrap().unwrap();
    record.state = loam_os_host::records::MachineState::Broken;
    seeded.records.put_machine(&record).unwrap();
    // Another workspace's container, whose inspection times out.
    seeded
        .runtime
        .label_owner(&container, Some("h-ffffffffffffffff"));
    seeded
        .runtime
        .fail_inspections(Some("container inspect timed out"));
    let refused = call(&seeded.host, "machine-destroy", json!({ "id": id })).await;
    let error = refused
        .error
        .as_ref()
        .unwrap_or_else(|| panic!("{refused:?}"));
    assert_eq!(error.code, "RUNTIME_UNAVAILABLE", "{refused:?}");
    assert_eq!(error.retryable, Some(true), "{refused:?}");
    assert!(
        !format!("{refused:?}").contains("rm --force"),
        "{refused:?}"
    );
    let kept = seeded.records.machine(&id).unwrap().unwrap();
    assert_eq!(kept.state, loam_os_host::records::MachineState::Broken);
    assert_eq!(kept.container.as_deref(), Some(container.as_str()));
    assert_eq!(
        seeded.records.run(&run).unwrap().unwrap().stop_unconfirmed,
        Some(true)
    );
}

#[tokio::test]
async fn a_run_stop_keeps_why_its_stop_did_not_go_ahead_on_the_run() {
    let seeded = seeded();
    let id = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/kept-stop" }),
    )
    .await;
    let run = start(&seeded, &id, HANGS).await;
    seeded.runtime.release_steps();
    assert!(seeded.runtime.wait_for_a_hang(Duration::from_secs(10)));
    seeded
        .runtime
        .label_owner(&format!("loam-os-{id}"), Some("h-ffffffffffffffff"));
    ok(&seeded.host, "run-stop", json!({ "id": run })).await;
    let got = ok(&seeded.host, "run-get", json!({ "id": run })).await;
    assert_eq!(got["run"]["state"], "cancelled", "{got}");
    assert_eq!(got["run"]["stop"]["code"], "CONTAINER_FOREIGN", "{got}");
}

#[tokio::test]
async fn a_later_settle_keeps_why_the_supervisors_stop_did_not_go_ahead() {
    // A run-stop's restart takes; the supervisor's own stop after it does not.
    // (Its step is killed by that restart, and the supervisor's watcher, told of the stop, asked
    // for one of its own meanwhile.)
    let seeded = seeded();
    let id = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/merged" }),
    )
    .await;
    let run = start(&seeded, &id, HANGS).await;
    seeded.runtime.release_steps();
    assert!(seeded.runtime.wait_for_a_hang(Duration::from_secs(10)));
    struct LetGo(Arc<crate::support::fakes::FakeRuntime>);
    impl Drop for LetGo {
        fn drop(&mut self) {
            self.0.let_the_held_stop_go();
        }
    }
    let _let_go = LetGo(Arc::clone(&seeded.runtime));
    seeded.runtime.hold_the_next_stop();
    let stopping = tokio::spawn({
        let host = Arc::clone(&seeded.host);
        let run = run.clone();
        async move { call(&host, "run-stop", json!({ "id": run })).await }
    });
    assert!(
        tokio::task::spawn_blocking({
            let runtime = Arc::clone(&seeded.runtime);
            move || runtime.wait_for_the_held_stop(Duration::from_secs(10))
        })
        .await
        .unwrap()
    );
    // The watcher looks meanwhile, sees the stop, and asks for its own, which waits for the
    // lifecycle lock the run-stop holds.
    tokio::time::sleep(Duration::from_millis(600)).await;
    // Past that restart's inspection, the runtime stops answering inspections: the supervisor's
    // own stop, which waited for the lifecycle lock the run-stop held, never takes.
    seeded
        .runtime
        .fail_inspections(Some("container inspect timed out"));
    seeded.runtime.let_the_held_stop_go();
    assert!(stopping.await.unwrap().success);
    // The supervisor settles the stopped run later, with its own stop's failure: kept on it.
    let until = Instant::now() + Duration::from_secs(15);
    loop {
        let got = ok(&seeded.host, "run-get", json!({ "id": run })).await;
        if got["run"]["stop"]["code"] == "STOP_UNCONFIRMED" {
            assert_eq!(got["run"]["state"], "cancelled", "{got}");
            break;
        }
        assert!(
            Instant::now() < until,
            "the settle's stop was not kept: {got}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    seeded.runtime.fail_inspections(None);
}

#[tokio::test]
async fn a_checkout_whose_stop_failed_hands_why_to_the_rebuild() {
    let seeded = seeded();
    let id = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/checkout-stop" }),
    )
    .await;
    // The checkout times out, and the stop of what it left does not take.
    seeded
        .runtime
        .hold_checkouts(Some(loam_os_host::runtime::StepExit {
            code: None,
            timed_out: true,
            duration: Duration::from_secs(1),
            stop_error: Some("stop timed out".to_owned()),
        }));
    let run = start(&seeded, &id, PASSES).await;
    seeded.runtime.wait_for_held_checkouts(1);
    seeded.runtime.release_checkouts();
    // Its failure is the rebuild's to settle, which keeps why the stop did not go ahead.
    let ended = wait(&seeded, &run).await;
    assert_eq!(ended["state"], "lost", "{ended}");
    assert_eq!(ended["stop"]["code"], "STOP_UNCONFIRMED", "{ended}");
    assert!(
        ended["stop"]["message"]
            .as_str()
            .unwrap()
            .contains("stop timed out"),
        "{ended}"
    );
    // With the reason goes the hold: the rebuild's own stop of the container took, and releases
    // nothing. The run and its machine stay held until an operator's destroy.
    let record = seeded.records.run(&run).unwrap().unwrap();
    assert_eq!(record.stop_unconfirmed, Some(true), "{record:?}");
    let held = seeded.records.machine(&id).unwrap().unwrap();
    assert!(held.stop_pending, "the hold was released: {held:?}");
    let got = ok(&seeded.host, "machine-get", json!({ "id": id })).await;
    assert_eq!(got["machine"]["held"], true, "{got}");
}

#[tokio::test]
async fn a_settle_never_releases_a_hold_and_an_operators_destroy_does() {
    // `run-stop` recorded its stop as unconfirmed, holding the run and its machine; the
    // supervisor's own restart then took, and its settle says so.
    let seeded = seeded();
    let id = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/confirmed" }),
    )
    .await;
    let mut cancelled = old_run("r-confirmed", MAIN);
    cancelled.machine.clone_from(&id);
    cancelled.state = loam_os_host::records::RunState::Cancelled;
    cancelled.stop_unconfirmed = Some(true);
    seeded.records.put_run(&cancelled).unwrap();
    let mut record = seeded.records.machine(&id).unwrap().unwrap();
    record.state = loam_os_host::records::MachineState::Busy;
    record.stop_pending = true;
    record.last_run = Some(cancelled.id.clone());
    seeded.records.put_machine(&record).unwrap();
    let settled = loam_os_host::call_as_service(
        &seeded.host,
        "supervisor",
        "run-settle",
        json!({ "id": cancelled.id, "state": "cancelled", "steps": [], "stopUnconfirmed": false }),
    )
    .await;
    assert!(settled.success, "{settled:?}");
    // The hold stays: no settle releases one.
    assert_eq!(
        seeded
            .records
            .run(&cancelled.id)
            .unwrap()
            .unwrap()
            .stop_unconfirmed,
        Some(true)
    );
    let held = seeded.records.machine(&id).unwrap().unwrap();
    assert!(held.stop_pending, "{held:?}");
    assert_eq!(held.state, loam_os_host::records::MachineState::Busy);
    // An operator's destroy, which removes the container, releases it, with no `force`.
    let destroyed = ok(&seeded.host, "machine-destroy", json!({ "id": id })).await;
    assert_eq!(destroyed["destroyed"], true, "{destroyed}");
    assert_eq!(
        seeded
            .records
            .run(&cancelled.id)
            .unwrap()
            .unwrap()
            .stop_unconfirmed,
        None
    );
    let gone = seeded.records.machine(&id).unwrap().unwrap();
    assert!(!gone.stop_pending, "{gone:?}");
    assert_eq!(gone.state, loam_os_host::records::MachineState::Destroyed);
}

#[tokio::test]
async fn an_operators_destroy_releases_a_held_machine_only_once_its_container_is_gone() {
    // A machine held for a stop that was not confirmed, with no run left, whose container is
    // from before the workspace's id: the destroy cannot confirm it gone.
    let seeded = seeded();
    let id = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/held-only" }),
    )
    .await;
    let mut record = seeded.records.machine(&id).unwrap().unwrap();
    record.state = loam_os_host::records::MachineState::Busy;
    record.stop_pending = true;
    seeded.records.put_machine(&record).unwrap();
    let container = record.container.clone().unwrap();
    seeded.runtime.label_owner(&container, None);
    // An operator finds it held in `machine-get` and `host-status`.
    let got = ok(&seeded.host, "machine-get", json!({ "id": id })).await;
    assert_eq!(got["machine"]["held"], true, "{got}");
    let status = ok(&seeded.host, "host-status", json!({})).await;
    assert_eq!(
        status["capacity"]["machines"]["held"],
        json!([id]),
        "{status}"
    );
    // No `force` needed for a held machine; with its container still there, it stays held,
    // broken, with its container's name.
    let first = call(&seeded.host, "machine-destroy", json!({ "id": id })).await;
    assert!(first.success, "{first:?}");
    assert_eq!(
        first.data.as_ref().unwrap()["destroyed"],
        false,
        "{first:?}"
    );
    let kept = seeded.records.machine(&id).unwrap().unwrap();
    assert_eq!(kept.state, loam_os_host::records::MachineState::Broken);
    assert!(kept.stop_pending, "{kept:?}");
    assert_eq!(kept.container.as_deref(), Some(container.as_str()));
    // Once the container is gone, the destroy confirms it and releases the hold.
    seeded.runtime.forget_container(&container);
    let second = ok(&seeded.host, "machine-destroy", json!({ "id": id })).await;
    assert_eq!(second["destroyed"], true, "{second}");
    let gone = seeded.records.machine(&id).unwrap().unwrap();
    assert_eq!(gone.state, loam_os_host::records::MachineState::Destroyed);
    assert!(!gone.stop_pending, "{gone:?}");
}

#[tokio::test]
async fn a_machine_held_only_on_its_run_is_shown_held_and_never_replaced() {
    // A record from before the machine's own flag: the hold is only on its run, which the active
    // index names; the machine is broken.
    let seeded = seeded();
    let id = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/run-held" }),
    )
    .await;
    let mut cancelled = old_run("r-run-held", MAIN);
    cancelled.machine.clone_from(&id);
    cancelled.state = loam_os_host::records::RunState::Cancelled;
    cancelled.stop_unconfirmed = Some(true);
    seeded.records.put_run(&cancelled).unwrap();
    let mut record = seeded.records.machine(&id).unwrap().unwrap();
    record.state = loam_os_host::records::MachineState::Broken;
    record.last_run = Some(cancelled.id.clone());
    seeded.records.put_machine(&record).unwrap();
    // An operator finds it held in all three.
    let got = ok(&seeded.host, "machine-get", json!({ "id": id })).await;
    assert_eq!(got["machine"]["held"], true, "{got}");
    let listed = ok(&seeded.host, "machine-list", json!({})).await;
    let shown = listed["machines"]
        .as_array()
        .unwrap()
        .iter()
        .find(|machine| machine["id"] == id.as_str())
        .unwrap();
    assert_eq!(shown["held"], true, "{listed}");
    let status = ok(&seeded.host, "host-status", json!({})).await;
    assert_eq!(
        status["capacity"]["machines"]["held"],
        json!([id]),
        "{status}"
    );
    // With the runtime away, the hold is still what the caller hears first: it is refused before
    // the seat, runtime and disk checks, so the caller learns to destroy it.
    seeded.runtime.set_version(None);
    let offline = call(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/run-held" }),
    )
    .await;
    assert_eq!(offline.error.unwrap().code, "MACHINE_HELD");
    seeded.runtime.set_version(Some("29.0.0"));
    // A create for its branch would replace it, a release by another way: refused, with nothing
    // of it touched.
    let refused = call(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/run-held" }),
    )
    .await;
    let error = refused.error.unwrap();
    assert_eq!(error.code, "MACHINE_HELD", "{error:?}");
    assert!(
        error
            .suggestion
            .as_deref()
            .unwrap_or("")
            .contains("machine-destroy"),
        "{error:?}"
    );
    let kept = seeded.records.machine(&id).unwrap().unwrap();
    assert_eq!(kept.state, loam_os_host::records::MachineState::Broken);
    assert!(
        seeded
            .runtime
            .listed()
            .containers
            .contains(kept.container.as_ref().unwrap())
    );
    assert_eq!(
        seeded
            .records
            .run(&cancelled.id)
            .unwrap()
            .unwrap()
            .stop_unconfirmed,
        Some(true)
    );
}

#[tokio::test]
async fn a_run_stop_keeps_the_reason_a_checkout_handed_to_the_rebuild() {
    let seeded = seeded();
    let id = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/deferred" }),
    )
    .await;
    // The checkout times out and its stop fails; the runtime then goes away, so the rebuild the
    // run is handed to cannot settle it yet.
    seeded
        .runtime
        .hold_checkouts(Some(loam_os_host::runtime::StepExit {
            code: None,
            timed_out: true,
            duration: Duration::from_secs(1),
            stop_error: Some("stop timed out".to_owned()),
        }));
    let run = start(&seeded, &id, PASSES).await;
    seeded.runtime.wait_for_held_checkouts(1);
    seeded.runtime.set_version(None);
    seeded.runtime.release_checkouts();
    let until = Instant::now() + Duration::from_secs(10);
    while !seeded.supervision.rebuild_due() {
        assert!(Instant::now() < until, "the run was never handed over");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    // A caller stops it first: the reason the checkout handed over is kept on the run.
    let stopped = call(&seeded.host, "run-stop", json!({ "id": run })).await;
    assert!(stopped.success, "{stopped:?}");
    let got = ok(&seeded.host, "run-get", json!({ "id": run })).await;
    seeded
        .runtime
        .set_version(Some(crate::support::fixture::RUNTIME_VERSION));
    assert_eq!(got["run"]["state"], "cancelled", "{got}");
    assert!(
        got["run"]["stop"]["message"]
            .as_str()
            .is_some_and(|message| message.contains("stop timed out")),
        "{got}"
    );
}

#[tokio::test]
async fn a_run_stop_that_takes_before_the_rebuild_leaves_a_checkouts_failed_stop_held() {
    let seeded = seeded();
    let id = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/deferred-held" }),
    )
    .await;
    // The checkout times out and its stop fails; the runtime still answers and stops
    // containers, but its listing fails, so the rebuild the run is handed to cannot run yet.
    seeded
        .runtime
        .hold_checkouts(Some(loam_os_host::runtime::StepExit {
            code: None,
            timed_out: true,
            duration: Duration::from_secs(1),
            stop_error: Some("stop timed out".to_owned()),
        }));
    let run = start(&seeded, &id, PASSES).await;
    seeded.runtime.wait_for_held_checkouts(1);
    seeded
        .runtime
        .set_labelled_error(Some("the listing timed out"));
    seeded.runtime.release_checkouts();
    let until = Instant::now() + Duration::from_secs(10);
    while !seeded.supervision.rebuild_due() {
        assert!(Instant::now() < until, "the run was never handed over");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    // A caller stops it first, and that stop takes.
    let stopped = call(&seeded.host, "run-stop", json!({ "id": run })).await;
    assert!(stopped.success, "{stopped:?}");
    assert_eq!(
        stopped.data.as_ref().unwrap()["run"]["state"],
        "cancelled",
        "{stopped:?}"
    );
    // The checkout's stop was not confirmed, so the run and its machine stay held, and the
    // machine is not ready (#3675).
    let ended = seeded.records.run(&run).unwrap().unwrap();
    assert_eq!(ended.stop_unconfirmed, Some(true), "{ended:?}");
    assert_eq!(
        ended.stop.as_ref().map(|stop| stop.code.as_str()),
        Some("STOP_UNCONFIRMED"),
        "{ended:?}"
    );
    let machine = seeded.records.machine(&id).unwrap().unwrap();
    assert!(machine.stop_pending, "the machine is not held: {machine:?}");
    assert_ne!(
        machine.state,
        loam_os_host::records::MachineState::Ready,
        "{machine:?}"
    );
    seeded.runtime.set_labelled_error(None);
}

#[tokio::test]
async fn the_reaper_prunes_on_its_own_schedule() {
    let seeded = leftovers();
    let status = ok(&seeded.host, "host-status", json!({})).await;
    assert_eq!(status["unlisted"]["volumes"], 2, "{status}");
    let beside = run_beside(
        &seeded,
        reaper(&seeded).with_schedule(Duration::from_secs(3600), Duration::from_millis(100)),
    );
    // Generous under a loaded machine: it ends as soon as the prune is seen.
    let until = Instant::now() + Duration::from_secs(20);
    let mut cleared = false;
    while Instant::now() < until && !cleared {
        tokio::time::sleep(Duration::from_millis(50)).await;
        let status = ok(&seeded.host, "host-status", json!({})).await;
        // Both: a status read takes no lock, so it can fall between a prune's two parts.
        cleared = status["unlisted"] == json!({ "containers": 0, "volumes": 0, "error": null })
            && seeded.records.runs().unwrap().is_empty();
    }
    assert!(
        cleared,
        "the reaper's prune cleared the leftovers and the expired runs"
    );
    // The prune's event is recorded once its call has finished: wait for it before the reaper
    // is stopped, which would cut a call still finishing short.
    let mut prunes: Vec<Value> = Vec::new();
    while Instant::now() < until && prunes.is_empty() {
        prunes = events(&seeded)
            .await
            .into_iter()
            .filter(|(command, _)| command == "host-prune")
            .map(|(_, actor)| actor)
            .collect();
        if prunes.is_empty() {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
    beside.abort();
    assert!(!prunes.is_empty());
    assert!(
        prunes
            .iter()
            .all(|actor| *actor == json!({ "kind": "service", "id": REAPER })),
        "{prunes:?}"
    );
}

#[tokio::test]
async fn nothing_of_an_active_machine_goes_and_a_destroyed_ones_runs_go_after_their_time() {
    let seeded = seeded();
    let clock = seeded.clock.clone().unwrap();
    let id = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/keep" }),
    )
    .await;
    let first = start(&seeded, &id, PASSES).await;
    assert_eq!(wait(&seeded, &first).await["state"], "passed");
    let log = seeded
        .root
        .join("state")
        .join("loamos")
        .join("logs")
        .join(format!("{first}.log"));
    assert!(log.is_file());
    assert_eq!(
        seeded.source.mirror_commits("example-repo"),
        BTreeSet::from([PASSES.to_owned(), MAIN.to_owned()])
    );

    // Long past every keeping time, with the machine still active (no reaper runs here).
    clock.advance(200 * DAY);
    let pruned = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(pruned["changed"], false, "{pruned}");
    assert_eq!(
        pruned["removed"],
        json!({ "orphans": 0, "runs": 0, "logs": 0, "outputs": 0, "machines": 0, "checkpoints": 0, "commits": 0 })
    );
    assert!(log.is_file(), "an active machine's run keeps its log");
    assert!(seeded.records.run(&first).unwrap().is_some());
    // So the machine still reads as used, and its next run starts from a replaced `work` (#3167).
    // A run starts only in a machine within its time (#4321): this one's is moved past the clock,
    // as a machine made with a longer life would have it.
    let mut record = seeded.records.machine(&id).unwrap().unwrap();
    record.expires_at = Some("2031-01-01T00:00:00Z".to_owned());
    seeded.records.put_machine(&record).unwrap();
    let work = format!("loam-os-{id}-work");
    let second = start(&seeded, &id, PASSES).await;
    assert_eq!(wait(&seeded, &second).await["state"], "passed");
    assert_eq!(
        seeded.runtime.made(&work),
        2,
        "the second run replaced work"
    );

    // Destroyed now. Its first run ended 200 days ago and its second just now, so a prune now
    // takes neither: the second still names the machine and both commits.
    ok(&seeded.host, "machine-destroy", json!({ "id": id })).await;
    let pruned = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(pruned["removed"]["runs"], 1, "{pruned}");
    assert_eq!(pruned["removed"]["commits"], 0, "{pruned}");
    assert!(!log.exists());
    let gone = call(&seeded.host, "run-get", json!({ "id": first }))
        .await
        .error
        .unwrap();
    assert_eq!(gone.code, "NOT_FOUND");
    assert!(
        gone.suggestion.unwrap().contains("keeping time"),
        "a run that has gone says why"
    );
    assert_eq!(state_of(&seeded, &id).await, "destroyed");

    // Past the keeping time of the second run and of the machine, destroyed at its end: a dry run
    // lists them and removes nothing, then the prune takes them, and the commits no record names
    // leave the mirror.
    clock.advance(91 * DAY);
    let listed = ok(&seeded.host, "host-prune", json!({ "dryRun": true })).await;
    assert_eq!(
        listed["expired"],
        json!({ "runs": 1, "logs": 1, "outputs": 0, "machines": 1, "checkpoints": 0, "commits": 2 }),
        "{listed}"
    );
    assert_eq!(listed["changed"], false);
    assert!(
        seeded.records.machine(&id).unwrap().is_some(),
        "a dry run removes nothing"
    );
    assert_eq!(seeded.source.mirror_commits("example-repo").len(), 2);
    // The run goes, and with time left, in the same call, what only it named: the machine's
    // record and the commits.
    let pruned = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(
        pruned["expired"]["machines"], 1,
        "what it removed is listed as expired: {pruned}"
    );
    assert_eq!(
        pruned["removed"],
        json!({ "orphans": 0, "runs": 1, "logs": 1, "outputs": 0, "machines": 1, "checkpoints": 0, "commits": 2 }),
        "{pruned}"
    );
    assert_eq!(pruned["more"], false, "{pruned}");
    assert!(seeded.records.machine(&id).unwrap().is_none());
    assert!(seeded.records.runs().unwrap().is_empty());
    assert!(seeded.source.mirror_commits("example-repo").is_empty());
    let gone = call(&seeded.host, "machine-get", json!({ "id": id })).await;
    assert_eq!(gone.error.unwrap().code, "NOT_FOUND");
}

#[tokio::test]
async fn a_log_goes_before_its_record_and_a_stray_file_goes_too() {
    let seeded = seeded();
    let clock = seeded.clock.clone().unwrap();
    let id = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/log" }),
    )
    .await;
    let run = start(&seeded, &id, PASSES).await;
    wait(&seeded, &run).await;
    ok(&seeded.host, "machine-destroy", json!({ "id": id })).await;
    // What a crash left: a log and an output folder no record names.
    let loamos = seeded.root.join("state").join("loamos");
    let stray_log = loamos.join("logs").join("r-stray00001.log");
    std::fs::write(&stray_log, "a log no record names\n").unwrap();
    let stray_outputs = loamos.join("outputs").join("r-stray00001");
    std::fs::create_dir_all(&stray_outputs).unwrap();
    std::fs::write(stray_outputs.join("report.json"), "{}").unwrap();

    // Past the logs' 30 days and inside the records' 90. A dry run counts both strays.
    clock.advance(31 * DAY);
    let listed = ok(&seeded.host, "host-prune", json!({ "dryRun": true })).await;
    assert_eq!(listed["expired"]["logs"], 2, "{listed}");
    assert_eq!(listed["expired"]["outputs"], 1, "{listed}");
    assert_eq!(listed["expired"]["runs"], 0, "{listed}");
    // The run's record cannot be written as its log goes: the log goes, the record keeps no mark,
    // and the next prune marks it.
    seeded.records.set_runs_unwritable(Some("the disk is full"));
    let first = call(&seeded.host, "host-prune", json!({})).await;
    assert!(
        format!("{first:?}").contains("RECORDS_UNWRITABLE"),
        "{first:?}"
    );
    let first = first.data.unwrap();
    assert_eq!(
        first["removed"]["logs"], 2,
        "its own and the stray: {first}"
    );
    assert_eq!(first["removed"]["outputs"], 1, "{first}");
    assert!(!stray_log.exists() && !stray_outputs.exists());
    assert_ne!(
        seeded.records.run(&run).unwrap().unwrap().log_expired,
        Some(true)
    );
    let unmarked = call(&seeded.host, "run-log", json!({ "id": run })).await;
    assert!(unmarked.warnings.is_none(), "{unmarked:?}");
    seeded.records.set_runs_unwritable(None);
    let pruned = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(pruned["changed"], true, "the mark was written: {pruned}");
    assert_eq!(pruned["removed"]["logs"], 0, "{pruned}");
    assert_eq!(
        seeded.records.run(&run).unwrap().unwrap().log_expired,
        Some(true)
    );
    let kept = ok(&seeded.host, "run-get", json!({ "id": run })).await;
    assert_eq!(kept["run"]["state"], "passed", "the record stays");
    assert_eq!(kept["run"]["log"]["expired"], true, "{kept}");
    let log = call(&seeded.host, "run-log", json!({ "id": run })).await;
    assert!(log.success, "{log:?}");
    assert_eq!(log.data.as_ref().unwrap()["lines"], json!([]));
    let warnings: Vec<&str> = log
        .warnings
        .as_ref()
        .into_iter()
        .flatten()
        .map(|warning| warning.code.as_str())
        .collect();
    assert_eq!(warnings, ["LOG_EXPIRED"], "{log:?}");
    let again = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(again["changed"], false, "{again}");
}

#[tokio::test]
async fn a_leftover_the_runtime_keeps_is_named_and_the_records_still_go() {
    let seeded = leftovers();
    seeded.runtime.fail_removals(Some("the volume is in use"));
    let result = call(&seeded.host, "host-prune", json!({})).await;
    assert!(result.success, "{result:?}");
    let data = result.data.as_ref().unwrap();
    assert_eq!(data["removed"]["orphans"], 0, "{data}");
    assert_eq!(data["removed"]["runs"], 40, "{data}");
    let warning = result
        .warnings
        .as_ref()
        .and_then(|warnings| warnings.iter().find(|w| w.code == "ORPHANS_LEFT"))
        .unwrap_or_else(|| panic!("{result:?}"));
    for name in [
        "example-leftover-1",
        "example-leftover-build",
        "example-leftover-work",
    ] {
        assert!(warning.message.contains(name), "{}", warning.message);
    }
    // Once the runtime removes them, the next prune takes them.
    seeded.runtime.fail_removals(None);
    let data = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(data["removed"]["orphans"], 3, "{data}");
    // The trim runs on a thread of its own.
    let until = Instant::now() + Duration::from_secs(5);
    while seeded.runtime.trims() == 0 && Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(seeded.runtime.trims() >= 1, "a removal is trimmed after");
}

#[tokio::test]
async fn a_prune_is_carried_out_with_the_journal_down_and_refused_with_the_runtime_down() {
    let seeded = leftovers();
    seeded.storage.set_down(Some("disk full"));
    let data = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(data["removed"]["orphans"], 3, "{data}");
    let status = ok(&seeded.host, "host-status", json!({})).await;
    assert_eq!(status["journal"]["pending"], 1, "{}", status["journal"]);

    let down = fixture::seed(&fixture::load(
        "fixtures/runtime-down.json",
        Some("host.json"),
    ));
    let error = call(&down.host, "host-prune", json!({}))
        .await
        .error
        .unwrap();
    assert_eq!(error.code, "RUNTIME_UNAVAILABLE");
    assert_eq!(error.retryable, Some(true));
    assert!(error.suggestion.unwrap().contains("host-status"));
    // A mirror that cannot be pruned is a warning, not a refusal.
    let plain = fixture::seed(&fixture::load("fixtures/host.json", None));
    plain.source.fail_prunes(Some("the mirror is locked"));
    let result = call(&plain.host, "host-prune", json!({})).await;
    assert!(result.success, "{result:?}");
    assert!(
        format!("{result:?}").contains("MIRROR_UNPRUNED"),
        "{result:?}"
    );
}

fn git(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .env("GIT_AUTHOR_NAME", "t")
        .env("GIT_AUTHOR_EMAIL", "t@example.invalid")
        .env("GIT_COMMITTER_NAME", "t")
        .env("GIT_COMMITTER_EMAIL", "t@example.invalid")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

fn commit(dir: &Path, file: &str) -> String {
    std::fs::write(dir.join(file), file).unwrap();
    git(dir, &["add", file]);
    git(dir, &["commit", "--quiet", "-m", file]);
    git(dir, &["rev-parse", "HEAD"])
}

#[test]
fn the_mirror_drops_only_the_commits_no_record_names() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("lane");
    std::fs::create_dir_all(&source).unwrap();
    git(&source, &["init", "--quiet", "--initial-branch=main"]);
    let base = commit(&source, "a.txt");
    let kept = commit(&source, "b.txt");
    let dropped = commit(&source, "c.txt");
    let lock = Arc::new(Mutex::new(()));
    let mirror = GitMirror::new(
        dir.path().join("mirrors"),
        BTreeMap::from([("lane".to_owned(), source.to_string_lossy().into_owned())]),
        Arc::clone(&lock),
    );
    // No mirror yet: nothing to drop.
    assert_eq!(
        mirror
            .prune_commits("lane", &|| Ok(BTreeSet::new()), false)
            .unwrap(),
        0
    );
    for head in [&kept, &dropped] {
        mirror
            .prepare("lane", head, &base, "main", &dir.path().join("run.bundle"))
            .unwrap();
    }
    let mirror_dir = mirror.mirror("lane");
    let refs = || {
        git(
            &mirror_dir,
            &["for-each-ref", "--format=%(refname)", "refs/loam/"],
        )
    };
    let named = BTreeSet::from([kept.clone(), base.clone()]);
    let keep = || Ok(named.clone());
    assert_eq!(mirror.prune_commits("lane", &keep, true).unwrap(), 1);
    assert_eq!(refs().lines().count(), 3, "a dry run drops nothing");
    // Busy with a fetch: left for the next prune, not waited for.
    {
        let _fetching = lock.lock().unwrap();
        let error = mirror.prune_commits("lane", &keep, false).unwrap_err();
        assert!(error.message.contains("next prune"), "{error}");
    }
    assert_eq!(mirror.prune_commits("lane", &keep, false).unwrap(), 1);
    let left: BTreeSet<String> = refs().lines().map(str::to_owned).collect();
    assert_eq!(left, BTreeSet::from([commit_ref(&kept), commit_ref(&base)]));
    // The base branch the mirror fetched is not one of the host's commits, and stays.
    assert_eq!(git(&mirror_dir, &["rev-parse", "refs/heads/main"]), dropped);
    assert_eq!(mirror.prune_commits("lane", &keep, false).unwrap(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_machine_being_made_is_not_a_leftover() {
    let seeded = seeded();
    // A make held between its volumes and its container: they carry the label and no record
    // names them yet.
    seeded.runtime.hold_creates();
    let host = Arc::clone(&seeded.host);
    let making = tokio::spawn(async move {
        call_as(
            &host,
            "clearing",
            "machine-create",
            json!({ "repository": "example-repo", "for": "fix/making" }),
        )
        .await
    });
    assert!(
        seeded
            .runtime
            .wait_for_a_held_create(Duration::from_secs(10))
    );
    let status = ok(&seeded.host, "host-status", json!({})).await;
    assert_eq!(status["unlisted"]["volumes"], 3, "unrecorded yet: {status}");
    // The prune waits for the lock the make holds, then finds nothing unlisted.
    let host = Arc::clone(&seeded.host);
    let pruning =
        tokio::spawn(async move { call_as(&host, "clearing", "host-prune", json!({})).await });
    tokio::time::sleep(Duration::from_millis(300)).await;
    // Released before the check, so a failing check leaves no make held.
    let waited = !pruning.is_finished();
    seeded.runtime.release_creates();
    assert!(waited, "the prune waits for the make");
    let made = making.await.unwrap();
    assert!(made.success, "{made:?}");
    let pruned = pruning.await.unwrap();
    assert!(pruned.success, "{pruned:?}");
    assert_eq!(pruned.data.unwrap()["removed"]["orphans"], 0);
    let id = made.data.unwrap()["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(state_of(&seeded, &id).await, "ready");
    let status = ok(&seeded.host, "host-status", json!({})).await;
    assert_eq!(status["unlisted"]["volumes"], 0, "{status}");
}

#[tokio::test]
async fn a_run_whose_record_could_not_go_keeps_its_machine_and_commits() {
    let seeded = seeded();
    let clock = seeded.clock.clone().unwrap();
    let id = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/stays" }),
    )
    .await;
    let run = start(&seeded, &id, PASSES).await;
    wait(&seeded, &run).await;
    ok(&seeded.host, "machine-destroy", json!({ "id": id })).await;
    clock.advance(91 * DAY);
    seeded.records.set_runs_unwritable(Some("the disk is full"));
    let result = call(&seeded.host, "host-prune", json!({})).await;
    assert!(result.success, "{result:?}");
    let data = result.data.as_ref().unwrap();
    assert_eq!(data["removed"]["runs"], 0, "{data}");
    assert_eq!(
        data["removed"]["machines"], 0,
        "the run still names it: {data}"
    );
    assert_eq!(
        data["removed"]["commits"], 0,
        "the run still names them: {data}"
    );
    assert!(seeded.records.run(&run).unwrap().is_some());
    assert!(seeded.records.machine(&id).unwrap().is_some());
    assert_eq!(seeded.source.mirror_commits("example-repo").len(), 2);
    // Once the record can go, it goes, and with time left what only it named goes in the same
    // call.
    seeded.records.set_runs_unwritable(None);
    let data = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(data["removed"]["runs"], 1, "{data}");
    assert_eq!(data["removed"]["machines"], 1, "{data}");
    assert_eq!(data["removed"]["commits"], 2, "{data}");
}

#[tokio::test]
async fn a_record_with_an_id_no_record_can_have_makes_no_path() {
    let seeded = seeded();
    let clock = seeded.clock.clone().unwrap();
    // What only a damaged store could hold: an empty id would make the outputs folder itself.
    let outputs = seeded.root.join("state").join("loamos").join("outputs");
    std::fs::create_dir_all(outputs.join("r-keepme0001")).unwrap();
    let mut bad = loam_os_host::records::RunRecord {
        v: loam_os_host::records::RECORD_VERSION,
        id: String::new(),
        machine: "m-expired".to_owned(),
        head: PASSES.to_owned(),
        base: None,
        tree: None,
        state: loam_os_host::records::RunState::Passed,
        fault: None,
        failed: None,
        limit: None,
        usage: None,
        reason: None,
        recovered: None,
        steps: Vec::new(),
        branch: None,
        size: None,
        image: None,
        outputs: Vec::new(),
        log: None,
        started_at: Some(loam_os_host::records::instant_text(0)),
        ended_at: Some(loam_os_host::records::instant_text(0)),
        dispatch_id: None,
        log_expired: None,
        stop_unconfirmed: None,
        stop: None,
        base_branch_head: None,
        from: None,
    };
    seeded.records.put_run(&bad).unwrap();
    bad.id = "r-keepme0001".to_owned();
    seeded.records.put_run(&bad).unwrap();
    clock.advance(DAY);
    let result = call(&seeded.host, "host-prune", json!({})).await;
    assert!(result.success, "{result:?}");
    assert!(
        format!("{result:?}").contains("RECORDS_INVALID"),
        "{result:?}"
    );
    assert_eq!(result.data.unwrap()["removed"]["runs"], 1);
    assert!(outputs.is_dir(), "the outputs folder stays");
    assert!(
        !outputs.join("r-keepme0001").exists(),
        "the valid one's outputs went"
    );
    assert!(
        seeded.records.run("").unwrap().is_some(),
        "and the invalid one stays"
    );
}

#[tokio::test]
async fn a_mirror_of_a_repository_no_longer_configured_is_pruned_too() {
    let seeded = seeded();
    seeded.source.mirror("retired-repo", PASSES);
    let listed = ok(&seeded.host, "host-prune", json!({ "dryRun": true })).await;
    assert_eq!(listed["expired"]["commits"], 1, "{listed}");
    let pruned = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(pruned["removed"]["commits"], 1, "{pruned}");
    assert!(seeded.source.mirror_commits("retired-repo").is_empty());
}

/// A host on its own records and workspace, its machines on `runtime`, labelled with `host`.
fn sharing(runtime: &Arc<crate::support::fakes::FakeRuntime>, host: &'static str) -> Seeded {
    let runtime = Arc::clone(runtime);
    fixture::seed_with(&fixture::load("fixtures/host.json", None), move |plugin| {
        plugin.with_runtime(runtime).with_host_id(host)
    })
}

/// A run's record that ended long ago on the fixture's destroyed machine, `m-expired`.
fn old_run(id: &str, head: &str) -> loam_os_host::records::RunRecord {
    loam_os_host::records::RunRecord {
        v: loam_os_host::records::RECORD_VERSION,
        id: id.to_owned(),
        machine: "m-expired".to_owned(),
        head: head.to_owned(),
        base: None,
        tree: None,
        state: loam_os_host::records::RunState::Passed,
        fault: None,
        failed: None,
        limit: None,
        usage: None,
        reason: None,
        recovered: None,
        steps: Vec::new(),
        branch: None,
        size: None,
        image: None,
        outputs: Vec::new(),
        log: None,
        started_at: Some(loam_os_host::records::instant_text(0)),
        ended_at: Some(loam_os_host::records::instant_text(0)),
        dispatch_id: None,
        log_expired: None,
        stop_unconfirmed: None,
        stop: None,
        base_branch_head: None,
        from: None,
    }
}

#[tokio::test]
async fn a_workspace_prunes_and_destroys_only_what_carries_its_own_id() {
    // Two workspaces, each with its own records, on one runtime.
    let ours = seeded();
    let theirs = sharing(&ours.runtime, "h-0000000000000002");
    let id = machine(
        &theirs,
        json!({ "repository": "example-repo", "for": "fix/theirs" }),
    )
    .await;
    // And what a host from before the workspace's id left: the host's label alone.
    ours.runtime.hold_owned(
        "loam-os-m-legacy",
        "loam-os-m-legacy-work",
        "",
        1_000_000_000,
    );
    let status = ok(&ours.host, "host-status", json!({})).await;
    assert_eq!(
        status["unlisted"]["containers"], 0,
        "another workspace's are not ours to list: {status}"
    );
    let pruned = ok(&ours.host, "host-prune", json!({})).await;
    assert_eq!(pruned["removed"]["orphans"], 0, "{pruned}");
    let unowned: Vec<&str> = pruned["unowned"]
        .as_array()
        .unwrap()
        .iter()
        .map(|object| object["name"].as_str().unwrap())
        .collect();
    for name in [
        format!("loam-os-{id}"),
        format!("loam-os-{id}-work"),
        "loam-os-m-legacy".to_owned(),
        "loam-os-m-legacy-work".to_owned(),
    ] {
        assert!(unowned.contains(&name.as_str()), "{name}: {pruned}");
    }
    // Their machine is untouched, and theirs to destroy.
    assert_eq!(state_of(&theirs, &id).await, "ready");
    let listed = ours.runtime.listed();
    assert!(listed.containers.contains(&format!("loam-os-{id}")));
    ok(&theirs.host, "machine-destroy", json!({ "id": id })).await;
    let listed = ours.runtime.listed();
    assert!(!listed.containers.contains(&format!("loam-os-{id}")));
    // The legacy objects stay for an operator: no workspace's command removes them.
    assert!(listed.containers.contains(&"loam-os-m-legacy".to_owned()));
    let again = ok(&theirs.host, "host-prune", json!({})).await;
    assert_eq!(again["removed"]["orphans"], 0, "{again}");
    assert!(
        ours.runtime
            .listed()
            .volumes
            .contains(&"loam-os-m-legacy-work".to_owned())
    );
}

#[tokio::test]
async fn a_run_admitted_after_the_prune_began_keeps_its_commits() {
    let seeded = seeded();
    // A commit no record names, and one a run admitted mid-prune will name.
    const NEW: &str = "1234567890abcdef1234567890abcdef12345678";
    const OLD: &str = "abcdefabcdefabcdefabcdefabcdefabcdefabcd";
    seeded.source.mirror("example-repo", OLD);
    let records = Arc::clone(&seeded.records);
    let source = Arc::clone(&seeded.source);
    // Between the prune's snapshot of the records and its mirror cleanup: a run is recorded and
    // its fetch puts its commit in the mirror.
    seeded.source.before_next_prune(move || {
        let mut run = old_run("r-admitted01", NEW);
        run.machine = "m-live".to_owned();
        run.state = loam_os_host::records::RunState::Running;
        run.ended_at = None;
        records.put_run(&run).unwrap();
        source.mirror("example-repo", NEW);
    });
    let pruned = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(
        pruned["removed"]["commits"], 1,
        "only the unnamed one: {pruned}"
    );
    assert_eq!(
        seeded.source.mirror_commits("example-repo"),
        BTreeSet::from([NEW.to_owned()])
    );
}

#[tokio::test]
async fn a_folder_where_a_log_belongs_is_refused_not_removed() {
    let seeded = seeded();
    let clock = seeded.clock.clone().unwrap();
    let logs = seeded.root.join("state").join("loamos").join("logs");
    // An expired run whose log's place holds a folder, and a folder named like a stray log.
    let folder = logs.join("r-oldlog0001.log");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("keep.txt"), "not a log").unwrap();
    let stray = logs.join("r-stray00002.log");
    std::fs::create_dir_all(&stray).unwrap();
    std::fs::write(stray.join("keep.txt"), "not a log").unwrap();
    seeded
        .records
        .put_run(&old_run("r-oldlog0001", PASSES))
        .unwrap();
    clock.advance(DAY);
    let result = call(&seeded.host, "host-prune", json!({})).await;
    assert!(result.success, "{result:?}");
    assert!(format!("{result:?}").contains("FILES_LEFT"), "{result:?}");
    assert_eq!(result.data.unwrap()["removed"]["runs"], 0);
    assert!(
        folder.join("keep.txt").is_file(),
        "the folder and what it holds stay"
    );
    assert!(stray.join("keep.txt").is_file());
    assert!(
        seeded.records.run("r-oldlog0001").unwrap().is_some(),
        "and the record"
    );
}

#[tokio::test]
async fn an_empty_output_folder_removed_is_a_change() {
    let seeded = seeded();
    let clock = seeded.clock.clone().unwrap();
    // An expired run with no log and an empty output folder, whose record cannot be removed.
    let outputs = seeded
        .root
        .join("state")
        .join("loamos")
        .join("outputs")
        .join("r-empty00001");
    std::fs::create_dir_all(&outputs).unwrap();
    seeded
        .records
        .put_run(&old_run("r-empty00001", PASSES))
        .unwrap();
    clock.advance(DAY);
    seeded.records.set_runs_unwritable(Some("the disk is full"));
    let pruned = call(&seeded.host, "host-prune", json!({})).await;
    assert!(pruned.success, "{pruned:?}");
    assert!(!outputs.exists());
    let data = pruned.data.as_ref().unwrap();
    assert_eq!(data["removed"]["runs"], 0, "{data}");
    assert_eq!(data["changed"], true, "the folder went: {data}");
    let events: Vec<String> = events(&seeded)
        .await
        .into_iter()
        .map(|(command, _)| command)
        .collect();
    assert!(events.contains(&"host-prune".to_owned()), "{events:?}");
}

#[tokio::test]
async fn a_later_prune_gets_past_what_keeps_failing_at_the_front() {
    let seeded = fixture::seed_with(
        &fixture::load("fixtures/leftovers.json", Some("host.json")),
        |plugin| plugin.with_prune_budget(Duration::from_millis(300)),
    );
    // The first leftover, a container, is slow to refuse its removal: it uses the whole budget.
    seeded
        .runtime
        .fail_removal_of("example-leftover-1", Duration::from_millis(400));
    let first = call(&seeded.host, "host-prune", json!({})).await;
    let data = first.data.as_ref().unwrap();
    assert_eq!(data["removed"]["orphans"], 0, "{data}");
    assert_eq!(data["more"], true, "{data}");
    // The next call tries the rest first, so it gets past it.
    let second = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(second["removed"]["orphans"], 2, "both volumes: {second}");
    let listed = seeded.runtime.listed();
    assert!(
        listed
            .volumes
            .iter()
            .all(|name| !name.starts_with("example-leftover"))
    );
    assert!(listed.containers.contains(&"example-leftover-1".to_owned()));
}

/// Make `link` a link to the folder `target`: a junction on Windows, which needs no privilege,
/// a symbolic link elsewhere.
fn link_folder(target: &Path, link: &Path) {
    #[cfg(windows)]
    {
        let status = Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .unwrap();
        assert!(status.status.success(), "{status:?}");
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
}

#[test]
fn a_mirror_that_is_a_link_is_left_alone() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("lane");
    std::fs::create_dir_all(&source).unwrap();
    git(&source, &["init", "--quiet", "--initial-branch=main"]);
    let commit_id = commit(&source, "a.txt");
    // Another bare repository outside the host's mirrors, holding a ref of the host's shape.
    let elsewhere = dir.path().join("elsewhere.git");
    git(dir.path(), &["init", "--quiet", "--bare", "elsewhere.git"]);
    git(
        &elsewhere,
        &[
            "fetch",
            "--quiet",
            &source.to_string_lossy(),
            &format!("+{commit_id}:{}", commit_ref(&commit_id)),
        ],
    );
    let mirrors = dir.path().join("mirrors");
    let mirror = GitMirror::new(
        &mirrors,
        BTreeMap::from([("lane".to_owned(), source.to_string_lossy().into_owned())]),
        Arc::new(Mutex::new(())),
    );
    mirror
        .prepare(
            "lane",
            &commit_id,
            &commit_id,
            "main",
            &dir.path().join("run.bundle"),
        )
        .unwrap();
    link_folder(&elsewhere, &mirrors.join("evil.git"));
    assert!(mirror.mirrored().unwrap().contains(&"evil".to_owned()));
    let error = mirror
        .prune_commits("evil", &|| Ok(BTreeSet::new()), false)
        .unwrap_err();
    assert!(error.message.contains("link"), "{error}");
    // What it points at keeps its ref, and the host's own mirror is pruned as before.
    git(
        &elsewhere,
        &["rev-parse", "--verify", &commit_ref(&commit_id)],
    );
    assert_eq!(
        mirror
            .prune_commits("lane", &|| Ok(BTreeSet::new()), false)
            .unwrap(),
        1
    );
}

#[cfg(windows)]
#[tokio::test]
async fn a_log_the_host_cannot_remove_keeps_its_record_until_it_can() {
    let seeded = seeded();
    let clock = seeded.clock.clone().unwrap();
    let log = seeded
        .root
        .join("state")
        .join("loamos")
        .join("logs")
        .join("r-readonly01.log");
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    std::fs::write(&log, "an old log\n").unwrap();
    // Held open with no sharing, as a reader that keeps it: Windows refuses its removal. (A
    // read-only file does not stop it: Rust's `remove_file` removes one there.)
    let held = {
        use std::os::windows::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&log)
            .unwrap()
    };
    seeded
        .records
        .put_run(&old_run("r-readonly01", PASSES))
        .unwrap();
    clock.advance(DAY);
    let result = call(&seeded.host, "host-prune", json!({})).await;
    assert!(format!("{result:?}").contains("FILES_LEFT"), "{result:?}");
    assert!(log.is_file());
    assert!(seeded.records.run("r-readonly01").unwrap().is_some());
    drop(held);
    let again = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(again["removed"]["runs"], 1, "{again}");
    assert!(!log.exists());
}

#[tokio::test]
async fn failures_that_take_the_budget_cannot_starve_the_rest_or_each_other() {
    let seeded = fixture::seed_with(
        &fixture::load("fixtures/leftovers.json", Some("host.json")),
        |plugin| plugin.with_prune_budget(Duration::from_millis(1000)),
    );
    // Two leftovers each slow to refuse their removal, past the whole budget; behind them a
    // healthy volume and forty expired runs.
    for name in ["example-leftover-1", "example-leftover-build"] {
        seeded
            .runtime
            .fail_removal_of(name, Duration::from_millis(1200));
    }
    const A: &str = "example-leftover-1";
    const B: &str = "example-leftover-build";
    let mut runs_removed = 0;
    let mut turns = Vec::new();
    for _ in 0..4 {
        let data = call(&seeded.host, "host-prune", json!({}))
            .await
            .data
            .unwrap();
        runs_removed += data["removed"]["runs"].as_u64().unwrap();
        turns.push((
            seeded.runtime.removal_attempts(A),
            seeded.runtime.removal_attempts(B),
        ));
    }
    // Call 1 tries A, which takes the budget. Call 2 tries B, untried until then, first. Call 3
    // does everything else, then gives A, the longest waiting, another turn, which sends it to
    // the back. Call 4 gives B its turn.
    assert_eq!(turns, [(1, 0), (1, 1), (2, 1), (2, 2)], "{turns:?}");
    // Everything not tried before went first, of every kind: the healthy leftover and every
    // expired run are gone while the two failures take turns at the back.
    assert!(
        !seeded
            .runtime
            .listed()
            .volumes
            .contains(&"example-leftover-work".to_owned()),
        "the healthy leftover went"
    );
    assert_eq!(runs_removed, 40, "every expired run went");
    let listed = seeded.runtime.listed();
    assert!(listed.containers.contains(&A.to_owned()));
    assert!(listed.volumes.contains(&B.to_owned()));
}

#[tokio::test]
async fn one_plugin_installed_in_two_workspaces_labels_each_with_its_own_id() {
    use crate::support::fakes::FakeRuntime;
    let runtime = Arc::new(FakeRuntime::reachable("fake", "29.9.3"));
    let plugin = loam_os_host::LoamOs::default().with_runtime(runtime.clone());
    let (_one_dir, one_root) = crate::support::workspace(crate::support::EXAMPLE);
    let (_two_dir, two_root) = crate::support::workspace(crate::support::EXAMPLE);
    let one = crate::support::host(&one_root, plugin.clone(), None, None);
    let two = crate::support::host(&two_root, plugin, None, None);
    for host in [&one, &two] {
        let made = call_as(
            host,
            "clearing",
            "machine-create",
            json!({ "repository": "afd", "for": "fix/clone" }),
        )
        .await;
        assert!(made.success, "{made:?}");
    }
    let ids: BTreeSet<String> = runtime
        .specs()
        .iter()
        .map(|spec| spec.host.clone())
        .collect();
    assert_eq!(ids.len(), 2, "each workspace's own id: {ids:?}");
    for root in [&one_root, &two_root] {
        let kept = loam_os_host::host_id::read_or_make(&root.join("state")).unwrap();
        assert!(ids.contains(&kept), "{kept} is the one its machines carry");
    }
    // Neither prunes the other's machine.
    for host in [&one, &two] {
        let pruned = call_as(host, "clearing", "host-prune", json!({})).await;
        let data = pruned.data.unwrap();
        assert_eq!(data["removed"]["orphans"], 0, "{data}");
        assert_eq!(
            data["unownedTotal"], 4,
            "the other's container and three volumes: {data}"
        );
    }
    assert_eq!(runtime.listed().containers.len(), 2);
}

#[tokio::test]
async fn a_machine_mounts_only_private_volumes_and_retires_unmounted_legacy_cache() {
    let seeded = seeded();
    // A foreign workspace's legacy cache volume is never mounted or pruned by this workspace.
    let foreign_cache =
        loam_os_host::runtime::cache_volume_name("example-repo", "h-ffffffffffffffff");
    seeded
        .runtime
        .hold_owned("loam-os-unrelated", &foreign_cache, "h-ffffffffffffffff", 0);
    // Two workspaces with the same repository on the same runtime: each makes its machine on a
    // private `downloads` volume of its own, never sharing a cache volume.
    let two = sharing(&seeded.runtime, "h-0000000000000002");
    let three = sharing(&seeded.runtime, "h-0000000000000003");
    let mut downloads = BTreeSet::new();
    for host in [&two, &three] {
        let id = machine(
            host,
            json!({ "repository": "example-repo", "for": "fix/shared" }),
        )
        .await;
        let vol = host.records.machine(&id).unwrap().unwrap().volumes["downloads"].clone();
        assert_eq!(vol, loam_os_host::runtime::volume_name(&id, "downloads"));
        downloads.insert(vol);
    }
    assert_eq!(downloads.len(), 2, "{downloads:?}");
    assert!(!downloads.contains(&foreign_cache));

    // A legacy shared cache volume carrying THIS workspace's id is retired and pruned by
    // `host-prune` once no active machine mounts it.
    let legacy = loam_os_host::runtime::cache_volume_name("example-repo", fixture::HOST_ID);
    seeded
        .runtime
        .hold_volume(&legacy, loam_os_host::runtime::CACHE_LABEL, 1_000_000);
    let pruned = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(pruned["removed"]["orphans"], 1, "{pruned}");
    assert!(!seeded.runtime.listed().volumes.contains(&legacy));
}

#[tokio::test]
async fn a_repaired_workspace_id_is_read_again_without_a_restart() {
    let (_dir, root) = crate::support::workspace(crate::support::EXAMPLE);
    let runtime = Arc::new(crate::support::fakes::FakeRuntime::reachable(
        "fake", "29.9.3",
    ));
    let host = crate::support::host(
        &root,
        loam_os_host::LoamOs::default().with_runtime(runtime),
        None,
        None,
    );
    let path = loam_os_host::host_id::path_in(&root.join("state"));
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, "torn\n").unwrap();
    let input = json!({ "repository": "afd", "for": "fix/id" });
    let refused = call(&host, "machine-create", input.clone()).await;
    assert_eq!(refused.error.unwrap().code, "HOST_STATE_UNREADABLE");
    // The operator writes a good one back, and the same host reads it at the next call.
    std::fs::write(&path, "h-00000000000000aa\n").unwrap();
    let made = call(&host, "machine-create", input).await;
    assert!(made.success, "{made:?}");
}

#[tokio::test]
async fn mirror_scans_go_on_from_where_a_partial_call_stopped() {
    let seeded = fixture::seed_with(&fixture::load("fixtures/host.json", None), |plugin| {
        plugin.with_prune_budget(Duration::from_millis(300))
    });
    // Four mirrors, each with a commit no record names, each slow to prune.
    const UNNAMED: &str = "abcdefabcdefabcdefabcdefabcdefabcdefabcd";
    for repository in ["repo-a", "repo-b", "repo-c", "repo-d"] {
        seeded.source.mirror(repository, UNNAMED);
        seeded
            .source
            .slow_prune(repository, Duration::from_millis(200));
    }
    let first = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(first["more"], true, "{first}");
    assert!(
        seeded.source.mirror_commits("repo-d").contains(UNNAMED),
        "the first call did not reach the last mirror"
    );
    // The next call begins where the first stopped, so the last mirror gets its turn.
    ok(&seeded.host, "host-prune", json!({})).await;
    for repository in ["repo-a", "repo-b", "repo-c", "repo-d"] {
        assert!(
            seeded.source.mirror_commits(repository).is_empty(),
            "{repository}"
        );
    }
    // A dry run stops starting scans at the budget too.
    for repository in ["repo-a", "repo-b", "repo-c", "repo-d"] {
        seeded.source.mirror(repository, UNNAMED);
    }
    let dry = ok(&seeded.host, "host-prune", json!({ "dryRun": true })).await;
    assert_eq!(dry["more"], true, "{dry}");
}

#[tokio::test]
async fn one_workspaces_prune_keeps_the_others_turns() {
    use crate::support::fakes::FakeRuntime;
    let runtime = Arc::new(FakeRuntime::reachable("fake", "29.9.3"));
    let plugin = loam_os_host::LoamOs::default()
        .with_runtime(runtime.clone())
        .with_prune_budget(Duration::from_millis(300));
    let (_a_dir, a_root) = crate::support::workspace(crate::support::EXAMPLE);
    let (_b_dir, b_root) = crate::support::workspace(crate::support::EXAMPLE);
    let a = crate::support::host(&a_root, plugin.clone(), None, None);
    let b = crate::support::host(&b_root, plugin, None, None);
    let a_id = loam_os_host::host_id::read_or_make(&a_root.join("state")).unwrap();
    // A's leftovers: a container slow to refuse its removal, and a healthy volume behind it.
    runtime.hold_owned("loam-os-m-stuck", "loam-os-m-stuck-work", &a_id, 0);
    runtime.fail_removal_of("loam-os-m-stuck", Duration::from_millis(400));
    call_as(&a, "clearing", "host-prune", json!({})).await;
    // B's prune, between two of A's, does not take A's turns away.
    call_as(&b, "clearing", "host-prune", json!({})).await;
    call_as(&a, "clearing", "host-prune", json!({})).await;
    assert!(
        !runtime
            .listed()
            .volumes
            .contains(&"loam-os-m-stuck-work".to_owned()),
        "A's healthy leftover went at its second prune"
    );
}

#[tokio::test]
async fn a_container_named_like_a_cache_is_retried_as_a_container() {
    let seeded = seeded();
    // A leftover container that happens to bear the name of the workspace's configured cache.
    let name = loam_os_host::runtime::cache_volume_name("example-repo", fixture::HOST_ID);
    seeded.runtime.hold_container(&name, "unknown", 0);
    seeded
        .runtime
        .fail_removal_of(&name, Duration::from_millis(1));
    let first = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(first["removed"]["orphans"], 0, "{first}");
    seeded.runtime.succeed_removal_of(&name);
    // Its retry checks it against the containers the records name, not the volumes.
    let second = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(second["removed"]["orphans"], 1, "{second}");
    assert!(!seeded.runtime.listed().containers.contains(&name));
}

#[tokio::test]
async fn a_run_whose_kept_volume_became_anothers_is_not_started_in_it() {
    let seeded = seeded();
    let id = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/kept" }),
    )
    .await;
    let first = start(&seeded, &id, PASSES).await;
    assert_eq!(wait(&seeded, &first).await["state"], "passed");
    // Between two runs, the machine's kept `build` volume is replaced by another's under its
    // name. The next run makes its container again holding it, and refuses to start it.
    let build = seeded.records.machine(&id).unwrap().unwrap().volumes["build"].clone();
    seeded.runtime.give_volume_to(&build, "h-ffffffffffffffff");
    let second = start(&seeded, &id, PASSES).await;
    let ended = wait(&seeded, &second).await;
    assert_eq!(ended["state"], "failed", "{ended}");
    assert_eq!(ended["fault"], "host", "{ended}");
    assert!(
        ended.to_string().contains("not this workspace's"),
        "{ended}"
    );
    assert!(
        !seeded
            .runtime
            .listed()
            .containers
            .contains(&format!("loam-os-{id}")),
        "no container was left holding it"
    );
}

#[tokio::test]
async fn a_checkout_that_fails_for_any_other_reason_is_left_to_the_rebuild() {
    // Between two runs, the engine fails to make the run's container again and answers again at
    // once: the host did not refuse, so the run is the rebuild's to settle, never a failure the
    // host saw.
    let seeded = seeded();
    let id = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/restarted" }),
    )
    .await;
    let first = start(&seeded, &id, PASSES).await;
    assert_eq!(wait(&seeded, &first).await["state"], "passed");
    seeded
        .runtime
        .fail_containers(Some("the engine restarted while the container was made"));
    let second = start(&seeded, &id, PASSES).await;
    let ended = wait(&seeded, &second).await;
    assert_eq!(ended["state"], "lost", "{ended}");
    assert_eq!(ended["reason"], "machine-stopped", "{ended}");
}

#[tokio::test]
async fn a_checkout_that_fails_with_its_container_running_is_left_to_the_rebuild() {
    // The run's commits are not copied in, while the runtime answers and the container runs: no
    // probe says why, and only the host's own refusal is an end it saw.
    let seeded = seeded();
    let id = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/copy" }),
    )
    .await;
    seeded
        .runtime
        .fail_copies(Some("the engine reset the connection"));
    let run = start(&seeded, &id, PASSES).await;
    let ended = wait(&seeded, &run).await;
    assert_eq!(ended["state"], "lost", "{ended}");
    assert_eq!(ended["reason"], "checkout-failed", "{ended}");
    assert!(
        seeded
            .runtime
            .listed()
            .containers
            .contains(&format!("loam-os-{id}")),
        "the container still runs"
    );
}

#[tokio::test]
async fn host_status_counts_the_machines_when_the_workspace_id_cannot_be_had() {
    let (_dir, root) = crate::support::workspace(crate::support::EXAMPLE);
    let runtime = Arc::new(crate::support::fakes::FakeRuntime::reachable(
        "fake", "29.9.3",
    ));
    let plugin = loam_os_host::LoamOs::default().with_runtime(runtime);
    let host = crate::support::host(&root, plugin.clone(), None, None);
    let made = call(
        &host,
        "machine-create",
        json!({ "repository": "afd", "for": "fix/count" }),
    )
    .await;
    assert!(made.success, "{made:?}");
    drop(host);
    std::fs::write(
        loam_os_host::host_id::path_in(&root.join("state")),
        "torn\n",
    )
    .unwrap();
    // A host started afresh over the workspace.
    let fresh = loam_os_host::LoamOs::default().with_runtime(Arc::new(
        crate::support::fakes::FakeRuntime::reachable("fake", "29.9.3"),
    ));
    let host = crate::support::host(&root, fresh, None, None);
    let status = call(&host, "host-status", json!({})).await;
    assert!(status.success, "{status:?}");
    let data = status.data.as_ref().unwrap();
    assert_eq!(data["capacity"]["machines"]["active"], 1, "{data}");
    assert!(
        data["unlisted"]["error"]
            .as_str()
            .is_some_and(|error| error.contains("workspace's id")),
        "{data}"
    );
    assert!(
        status
            .warnings
            .iter()
            .flatten()
            .all(|warning| warning.code != "RECORDS_UNREADABLE"),
        "{status:?}"
    );
}

#[tokio::test]
async fn a_dry_run_goes_on_from_where_a_partial_one_stopped() {
    let seeded = fixture::seed_with(&fixture::load("fixtures/host.json", None), |plugin| {
        plugin.with_prune_budget(Duration::from_millis(300))
    });
    for repository in ["repo-a", "repo-b", "repo-c"] {
        seeded
            .source
            .slow_prune(repository, Duration::from_millis(200));
    }
    // The only unnamed commit is in the last mirror.
    seeded.source.mirror("repo-a", PASSES);
    seeded.source.mirror("repo-b", PASSES);
    seeded
        .source
        .mirror("repo-c", "abcdefabcdefabcdefabcdefabcdefabcdefabcd");
    let mut run = old_run("r-keeps00001", PASSES);
    run.machine = "m-live".to_owned();
    run.state = loam_os_host::records::RunState::Running;
    seeded.records.put_run(&run).unwrap();
    let first = ok(&seeded.host, "host-prune", json!({ "dryRun": true })).await;
    assert_eq!(first["more"], true, "{first}");
    assert_eq!(first["expired"]["commits"], 0, "{first}");
    let second = ok(&seeded.host, "host-prune", json!({ "dryRun": true })).await;
    assert_eq!(
        second["expired"]["commits"], 1,
        "the later mirror reached: {second}"
    );
    assert_eq!(
        seeded.source.mirror_commits("repo-c").len(),
        1,
        "a dry run removes nothing"
    );
}

#[tokio::test]
async fn a_retried_leftover_whose_records_cannot_be_read_is_named_and_waits() {
    let seeded = seeded();
    seeded
        .runtime
        .hold_container("loam-os-m-retry", "unknown", 0);
    seeded
        .runtime
        .fail_removal_of("loam-os-m-retry", Duration::from_millis(1));
    ok(&seeded.host, "host-prune", json!({})).await;
    // At the next call, a fresh leftover goes first; as it is removed, the records stop
    // answering, so the retried one's check reads nothing.
    seeded.runtime.succeed_removal_of("loam-os-m-retry");
    seeded
        .runtime
        .hold_container("loam-os-m-fresh", "unknown", 0);
    let records = Arc::clone(&seeded.records);
    seeded.runtime.before_next_removal(move || {
        records.set_unreadable(Some("the records' disk is gone"));
    });
    let result = call(&seeded.host, "host-prune", json!({})).await;
    let warning = result
        .warnings
        .iter()
        .flatten()
        .find(|warning| warning.code == "RECORDS_UNREADABLE")
        .unwrap_or_else(|| panic!("{result:?}"));
    assert!(
        warning.message.contains("loam-os-m-retry"),
        "{}",
        warning.message
    );
    assert!(
        seeded
            .runtime
            .listed()
            .containers
            .contains(&"loam-os-m-retry".to_owned())
    );
    // The records answer again, and its next turn removes it.
    seeded.records.set_unreadable(None);
    let data = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(data["removed"]["orphans"], 1, "{data}");
    assert!(
        !seeded
            .runtime
            .listed()
            .containers
            .contains(&"loam-os-m-retry".to_owned())
    );
}

#[tokio::test]
async fn a_retry_that_takes_the_budget_still_leaves_healthy_mirrors_and_machines_their_turn() {
    let seeded = fixture::seed_with(&fixture::load("fixtures/host.json", None), |plugin| {
        plugin.with_prune_budget(Duration::from_millis(300))
    });
    let clock = seeded.clock.clone().unwrap();
    // A leftover whose every removal takes the whole budget and fails, a healthy mirror, and a
    // destroyed machine's expired record.
    seeded
        .runtime
        .hold_container("loam-os-m-stuck", "unknown", 0);
    seeded
        .runtime
        .fail_removal_of("loam-os-m-stuck", Duration::from_millis(400));
    seeded
        .source
        .mirror("repo-healthy", "abcdefabcdefabcdefabcdefabcdefabcdefabcd");
    let id = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/expire" }),
    )
    .await;
    ok(&seeded.host, "machine-destroy", json!({ "id": id })).await;
    clock.advance(91 * DAY);
    for _ in 0..4 {
        ok(&seeded.host, "host-prune", json!({})).await;
    }
    // Least recently tried first: the stuck leftover takes a turn, then the others get theirs.
    assert!(
        seeded.source.mirror_commits("repo-healthy").is_empty(),
        "the healthy mirror went"
    );
    assert!(
        seeded.records.machine(&id).unwrap().is_none(),
        "the machine's record went"
    );
    assert!(
        seeded.runtime.removal_attempts("loam-os-m-stuck") >= 2,
        "and the stuck one got turns"
    );
}

#[tokio::test]
async fn a_mirror_that_fails_a_dry_runs_scan_waits_behind_the_others() {
    let seeded = fixture::seed_with(&fixture::load("fixtures/host.json", None), |plugin| {
        plugin.with_prune_budget(Duration::from_millis(300))
    });
    // The first mirror's scan takes the whole budget and fails; the second holds a commit no
    // record names.
    seeded
        .source
        .fail_prune_of("repo-a", Duration::from_millis(400));
    seeded.source.mirror("repo-a", PASSES);
    seeded
        .source
        .mirror("repo-b", "abcdefabcdefabcdefabcdefabcdefabcdefabcd");
    let first = ok(&seeded.host, "host-prune", json!({ "dryRun": true })).await;
    assert_eq!(first["expired"]["commits"], 0, "{first}");
    assert_eq!(first["more"], true, "{first}");
    // The next dry run tries the mirror it has not tried first.
    let second = ok(&seeded.host, "host-prune", json!({ "dryRun": true })).await;
    assert_eq!(
        second["expired"]["commits"], 1,
        "the second mirror reached: {second}"
    );
}

#[tokio::test]
async fn a_configured_mirror_that_appears_after_a_prune_is_scanned_by_the_next() {
    let seeded = seeded();
    // The repository's mirror does not exist yet.
    ok(&seeded.host, "host-prune", json!({})).await;
    seeded
        .source
        .mirror("example-repo", "abcdefabcdefabcdefabcdefabcdefabcdefabcd");
    let pruned = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(pruned["removed"]["commits"], 1, "{pruned}");
}

#[tokio::test]
async fn a_mirror_busy_at_one_prune_is_pruned_at_the_next() {
    let seeded = seeded();
    seeded
        .source
        .mirror("example-repo", "abcdefabcdefabcdefabcdefabcdefabcdefabcd");
    seeded
        .source
        .fail_prunes(Some("the mirror is fetching for a run"));
    let busy = call(&seeded.host, "host-prune", json!({})).await;
    assert!(format!("{busy:?}").contains("MIRROR_UNPRUNED"), "{busy:?}");
    seeded.source.fail_prunes(None);
    let pruned = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(pruned["removed"]["commits"], 1, "{pruned}");
}

#[tokio::test]
async fn a_slow_mirror_that_succeeds_takes_its_turn_after_the_others() {
    let seeded = fixture::seed_with(&fixture::load("fixtures/host.json", None), |plugin| {
        plugin.with_prune_budget(Duration::from_millis(300))
    });
    // The first mirror's scan succeeds, after the whole budget; the second holds a commit no
    // record names.
    seeded
        .source
        .slow_prune("repo-a", Duration::from_millis(400));
    seeded.source.mirror("repo-a", PASSES);
    seeded
        .source
        .mirror("repo-b", "abcdefabcdefabcdefabcdefabcdefabcdefabcd");
    let first = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(first["more"], true, "{first}");
    let second = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(
        second["removed"]["commits"], 1,
        "the second mirror's turn: {second}"
    );
}

#[tokio::test]
async fn records_that_stop_answering_after_a_removal_leave_the_mirror_with_a_warning() {
    let seeded = seeded();
    let clock = seeded.clock.clone().unwrap();
    let id = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/reread" }),
    )
    .await;
    let run = start(&seeded, &id, PASSES).await;
    wait(&seeded, &run).await;
    ok(&seeded.host, "machine-destroy", json!({ "id": id })).await;
    clock.advance(91 * DAY);
    // As the run's record is removed, the records stop answering: no mirror can read what is
    // kept, so none is pruned this call, and each says so.
    let records = Arc::clone(&seeded.records);
    seeded.records.after_next_run_removal(move || {
        records.set_unreadable(Some("the records' disk is gone"));
    });
    let result = call(&seeded.host, "host-prune", json!({})).await;
    let text = format!("{result:?}");
    assert!(text.contains("MIRROR_UNPRUNED"), "{text}");
    assert!(text.contains("the records' disk is gone"), "{text}");
    assert_eq!(seeded.source.mirror_commits("example-repo").len(), 2);
    // The records answer again, and the next prune prunes the mirror.
    seeded.records.set_unreadable(None);
    let pruned = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(pruned["removed"]["commits"], 2, "{pruned}");
}

#[tokio::test]
async fn one_machines_held_restart_holds_up_no_other_machines_step() {
    // #3409: a restart between one machine's steps runs under that machine's step guard alone,
    // not the host's shared lifecycle lock, so while it is held another machine's run starts,
    // runs its step and settles.
    let seeded = seeded();
    let slow = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/slow-restart" }),
    )
    .await;
    let other = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/other-machine" }),
    )
    .await;
    struct LetGo(Arc<crate::support::fakes::FakeRuntime>);
    impl Drop for LetGo {
        fn drop(&mut self) {
            self.0.let_the_held_stop_go();
        }
    }
    let _let_go = LetGo(Arc::clone(&seeded.runtime));
    // The first stop from outside is the restart between the slow machine's two steps.
    seeded.runtime.hold_the_next_stop();
    let held = ok(
        &seeded.host,
        "run-start",
        json!({
            "machine": slow,
            "head": PASSES,
            "steps": [
                { "label": "build", "args": ["pnpm", "build"], "network": "none", "timeoutSeconds": 600 },
                { "label": "validate", "args": ["pnpm", "verify"], "network": "none", "timeoutSeconds": 600 },
            ],
        }),
    )
    .await["run"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    seeded.runtime.release_steps();
    assert!(
        tokio::task::spawn_blocking({
            let runtime = Arc::clone(&seeded.runtime);
            move || runtime.wait_for_the_held_stop(Duration::from_secs(10))
        })
        .await
        .unwrap()
    );
    // While that restart is held, the other machine's run starts and its step runs to the end.
    let passed = tokio::time::timeout(Duration::from_secs(10), async {
        let run = start(&seeded, &other, PASSES).await;
        wait(&seeded, &run).await
    })
    .await
    .expect("the other machine's run waited for the held restart");
    assert_eq!(passed["state"], "passed", "{passed}");
    assert!(
        seeded.runtime.wait_for_the_held_stop(Duration::ZERO),
        "the slow machine's restart was let go before the other run ended"
    );
    // Let go, the slow machine's second step runs as usual.
    seeded.runtime.let_the_held_stop_go();
    assert_eq!(wait(&seeded, &held).await["state"], "passed");
}

#[tokio::test]
async fn a_start_in_the_machine_waits_for_a_stopped_runs_last_restart() {
    // #3409, from review: a run-stop leaves the machine ready, and its worker's last restart runs
    // after it. A start in the machine that comes while that restart is under way waits for it,
    // so when it fails, its hold is set on the machine before the start takes it as its
    // `last_run`.
    let seeded = seeded();
    let id = machine(
        &seeded,
        json!({ "repository": "example-repo", "for": "fix/stopped-cleanup" }),
    )
    .await;
    let _let_go = LetGo(Arc::clone(&seeded.runtime));
    let run = stopped_with_its_cleanup_held(&seeded, &id, "none").await;
    let started = start_waits_for_the_held_stop(&seeded, &id, "none").await;
    assert!(!started.success, "{started:?}");
    let held = seeded.records.machine(&id).unwrap().unwrap();
    assert!(held.stop_pending, "the failed stop was not held: {held:?}");
    assert_eq!(held.last_run.as_deref(), Some(run.as_str()));
}

#[tokio::test]
async fn a_clone_interrupted_before_recording_its_machine_has_no_known_physical_size() {
    let seeded = seeded();
    seeded.started().await;
    let volume = loam_os_host::runtime::volume_name("m-interrupted", "work");
    seeded
        .runtime
        .hold_volume(&volume, "m-interrupted", 90_000_000_000);
    let dry = ok(&seeded.host, "host-prune", json!({"dryRun": true})).await;
    assert_eq!(dry["orphans"][0]["name"], volume);
    assert_eq!(dry["orphans"][0]["sizeGb"], Value::Null);
    let pruned = ok(&seeded.host, "host-prune", json!({})).await;
    assert_eq!(pruned["removed"]["orphans"], 1);
    assert_eq!(pruned["freedGb"], Value::Null);
}
