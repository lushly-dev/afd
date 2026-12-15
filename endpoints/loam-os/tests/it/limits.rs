//! A machine's limits (M1 step 5, #2917): the supervisor measures a running step's machine and
//! stops it past its size's `diskGb` (the branch's fault) or when the runtime's data disk runs out
//! while the machine is within its quota (the host's, `host-disk-full`); a step killed at the
//! memory limit is `over-limit` on memory; `machine-get` shows what the machine used and how many
//! processes it runs; `HOST_FULL` and `host-status` count the runtime's whole disk; and a destroy
//! trims.
use std::time::{Duration, Instant};

use afd::CommandResult;
use loam_os_host::records::Records;
use loam_os_host::runtime::container_name;
use serde_json::{Value, json};

use crate::support::call_as;
use crate::support::fakes::{FakeRuntime, StepScript};
use crate::support::fixture::{self, Seeded};

const PASSES: &str = "3f9a2c4e5b6d7081928374a5b6c7d8e9f0a1b2c3";
const GB: u64 = 1_000_000_000;

fn seeded() -> Seeded {
    fixture::seed(&fixture::load("fixtures/host.json", None))
}

async fn call(host: &umbel::Host, name: &str, input: Value) -> CommandResult<Value> {
    call_as(host, "limits", name, input).await
}

async fn ok(host: &umbel::Host, name: &str, input: Value) -> Value {
    let result = call(host, name, input).await;
    assert!(result.success, "{name}: {result:?}");
    result.data.unwrap()
}

/// A machine of `size` for `branch`.
async fn machine(seeded: &Seeded, branch: &str, size: &str) -> String {
    let data = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": branch, "size": size }),
    )
    .await;
    data["machine"]["id"].as_str().unwrap().to_owned()
}

/// Run one step, played by `script`, in `machine` to its end.
async fn run(seeded: &Seeded, machine: &str, script: StepScript) -> Value {
    seeded.runtime.script(&container_name(machine), [script]);
    let started = ok(
        &seeded.host,
        "run-start",
        json!({
            "machine": machine,
            "head": PASSES,
            "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none", "timeoutSeconds": 600 }],
        }),
    )
    .await;
    seeded.runtime.release_steps();
    let id = started["run"]["id"].clone();
    let waited = ok(
        &seeded.host,
        "run-wait",
        json!({ "id": id, "timeoutMs": 15_000 }),
    )
    .await;
    assert_eq!(waited["waitExpired"], false, "{waited}");
    waited["run"].clone()
}

#[tokio::test]
async fn a_machine_past_its_disk_is_stopped_as_the_branchs_fault() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/disk", "small").await;
    let ended = run(
        &seeded,
        &id,
        StepScript {
            writes: Some(25 * GB),
            until_stopped: true,
            ..StepScript::default()
        },
    )
    .await;
    assert_eq!(ended["state"], "over-limit", "{ended}");
    assert_eq!(ended["limit"], "disk");
    assert_eq!(ended["fault"], "branch");
    assert_eq!(ended["failed"], "validate");
    assert_eq!(
        ended["reason"],
        "the machine used 25 GB of disk, more than its size's 20 GB; destroy it with machine-destroy to start again from empty volumes"
    );
    // Stopped from outside, not left to its ten-minute timeout.
    assert!(ended["steps"][0].get("timedOut").is_none(), "{ended}");
    assert!(seeded.runtime.stopped().contains(&container_name(&id)));
    // What it used is kept on the run and shown on the machine.
    let record = seeded
        .records
        .run(ended["id"].as_str().unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(record.usage.unwrap().disk_bytes, Some(25 * GB));
    let got = ok(&seeded.host, "machine-get", json!({ "id": id })).await;
    assert_eq!(got["machine"]["state"], "ready");
    assert_eq!(got["machine"]["processCount"], 0);
    assert_eq!(got["machine"]["usage"]["diskGb"], 25.0);
}

#[tokio::test]
async fn a_limit_stop_whose_inspection_fails_once_is_tried_again_until_it_takes() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/retry", "small").await;
    // The first stop's inspection times out; the second answers.
    let started = std::time::Instant::now();
    let run = start_timed_with(
        &seeded,
        &id,
        StepScript {
            writes: Some(25 * GB),
            until_stopped: true,
            ..StepScript::default()
        },
        600,
        |runtime| runtime.fail_next_inspections(1),
    )
    .await;
    let ended = ended(&seeded, &run).await;
    assert_eq!(ended["state"], "over-limit", "{ended}");
    assert_eq!(ended["limit"], "disk");
    assert!(ended["steps"][0].get("timedOut").is_none(), "{ended}");
    assert!(seeded.runtime.stopped().contains(&container_name(&id)));
    // The first try was not confirmed, so the run and its machine are held, and the retry that
    // took released nothing (#3675).
    assert_eq!(ended["stop"]["code"], "STOP_UNCONFIRMED", "{ended}");
    assert_eq!(
        seeded.records.run(&run).unwrap().unwrap().stop_unconfirmed,
        Some(true)
    );
    let held = seeded.records.machine(&id).unwrap().unwrap();
    assert!(held.stop_pending, "the hold was released: {held:?}");
    // Well before its ten-minute timeout.
    assert!(
        started.elapsed() < Duration::from_secs(10),
        "{:?}",
        started.elapsed()
    );
}

/// Start one step, played by `script`, in `machine`, with a timeout of `seconds`.
async fn start_timed(seeded: &Seeded, machine: &str, script: StepScript, seconds: u64) -> String {
    start_timed_with(seeded, machine, script, seconds, |_| {}).await
}

/// [`start_timed`], with `meanwhile` done once the run's checkout is over and its step has begun,
/// before the step may run: the checkout inspects the machine's container, so what a test makes
/// of the runtime's inspections is for the step's stops only.
async fn start_timed_with(
    seeded: &Seeded,
    machine: &str,
    script: StepScript,
    seconds: u64,
    meanwhile: impl FnOnce(&crate::support::fakes::FakeRuntime),
) -> String {
    seeded.runtime.script(&container_name(machine), [script]);
    let started = ok(
        &seeded.host,
        "run-start",
        json!({
            "machine": machine,
            "head": PASSES,
            "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none", "timeoutSeconds": seconds }],
        }),
    )
    .await;
    let until = Instant::now() + Duration::from_secs(10);
    while !seeded
        .runtime
        .ran()
        .iter()
        .any(|(_, label, _)| label == "validate")
    {
        assert!(Instant::now() < until, "the step never began");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    meanwhile(&seeded.runtime);
    seeded.runtime.release_steps();
    started["run"]["id"].as_str().unwrap().to_owned()
}

async fn ended(seeded: &Seeded, run: &str) -> Value {
    let waited = ok(
        &seeded.host,
        "run-wait",
        json!({ "id": run, "timeoutMs": 15_000 }),
    )
    .await;
    assert_eq!(waited["waitExpired"], false, "{waited}");
    waited["run"].clone()
}

#[tokio::test]
async fn a_limit_stop_that_meets_the_steps_timeout_gives_one_verdict_and_leaves_nothing() {
    // An over-quota step: its stop's first inspection fails, and its retry is held past the
    // step's own timeout before it goes ahead.
    let seeded = seeded();
    let id = machine(&seeded, "fix/race", "small").await;
    let container = container_name(&id);
    struct LetGo(std::sync::Arc<crate::support::fakes::FakeRuntime>);
    impl Drop for LetGo {
        fn drop(&mut self) {
            self.0.let_the_held_stop_go();
        }
    }
    let _let_go = LetGo(std::sync::Arc::clone(&seeded.runtime));
    // Hold the step's timeout until the disk-limit stop's retry is held, so a slow runner never
    // lets the 1-second timeout win the race before the breach arrives (#4959).
    seeded.runtime.hold_timeouts();
    let _release = ReleaseTimeouts(std::sync::Arc::clone(&seeded.runtime));
    let run = start_timed_with(
        &seeded,
        &id,
        StepScript {
            writes: Some(25 * GB),
            until_stopped: true,
            ..StepScript::default()
        },
        1,
        |runtime| {
            runtime.fail_next_inspections(1);
            runtime.hold_the_next_stop();
        },
    )
    .await;
    assert!(
        tokio::task::spawn_blocking({
            let runtime = std::sync::Arc::clone(&seeded.runtime);
            move || runtime.wait_for_the_held_stop(Duration::from_secs(10))
        })
        .await
        .unwrap()
    );
    // Now let the step reach its own timeout while the retry stop is still held, and wait until
    // it actually times out before letting the retry go ahead.
    seeded.runtime.release_timeouts();
    assert!(
        tokio::task::spawn_blocking({
            let runtime = std::sync::Arc::clone(&seeded.runtime);
            move || runtime.wait_for_a_timeout(Duration::from_secs(10))
        })
        .await
        .unwrap(),
        "the step never reached its timeout while the retry stop was held"
    );
    seeded.runtime.let_the_held_stop_go();
    let ended = ended(&seeded, &run).await;
    // The breach came first: over its limit, and not timed out.
    assert_eq!(ended["state"], "over-limit", "{ended}");
    assert_eq!(ended["limit"], "disk", "{ended}");
    assert!(ended["steps"][0].get("timedOut").is_none(), "{ended}");
    // The inspection that failed left the stop unconfirmed, though its retry took: the run and
    // its machine are held, and the retry released nothing (#3675).
    assert_eq!(ended["stop"]["code"], "STOP_UNCONFIRMED", "{ended}");
    assert_eq!(
        seeded.records.run(&run).unwrap().unwrap().stop_unconfirmed,
        Some(true)
    );
    let held = seeded.records.machine(&id).unwrap().unwrap();
    assert!(held.stop_pending, "the hold was released: {held:?}");
    // Every restart is of this machine's own container and safe to repeat; nothing it ran is
    // left once the run is settled.
    assert!(seeded.runtime.stopped().contains(&container));
    assert_eq!(seeded.runtime.processes_in(&container), 0);
}

#[tokio::test]
async fn a_limit_stop_refused_while_its_step_runs_holds_the_run_and_machine_at_once() {
    // An over-quota step on a container another workspace's id labels: its stop is refused, and
    // the step runs on, its timeout a minute away.
    let seeded = seeded();
    let id = machine(&seeded, "fix/foreign-now", "small").await;
    let container = container_name(&id);
    seeded
        .runtime
        .label_owner(&container, Some("h-ffffffffffffffff"));
    let run = start_timed(
        &seeded,
        &id,
        StepScript {
            writes: Some(25 * GB),
            until_stopped: true,
            ..StepScript::default()
        },
        60,
    )
    .await;
    // Held on both records while the refused step is still running, not only once it ends
    // (#3675).
    let until = Instant::now() + Duration::from_secs(10);
    loop {
        let record = seeded.records.run(&run).unwrap().unwrap();
        let machine = seeded.records.machine(&id).unwrap().unwrap();
        if record.stop_unconfirmed == Some(true) && machine.stop_pending {
            assert_eq!(
                record.state,
                loam_os_host::records::RunState::Running,
                "{record:?}"
            );
            assert_eq!(
                record.stop.as_ref().map(|stop| stop.code.as_str()),
                Some("CONTAINER_FOREIGN"),
                "{record:?}"
            );
            break;
        }
        assert!(
            Instant::now() < until,
            "the refused stop did not hold the run and its machine while the step ran: {record:?} {machine:?}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let got = ok(&seeded.host, "machine-get", json!({ "id": id })).await;
    assert_eq!(got["machine"]["held"], true, "{got}");
    // The container is this workspace's again and a run-stop's restart takes: the hold stays.
    seeded
        .runtime
        .label_owner(&container, Some(fixture::HOST_ID));
    let stopped = ok(&seeded.host, "run-stop", json!({ "id": run })).await;
    assert_eq!(stopped["run"]["state"], "cancelled", "{stopped}");
    let ended = ended(&seeded, &run).await;
    assert_eq!(ended["stop"]["code"], "CONTAINER_FOREIGN", "{ended}");
    assert_eq!(
        seeded.records.run(&run).unwrap().unwrap().stop_unconfirmed,
        Some(true)
    );
    let held = seeded.records.machine(&id).unwrap().unwrap();
    assert!(held.stop_pending, "the hold was released: {held:?}");
}

/// Lets held timeouts pass when dropped, so a failed assertion never leaves a step waiting.
struct ReleaseTimeouts(std::sync::Arc<crate::support::fakes::FakeRuntime>);

impl Drop for ReleaseTimeouts {
    fn drop(&mut self) {
        self.0.release_timeouts();
    }
}

/// Wait until the run's record keeps a stop that `code` refused, while its step still waits
/// past its held timeout: the limit's verdict then comes before the timeout however slowly the
/// supervisor measures on a loaded machine (#4196). The caller lets the timeout pass.
async fn wait_for_refused_stop(seeded: &Seeded, run: &str, code: &str) {
    let until = Instant::now() + Duration::from_secs(10);
    loop {
        let record = seeded.records.run(run).unwrap().unwrap();
        if record.stop.as_ref().map(|stop| stop.code.as_str()) == Some(code) {
            break;
        }
        assert!(
            Instant::now() < until,
            "the limit's stop never reached the run: {record:?}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn a_limit_stop_of_another_workspaces_container_says_so_on_the_run() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/foreign", "small").await;
    seeded
        .runtime
        .label_owner(&container_name(&id), Some("h-ffffffffffffffff"));
    // The refused stop leaves the step to its timeout of a second, which is held until the
    // verdict is on the run.
    seeded.runtime.hold_timeouts();
    let _release = ReleaseTimeouts(std::sync::Arc::clone(&seeded.runtime));
    let run = start_timed(
        &seeded,
        &id,
        StepScript {
            writes: Some(25 * GB),
            until_stopped: true,
            ..StepScript::default()
        },
        1,
    )
    .await;
    wait_for_refused_stop(&seeded, &run, "CONTAINER_FOREIGN").await;
    seeded.runtime.release_timeouts();
    let ended = ended(&seeded, &run).await;
    assert_eq!(ended["state"], "over-limit", "{ended}");
    // The verdict is the quota's; why the stop did not go ahead is kept beside it.
    assert_eq!(ended["stop"]["code"], "CONTAINER_FOREIGN", "{ended}");
    assert!(
        ended["stop"]["message"]
            .as_str()
            .unwrap()
            .contains("h-ffffffffffffffff"),
        "{ended}"
    );
    assert!(!seeded.runtime.stopped().contains(&container_name(&id)));
}

#[tokio::test]
async fn a_limit_stop_whose_inspection_keeps_failing_says_why_on_the_run() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/denied", "small").await;
    seeded.runtime.hold_timeouts();
    let _release = ReleaseTimeouts(std::sync::Arc::clone(&seeded.runtime));
    let run = start_timed_with(
        &seeded,
        &id,
        StepScript {
            writes: Some(25 * GB),
            until_stopped: true,
            ..StepScript::default()
        },
        1,
        |runtime| runtime.fail_inspections(Some("permission denied")),
    )
    .await;
    wait_for_refused_stop(&seeded, &run, "STOP_UNCONFIRMED").await;
    seeded.runtime.release_timeouts();
    let ended = ended(&seeded, &run).await;
    assert_eq!(ended["state"], "over-limit", "{ended}");
    assert_eq!(ended["stop"]["code"], "STOP_UNCONFIRMED", "{ended}");
    assert!(
        ended["stop"]["message"]
            .as_str()
            .unwrap()
            .contains("permission denied"),
        "{ended}"
    );
}

#[tokio::test]
async fn a_step_whose_exec_starts_after_its_stop_is_still_stopped_by_the_runs_end() {
    // The machine is over its disk before the step starts, so the first measure stops it
    // before the step's slow `exec` has started its process; that process then runs to the
    // step's timeout.
    let seeded = seeded();
    let id = machine(&seeded, "fix/late", "small").await;
    let container = container_name(&id);
    let build = seeded.records.machine(&id).unwrap().unwrap().volumes["build"].clone();
    seeded.runtime.hold_volume(&build, &id, 25 * GB);
    let run = start_timed(
        &seeded,
        &id,
        StepScript {
            until_stopped: true,
            starts_late_ms: 800,
            ..StepScript::default()
        },
        2,
    )
    .await;
    let ended = ended(&seeded, &run).await;
    assert_eq!(ended["state"], "over-limit", "{ended}");
    // The step's end and the run's end restart the container again: nothing outlives the run.
    assert_eq!(
        seeded.runtime.processes_in(&container),
        0,
        "a process outlived its run's settlement"
    );
}

#[tokio::test]
async fn a_restart_for_one_step_never_runs_once_the_next_has_started() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/steps", "small").await;
    let container = container_name(&id);
    // `a` passes once released; `b` hangs until stopped.
    seeded.runtime.script(
        &container,
        [
            StepScript::default(),
            StepScript {
                hangs: true,
                ..StepScript::default()
            },
        ],
    );
    let started = ok(
        &seeded.host,
        "run-start",
        json!({
            "machine": id,
            "head": PASSES,
            "steps": [
                { "label": "a", "args": ["pnpm", "a"], "network": "none", "timeoutSeconds": 60 },
                { "label": "b", "args": ["pnpm", "b"], "network": "none", "timeoutSeconds": 60 },
            ],
        }),
    )
    .await;
    let run = started["run"]["id"].as_str().unwrap().to_owned();
    // Observe step `a` while steps are still held so a loaded runner cannot advance past it first.
    let until = Instant::now() + Duration::from_secs(10);
    while seeded.supervision.step_number(&run) != Some(1) {
        assert!(Instant::now() < until, "step a never began");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    seeded.runtime.release_steps();
    let until = Instant::now() + Duration::from_secs(10);
    while seeded.supervision.step_number(&run) != Some(2) {
        assert!(Instant::now() < until, "step b never began");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(seeded.runtime.wait_for_a_hang(Duration::from_secs(10)));
    // One stop so far: the supervisor's inter-step restart between `a` and `b`.
    let before = seeded.runtime.stopped().len();
    assert_eq!(before, 1);
    // Let step `b`'s restart below run, then hold the next stop (the supervisor's run-end
    // `restart_at_end` once killing `b` ends the run) so teardown cannot race ahead of the
    // exact stop count assertion (#5121).
    let _let_go = crate::support::held_cleanup::LetGo(std::sync::Arc::clone(&seeded.runtime));
    seeded.runtime.hold_a_later_stop(1);
    // A restart asked for step `a` is dropped: `b` has started.
    let ran = seeded
        .supervision
        .restart_for_step(
            seeded.runtime.as_ref(),
            None,
            &container,
            fixture::HOST_ID,
            &run,
            1,
        )
        .unwrap();
    assert!(!ran);
    assert_eq!(seeded.runtime.stopped().len(), before);
    // One for `b` runs.
    let ran = seeded
        .supervision
        .restart_for_step(
            seeded.runtime.as_ref(),
            None,
            &container,
            fixture::HOST_ID,
            &run,
            2,
        )
        .unwrap();
    assert!(ran);
    // Wait until the run's teardown stop (`restart_at_end`) reaches the hold, pinning that
    // the extra stop is teardown and that step `b`'s restart recorded exactly one stop first.
    assert!(
        tokio::task::spawn_blocking({
            let runtime = std::sync::Arc::clone(&seeded.runtime);
            move || runtime.wait_for_the_held_stop(Duration::from_secs(10))
        })
        .await
        .unwrap(),
        "the run's end restart never arrived after step b was stopped"
    );
    assert_eq!(seeded.runtime.stopped().len(), before + 1);
    // Release teardown and confirm the run settles with that final restart.
    seeded.runtime.let_the_held_stop_go();
    let ended = ended(&seeded, &run).await;
    assert_eq!(ended["state"], "failed", "{ended}");
    assert_eq!(seeded.runtime.stopped().len(), before + 2);
}

#[tokio::test]
async fn a_hold_from_a_stop_that_never_took_stays_when_a_later_one_does() {
    // A step past its timeout whose stop's tries all fail at their inspection; the run's end
    // restarts the container after them.
    let seeded = seeded();
    let id = machine(&seeded, "fix/later", "small").await;
    let run = start_timed_with(
        &seeded,
        &id,
        StepScript {
            hangs: true,
            ..StepScript::default()
        },
        1,
        |runtime| runtime.fail_next_inspections(4),
    )
    .await;
    let ended = ended(&seeded, &run).await;
    assert_eq!(ended["state"], "timed-out", "{ended}");
    // The first reason is kept, and the hold stays though the run's end restarted the
    // container: a later stop that takes releases nothing.
    assert_eq!(ended["stop"]["code"], "STOP_UNCONFIRMED", "{ended}");
    let record = seeded.records.run(&run).unwrap().unwrap();
    assert_eq!(record.stop_unconfirmed, Some(true), "{record:?}");
    tokio::time::sleep(Duration::from_millis(500)).await;
    let machine = seeded.records.machine(&id).unwrap().unwrap();
    assert!(machine.stop_pending, "the hold was released: {machine:?}");
    // An operator's destroy releases it.
    ok(&seeded.host, "machine-destroy", json!({ "id": id })).await;
    assert_eq!(
        seeded.records.run(&run).unwrap().unwrap().stop_unconfirmed,
        None
    );
    assert!(!seeded.records.machine(&id).unwrap().unwrap().stop_pending);
}

#[tokio::test]
async fn a_steps_refused_stop_holds_though_a_later_stop_of_the_same_step_takes() {
    // The quota's stop of a step is refused (another workspace's id on the container); the
    // container is this workspace's again before the step's timeout, whose stop takes.
    let seeded = seeded();
    let id = machine(&seeded, "fix/refused-then-took", "small").await;
    let container = container_name(&id);
    seeded.runtime.hold_timeouts();
    let _release = ReleaseTimeouts(std::sync::Arc::clone(&seeded.runtime));
    let run = start_timed_with(
        &seeded,
        &id,
        StepScript {
            writes: Some(25 * GB),
            until_stopped: true,
            ..StepScript::default()
        },
        2,
        |runtime| runtime.label_owner(&container, Some("h-ffffffffffffffff")),
    )
    .await;
    // The container is given back once the refusal is on the run, not after a fixed wait that a
    // slow first measure could outlast, and only then may the step reach its timeout (#4196).
    wait_for_refused_stop(&seeded, &run, "CONTAINER_FOREIGN").await;
    seeded
        .runtime
        .label_owner(&container, Some(crate::support::fixture::HOST_ID));
    seeded.runtime.release_timeouts();
    let ended = ended(&seeded, &run).await;
    assert_eq!(ended["state"], "over-limit", "{ended}");
    assert_eq!(ended["stop"]["code"], "CONTAINER_FOREIGN", "{ended}");
    // The refusal holds the run and its machine: the timeout's stop that took releases nothing.
    let record = seeded.records.run(&run).unwrap().unwrap();
    assert_eq!(record.stop_unconfirmed, Some(true), "{record:?}");
    tokio::time::sleep(Duration::from_millis(300)).await;
    let machine = seeded.records.machine(&id).unwrap().unwrap();
    assert!(machine.stop_pending, "the hold was released: {machine:?}");
}

#[tokio::test]
async fn a_cancelled_steps_leftover_process_is_ended_by_the_runs_last_restart() {
    // A step whose slow `exec` starts its process after the run is stopped, and exits at once,
    // leaving a process behind: its normal end asks for no stop of its own.
    let seeded = seeded();
    let id = machine(&seeded, "fix/leftover", "small").await;
    let container = container_name(&id);
    let run = start_timed(
        &seeded,
        &id,
        StepScript {
            starts_late_ms: 800,
            leaves_process: true,
            ..StepScript::default()
        },
        60,
    )
    .await;
    let until = Instant::now() + Duration::from_secs(10);
    while !seeded
        .runtime
        .ran()
        .iter()
        .any(|(_, label, _)| label == "validate")
    {
        assert!(Instant::now() < until, "the step never began");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    ok(&seeded.host, "run-stop", json!({ "id": run })).await;
    // The run is cancelled already; past the late start, the supervisor's last restart still
    // ends what it left.
    tokio::time::sleep(Duration::from_millis(1000)).await;
    let until = Instant::now() + Duration::from_secs(10);
    while seeded.runtime.processes_in(&container) != 0 {
        assert!(
            Instant::now() < until,
            "a process outlived its cancelled run"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn a_runs_last_restart_reaches_its_own_container_after_a_later_run_took_the_machine() {
    // The first run is stopped while its step's slow `exec` is still starting; a second run is
    // admitted on the machine at once (it names the machine's last run now), and is stopped too,
    // before its checkout ever replaced the container. The first run's step then starts a
    // process, and exits, leaving it.
    let seeded = seeded();
    let id = machine(&seeded, "fix/queued", "small").await;
    let container = container_name(&id);
    let first = start_timed(
        &seeded,
        &id,
        StepScript {
            starts_late_ms: 1500,
            leaves_process: true,
            ..StepScript::default()
        },
        60,
    )
    .await;
    let until = Instant::now() + Duration::from_secs(10);
    while !seeded
        .runtime
        .ran()
        .iter()
        .any(|(_, label, _)| label == "validate")
    {
        assert!(Instant::now() < until, "the step never began");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    ok(&seeded.host, "run-stop", json!({ "id": first })).await;
    let second = ok(
        &seeded.host,
        "run-start",
        json!({
            "machine": id,
            "head": PASSES,
            "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none" }],
        }),
    )
    .await["run"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    ok(&seeded.host, "run-stop", json!({ "id": second })).await;
    // Past the late start: the first run's last restart, of the container its steps used, ends
    // what it left, though the machine names the second run last.
    tokio::time::sleep(Duration::from_millis(2000)).await;
    let until = Instant::now() + Duration::from_secs(10);
    while seeded.runtime.processes_in(&container) != 0 {
        assert!(
            Instant::now() < until,
            "a process outlived its run, the machine's later run notwithstanding"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn a_first_refusal_is_kept_when_a_later_stop_fails_another_way() {
    // Another workspace's container: the quota's stop is refused as `CONTAINER_FOREIGN`. Then the
    // runtime stops answering inspections, so the timeout's stop fails as `STOP_UNCONFIRMED`.
    let seeded = seeded();
    let id = machine(&seeded, "fix/first", "small").await;
    seeded
        .runtime
        .label_owner(&container_name(&id), Some("h-ffffffffffffffff"));
    seeded.runtime.hold_timeouts();
    let _release = ReleaseTimeouts(std::sync::Arc::clone(&seeded.runtime));
    let run = start_timed(
        &seeded,
        &id,
        StepScript {
            writes: Some(25 * GB),
            until_stopped: true,
            ..StepScript::default()
        },
        2,
    )
    .await;
    // Inspections fail once the first refusal is on the run, not after a fixed wait that a slow
    // first measure could outlast, and only then may the step reach its timeout (#4196).
    wait_for_refused_stop(&seeded, &run, "CONTAINER_FOREIGN").await;
    seeded
        .runtime
        .fail_inspections(Some("container inspect timed out"));
    seeded.runtime.release_timeouts();
    let ended = ended(&seeded, &run).await;
    seeded.runtime.fail_inspections(None);
    assert_eq!(ended["state"], "over-limit", "{ended}");
    // The first refusal is the one shown.
    assert_eq!(ended["stop"]["code"], "CONTAINER_FOREIGN", "{ended}");
}

#[tokio::test]
async fn a_step_that_writes_past_the_disk_and_exits_is_still_over_the_limit() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/burst", "small").await;
    // It writes and exits 0 at once: the measure at the step's end finds it.
    let ended = run(
        &seeded,
        &id,
        StepScript {
            writes: Some(21 * GB),
            ..StepScript::default()
        },
    )
    .await;
    assert_eq!(ended["state"], "over-limit", "{ended}");
    assert_eq!(ended["limit"], "disk");
    assert_eq!(ended["fault"], "branch");
    assert_eq!(ended["steps"][0]["code"], 0);
}

#[tokio::test]
async fn a_full_host_disk_within_the_machines_quota_is_the_hosts_fault() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/full", "small").await;
    // A 30 GB data disk with 25 GB on it: 5.5 GB more fills it, well inside the machine's 20 GB.
    seeded.runtime.set_disk(Some(30 * GB), Some(25 * GB));
    let ended = run(
        &seeded,
        &id,
        StepScript {
            writes: Some(5_500_000_000),
            until_stopped: true,
            ..StepScript::default()
        },
    )
    .await;
    assert_eq!(ended["state"], "over-limit", "{ended}");
    assert_eq!(ended["limit"], "disk");
    assert_eq!(ended["fault"], "host");
    assert_eq!(ended["reason"], "host-disk-full");
    assert_eq!(ended["failed"], "validate");
}

#[tokio::test]
async fn a_step_killed_at_the_memory_limit_is_over_it() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/memory", "small").await;
    let ended = run(
        &seeded,
        &id,
        StepScript {
            oom: true,
            ..StepScript::default()
        },
    )
    .await;
    assert_eq!(ended["state"], "over-limit", "{ended}");
    assert_eq!(ended["limit"], "memory");
    assert_eq!(ended["fault"], "branch");
    assert_eq!(ended["steps"][0]["code"], 137);
    assert_eq!(
        ended["reason"],
        "the kernel killed a process at the machine's memory limit of 4 GB"
    );
    let got = ok(&seeded.host, "machine-get", json!({ "id": id })).await;
    assert_eq!(got["machine"]["usage"]["peakMemoryGb"], 4.0, "{got}");
    assert_eq!(got["machine"]["usage"]["peakAnonGb"], 4.0, "{got}");
    assert_eq!(got["machine"]["usage"]["oomKills"], 1, "{got}");

    // A step that fails with no kill is the branch's failure, not a limit.
    let failed = run(
        &seeded,
        &id,
        StepScript {
            code: Some(137),
            ..StepScript::default()
        },
    )
    .await;
    assert_eq!(failed["state"], "failed", "{failed}");
    assert!(failed.get("limit").is_none());
}

#[tokio::test]
async fn a_page_cache_at_the_limit_is_not_what_the_machine_needed() {
    // A full validation reads and writes far more than its memory: the cache fills the limit,
    // and the group's peak reads as all of it while the run needed far less (#4524).
    let seeded = seeded();
    let id = machine(&seeded, "fix/cached", "small").await;
    let ended = run(
        &seeded,
        &id,
        StepScript {
            memory_bytes: Some(1_500_000_000),
            cache_bytes: Some(90_000_000_000),
            ..StepScript::default()
        },
    )
    .await;
    assert_eq!(ended["state"], "passed", "{ended}");
    let got = ok(&seeded.host, "machine-get", json!({ "id": id })).await;
    assert_eq!(got["machine"]["usage"]["peakMemoryGb"], 4.0, "{got}");
    assert_eq!(got["machine"]["usage"]["peakAnonGb"], 1.5, "{got}");
    assert_eq!(got["machine"]["usage"]["oomKills"], 0, "{got}");
}

#[tokio::test]
async fn a_disk_that_cannot_be_measured_is_said_and_the_run_still_ends() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/blind", "small").await;
    seeded.runtime.fail_disk_usage(Some("du timed out"));
    let ended = run(&seeded, &id, StepScript::default()).await;
    assert_eq!(ended["state"], "passed", "{ended}");
    assert_eq!(
        ended["reason"],
        "the host could not measure the machine's disk, so its diskGb was not enforced: du timed out"
    );
}

#[tokio::test]
async fn a_full_disk_is_seen_when_the_machines_own_measure_fails() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/half", "small").await;
    seeded.runtime.fail_machine_disk(Some("du timed out"));
    seeded.runtime.set_disk(Some(30 * GB), Some(25 * GB));
    let ended = run(
        &seeded,
        &id,
        StepScript {
            writes: Some(5_500_000_000),
            until_stopped: true,
            ..StepScript::default()
        },
    )
    .await;
    assert_eq!(ended["state"], "over-limit", "{ended}");
    assert_eq!(ended["fault"], "host");
    assert_eq!(ended["reason"], "host-disk-full");
}

#[tokio::test]
async fn a_running_machine_counts_its_processes_and_an_idle_one_none() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/busy", "small").await;
    let idle = ok(&seeded.host, "machine-get", json!({ "id": id })).await;
    assert_eq!(idle["machine"]["processCount"], 0);
    assert_eq!(
        idle["machine"]["usage"],
        json!({ "diskGb": null, "peakMemoryGb": null, "peakAnonGb": null, "oomKills": null })
    );
    seeded.runtime.script(
        &container_name(&id),
        [StepScript {
            until_stopped: true,
            ..StepScript::default()
        }],
    );
    let started = ok(
        &seeded.host,
        "run-start",
        json!({
            "machine": id,
            "head": PASSES,
            "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none", "timeoutSeconds": 600 }],
        }),
    )
    .await;
    seeded.runtime.release_steps();
    let deadline = Instant::now() + Duration::from_secs(10);
    let busy = loop {
        let got = ok(&seeded.host, "machine-get", json!({ "id": id })).await;
        if got["machine"]["processCount"] == 1 && !got["machine"]["usage"]["diskGb"].is_null() {
            break got;
        }
        assert!(Instant::now() < deadline, "{got}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    // Measured while it runs, not only at its end.
    assert_eq!(busy["machine"]["state"], "busy");
    assert_eq!(busy["machine"]["usage"]["diskGb"], 0.0);
    ok(
        &seeded.host,
        "run-stop",
        json!({ "id": started["run"]["id"] }),
    )
    .await;
}

#[tokio::test]
async fn host_full_and_host_status_count_the_runtimes_whole_disk() {
    let seeded = seeded();
    // 385 GB of the 400 the operator gives: images and caches the host never labelled.
    seeded.runtime.set_disk(Some(400 * GB), Some(385 * GB));
    let status = ok(&seeded.host, "host-status", json!({})).await;
    assert_eq!(status["capacity"]["usedGb"], 385.0, "{status}");
    assert_eq!(status["unlisted"]["volumes"], 0);
    let refused = call(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/a" }),
    )
    .await;
    let error = refused.error.unwrap();
    assert_eq!(error.code, "HOST_FULL", "{error:?}");
    assert_eq!(error.retryable, Some(true));
    assert!(error.message.contains("disk"), "{}", error.message);

    // A data disk smaller than the operator's figure is as full as it says.
    let seeded = fixture::seed(&fixture::load("fixtures/host.json", None));
    seeded.runtime.set_disk(Some(25 * GB), Some(10 * GB));
    let refused = call(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/a" }),
    )
    .await;
    assert_eq!(refused.error.unwrap().code, "HOST_FULL");
}

/// A kind of object the runtime gave no size for (#4447) is left out of `usedGb`, which is then a
/// lower bound: `host-status` and `machine-create` say so with `DISK_PARTIAL`, and the disk check
/// still runs on what was measured.
#[tokio::test]
async fn a_kind_the_runtime_did_not_size_is_said_and_the_disk_check_still_runs() {
    let warnings =
        |result: &CommandResult<Value>| serde_json::to_value(&result.warnings).unwrap().to_string();
    let seeded = seeded();
    seeded.runtime.set_disk(Some(400 * GB), Some(10 * GB));
    seeded.runtime.leave_disk_unmeasured(&["Containers"]);
    let status = call(&seeded.host, "host-status", json!({})).await;
    assert!(status.success, "{status:?}");
    assert_eq!(status.data.as_ref().unwrap()["capacity"]["usedGb"], 10.0);
    let said = warnings(&status);
    assert!(
        said.contains("DISK_PARTIAL") && said.contains("Containers"),
        "{said}"
    );
    assert!(!said.contains("DISK_UNMEASURED"), "{said}");
    let made = call(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/a" }),
    )
    .await;
    assert!(made.success, "{made:?}");
    assert!(
        warnings(&made).contains("DISK_PARTIAL"),
        "{}",
        warnings(&made)
    );

    // What was measured is still checked, and the refusal says the free space is a bound.
    let seeded = fixture::seed(&fixture::load("fixtures/host.json", None));
    seeded.runtime.set_disk(Some(400 * GB), Some(385 * GB));
    seeded.runtime.leave_disk_unmeasured(&["Containers"]);
    let refused = call(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/a" }),
    )
    .await;
    let error = refused.error.unwrap();
    assert_eq!(error.code, "HOST_FULL");
    assert!(
        error.message.contains("at most") && error.message.contains("Containers"),
        "{}",
        error.message
    );
    let details = serde_json::to_value(&error.details).unwrap();
    assert_eq!(details["unmeasured"], json!(["Containers"]), "{details}");
}

#[tokio::test]
async fn a_destroy_trims_the_runtimes_disk_and_does_not_wait_for_it() {
    struct ReleaseTrims<'a>(&'a FakeRuntime);
    impl Drop for ReleaseTrims<'_> {
        fn drop(&mut self) {
            self.0.release_trims();
        }
    }

    let seeded = seeded();
    let first = machine(&seeded, "fix/trim", "small").await;
    let second = machine(&seeded, "fix/trim-2", "small").await;
    assert_eq!(seeded.runtime.trims(), 0);
    seeded.runtime.hold_trims();
    let _release_trims = ReleaseTrims(&seeded.runtime);
    let calls = seeded.runtime.usage_calls();
    // Both destroys must return while trims are held, proving neither waits for trim.
    tokio::time::timeout(
        Duration::from_secs(10),
        ok(&seeded.host, "machine-destroy", json!({ "id": first })),
    )
    .await
    .expect("the first destroy waited for its trim");
    assert!(
        seeded.runtime.wait_for_a_held_trim(Duration::from_secs(10)),
        "the first destroy did not start a trim"
    );
    // A second destroy while the first trim runs asks for one more after it.
    tokio::time::timeout(
        Duration::from_secs(10),
        ok(&seeded.host, "machine-destroy", json!({ "id": second })),
    )
    .await
    .expect("the second destroy waited for its trim");
    assert_eq!(seeded.runtime.trims(), 0);
    assert_eq!(seeded.runtime.max_concurrent_trims(), 1);

    // Release the first trim and verify the second starts only after it finishes.
    seeded.runtime.release_one_trim();
    assert!(
        seeded.runtime.wait_for_trims(1, Duration::from_secs(10)),
        "{} trims",
        seeded.runtime.trims()
    );
    assert!(
        seeded.runtime.wait_for_a_held_trim(Duration::from_secs(10)),
        "the second destroy did not queue another trim"
    );
    assert_eq!(seeded.runtime.trims(), 1);
    assert_eq!(seeded.runtime.max_concurrent_trims(), 1);

    // Release the second trim: one at a time, and no more than were asked for.
    seeded.runtime.release_one_trim();
    assert!(
        seeded.runtime.wait_for_trims(2, Duration::from_secs(10)),
        "{} trims",
        seeded.runtime.trims()
    );
    assert!(
        !seeded
            .runtime
            .wait_for_a_held_trim(Duration::from_millis(500)),
        "an extra trim started"
    );
    assert_eq!(seeded.runtime.trims(), 2);
    assert_eq!(seeded.runtime.max_concurrent_trims(), 1);
    // A destroy measures nothing itself.
    assert_eq!(seeded.runtime.usage_calls(), calls);
}

/// Run `steps` (labels, each played by its script) in `machine` to its end.
async fn run_steps(seeded: &Seeded, machine: &str, steps: Vec<(&str, StepScript)>) -> Value {
    let labels: Vec<Value> = steps
        .iter()
        .map(|(label, _)| json!({ "label": label, "args": ["pnpm", "verify"], "network": "none", "timeoutSeconds": 600 }))
        .collect();
    seeded.runtime.script(
        &container_name(machine),
        steps.into_iter().map(|(_, script)| script),
    );
    let started = ok(
        &seeded.host,
        "run-start",
        json!({ "machine": machine, "head": PASSES, "steps": labels }),
    )
    .await;
    seeded.runtime.release_steps();
    let waited = ok(
        &seeded.host,
        "run-wait",
        json!({ "id": started["run"]["id"], "timeoutMs": 15_000 }),
    )
    .await;
    assert_eq!(waited["waitExpired"], false, "{waited}");
    waited["run"].clone()
}

#[tokio::test]
async fn a_kill_an_earlier_step_survived_is_not_a_later_steps() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/survived", "small").await;
    // The first step's child is killed at the limit and the step passes; the second fails on
    // its own.
    let ended = run_steps(
        &seeded,
        &id,
        vec![
            (
                "install",
                StepScript {
                    oom: true,
                    code: Some(0),
                    ..StepScript::default()
                },
            ),
            (
                "validate",
                StepScript {
                    code: Some(1),
                    ..StepScript::default()
                },
            ),
        ],
    )
    .await;
    assert_eq!(ended["state"], "failed", "{ended}");
    assert_eq!(ended["failed"], "validate");
    assert!(ended.get("limit").is_none(), "{ended}");
}

#[tokio::test]
async fn a_full_disk_at_a_steps_end_is_the_hosts_only_for_a_step_that_failed() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/end", "small").await;
    // 1 GB left while the step waits; its own half gigabyte leaves less than the reserve when it
    // ends, before any measure while it ran.
    seeded.runtime.set_disk(Some(30 * GB), Some(29 * GB));
    let failed = run(
        &seeded,
        &id,
        StepScript {
            writes: Some(GB / 2),
            code: Some(1),
            ..StepScript::default()
        },
    )
    .await;
    assert_eq!(failed["state"], "over-limit", "{failed}");
    assert_eq!(failed["fault"], "host");
    assert_eq!(failed["reason"], "host-disk-full");

    let seeded = fixture::seed(&fixture::load("fixtures/host.json", None));
    let id = machine(&seeded, "fix/end", "small").await;
    seeded.runtime.set_disk(Some(30 * GB), Some(29 * GB));
    let passed = run(
        &seeded,
        &id,
        StepScript {
            writes: Some(GB / 2),
            ..StepScript::default()
        },
    )
    .await;
    assert_eq!(passed["state"], "passed", "{passed}");
}

#[tokio::test]
async fn a_machine_past_its_quota_on_a_full_disk_is_the_branchs() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/both", "small").await;
    seeded.runtime.set_disk(Some(30 * GB), Some(5 * GB));
    let ended = run(
        &seeded,
        &id,
        StepScript {
            writes: Some(25 * GB),
            until_stopped: true,
            ..StepScript::default()
        },
    )
    .await;
    assert_eq!(ended["state"], "over-limit", "{ended}");
    assert_eq!(ended["fault"], "branch", "{ended}");
}

#[tokio::test]
async fn private_downloads_counts_against_a_machines_own_disk() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/cache", "small").await;
    // An unmounted legacy shared cache volume on the host does not count against this machine.
    seeded.runtime.hold_volume(
        &loam_os_host::runtime::cache_volume_name("example-repo", crate::support::fixture::HOST_ID),
        loam_os_host::runtime::CACHE_LABEL,
        30 * GB,
    );
    let ended = run(&seeded, &id, StepScript::default()).await;
    assert_eq!(ended["state"], "passed", "{ended}");

    // The machine's own private `downloads` volume DOES count against its 20 GB disk limit.
    let downloads = loam_os_host::runtime::volume_name(&id, "downloads");
    seeded.runtime.hold_volume(&downloads, &id, 25 * GB);
    let over = run(
        &seeded,
        &id,
        StepScript {
            until_stopped: true,
            ..StepScript::default()
        },
    )
    .await;
    assert_eq!(over["state"], "over-limit", "{over}");
    assert_eq!(over["limit"], "disk", "{over}");
    assert_eq!(over["fault"], "branch", "{over}");
}

#[tokio::test]
async fn a_machine_gets_its_sizes_processors_and_memory() {
    let seeded = seeded();
    machine(&seeded, "fix/size", "small").await;
    let spec = seeded.runtime.specs().pop().unwrap();
    assert!((spec.cpus - 2.0).abs() < f64::EPSILON);
    assert!((spec.memory_gb - 4.0).abs() < f64::EPSILON);
}

#[tokio::test]
async fn a_forced_destroy_that_removes_a_held_steps_container_releases_its_run() {
    // A step's stop was refused while it ran (another workspace's id on the container), so the
    // run and its machine are held while it runs; the container is this workspace's again, and
    // an operator destroys the machine with force.
    let seeded = seeded();
    let id = machine(&seeded, "fix/forced-held", "small").await;
    let container = container_name(&id);
    seeded
        .runtime
        .label_owner(&container, Some("h-ffffffffffffffff"));
    let run = start_timed(
        &seeded,
        &id,
        StepScript {
            writes: Some(25 * GB),
            until_stopped: true,
            ..StepScript::default()
        },
        60,
    )
    .await;
    let until = Instant::now() + Duration::from_secs(10);
    while seeded.records.run(&run).unwrap().unwrap().stop_unconfirmed != Some(true) {
        assert!(
            Instant::now() < until,
            "the refused stop never held the run"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    seeded
        .runtime
        .label_owner(&container, Some(fixture::HOST_ID));
    let destroyed = ok(
        &seeded.host,
        "machine-destroy",
        json!({ "id": id, "force": true }),
    )
    .await;
    assert_eq!(destroyed["destroyed"], true, "{destroyed}");
    // The container is gone, so the hold goes with it: the run's end does not write it back
    // (#3675).
    let ended = seeded.records.run(&run).unwrap().unwrap();
    assert_eq!(
        ended.state,
        loam_os_host::records::RunState::Cancelled,
        "{ended:?}"
    );
    assert_eq!(ended.stop_unconfirmed, None, "{ended:?}");
}

#[tokio::test]
async fn a_step_whose_runtime_could_not_stop_it_at_its_timeout_holds_the_run_and_machine() {
    // The runtime's own stop of the step at its timeout fails; the supervisor's restart after it
    // takes.
    let seeded = seeded();
    let id = machine(&seeded, "fix/timeout-stop", "small").await;
    let run = start_timed(
        &seeded,
        &id,
        StepScript {
            hangs: true,
            timeout_stop_error: Some("stop timed out".to_owned()),
            ..StepScript::default()
        },
        1,
    )
    .await;
    let ended = ended(&seeded, &run).await;
    assert_eq!(ended["state"], "timed-out", "{ended}");
    // Not confirmed, so held, though the restart after it took (#3675).
    assert_eq!(ended["stop"]["code"], "STOP_UNCONFIRMED", "{ended}");
    assert!(
        ended["stop"]["message"]
            .as_str()
            .unwrap()
            .contains("stop timed out"),
        "{ended}"
    );
    assert_eq!(
        seeded.records.run(&run).unwrap().unwrap().stop_unconfirmed,
        Some(true)
    );
    let held = seeded.records.machine(&id).unwrap().unwrap();
    assert!(held.stop_pending, "the machine is not held: {held:?}");
}
