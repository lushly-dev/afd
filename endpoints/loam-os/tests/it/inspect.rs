//! `machine-inspect` (M1 step 9, #2921) against the fake runtime: what it reads from outside, that
//! it runs nothing in the machine, the busiest twenty, its refusals and its mounts.
use std::time::Duration;

use afd::CommandResult;
use loam_os_host::BUSIEST;
use loam_os_host::runtime::Process;
use serde_json::{Value, json};

use crate::support::call_as;
use crate::support::fakes::StepScript;
use crate::support::fixture::{self, Seeded};

/// The fixture's head whose validate step never ends.
const HANGS: &str = "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d";

fn seeded() -> Seeded {
    fixture::seed(&fixture::load("fixtures/host.json", None))
}

async fn call(host: &umbel::Host, name: &str, input: Value) -> CommandResult<Value> {
    call_as(host, "inspect", name, input).await
}

async fn ok(host: &umbel::Host, name: &str, input: Value) -> CommandResult<Value> {
    let result = call(host, name, input).await;
    assert!(result.success, "{name}: {result:?}");
    result
}

async fn machine(seeded: &Seeded, branch: &str) -> String {
    let data = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": branch }),
    )
    .await
    .data
    .unwrap();
    data["machine"]["id"].as_str().unwrap().to_owned()
}

/// What the step that hangs has written while it runs.
const LIVE: [&str; 2] = [
    "RUN packages/example/src/slow.test.ts",
    "still waiting on the socket",
];

/// A run of the head that hangs, let run until its validate step hangs, having written [`LIVE`].
async fn hanging(seeded: &Seeded, machine: &str) -> String {
    seeded.runtime.head(
        HANGS,
        std::collections::BTreeMap::from([(
            "validate".to_owned(),
            StepScript {
                hangs: true,
                log: LIVE.map(str::to_owned).to_vec(),
                ..StepScript::default()
            },
        )]),
        std::collections::BTreeMap::new(),
    );
    let started = ok(
        &seeded.host,
        "run-start",
        json!({
            "machine": machine,
            "head": HANGS,
            "steps": [{ "label": "validate", "args": ["pnpm", "verify", "--keep-going"], "network": "none", "timeoutSeconds": 600 }],
        }),
    )
    .await
    .data
    .unwrap();
    seeded.runtime.release_steps();
    assert!(seeded.runtime.wait_for_a_hang(Duration::from_secs(10)));
    started["run"]["id"].as_str().unwrap().to_owned()
}

#[tokio::test]
async fn it_reads_a_running_machine_from_outside_and_runs_nothing_in_it() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/slow").await;
    let run = hanging(&seeded, &id).await;
    let container = format!("loam-os-{id}");
    let before = (
        seeded.runtime.ran(),
        seeded.runtime.checkouts(&container),
        seeded.runtime.copied_in(),
        seeded.runtime.stopped(),
    );

    let result = ok(&seeded.host, "machine-inspect", json!({ "id": id })).await;
    let data = result.data.unwrap();
    assert_eq!(data["trust"], "content", "{data}");
    assert_eq!(data["machine"], id.as_str());
    assert_eq!(data["run"]["id"], run.as_str(), "{data}");
    assert_eq!(data["run"]["step"], "validate", "{data}");
    assert!(data["run"]["elapsedSeconds"].as_u64().is_some(), "{data}");
    assert_eq!(data["processesTotal"], 1, "{data}");
    assert_eq!(
        data["processes"][0]["command"], "pnpm verify --keep-going",
        "{data}"
    );
    for key in ["pid", "cpuPercent", "memoryMb", "elapsedSeconds"] {
        assert!(data["processes"][0][key].is_number(), "{key}: {data}");
    }
    let mounts: Vec<&str> = data["mounts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|mount| mount["name"].as_str().unwrap())
        .collect();
    assert_eq!(mounts, ["work", "build", "downloads"]);
    assert!(
        data["mounts"]
            .as_array()
            .unwrap()
            .iter()
            .all(|mount| mount["usedGb"].as_f64() == Some(0.0)),
        "{data}"
    );

    // One listing from outside, and nothing run, copied in or stopped in the machine.
    assert_eq!(seeded.runtime.listings(), 1);
    let after = (
        seeded.runtime.ran(),
        seeded.runtime.checkouts(&container),
        seeded.runtime.copied_in(),
        seeded.runtime.stopped(),
    );
    assert_eq!(before, after);
    // The hung step's log so far, by its label, while the run still runs.
    let log = ok(
        &seeded.host,
        "run-log",
        json!({ "id": run, "step": "validate" }),
    )
    .await
    .data
    .unwrap();
    assert_eq!(log["trust"], "content");
    assert_eq!(log["lines"], json!(LIVE), "{log}");

    // Looking changed nothing: the run still runs, and no event was projected of the look.
    let got = ok(&seeded.host, "run-get", json!({ "id": run })).await;
    assert_eq!(got.data.unwrap()["run"]["state"], "running");
    let events = ok(&seeded.host, "event-list", json!({ "consumer": "inspect" })).await;
    let commands: Vec<Value> = events.data.unwrap()["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|event| event["command"].clone())
        .collect();
    assert_eq!(commands, [json!("machine-create"), json!("run-start")]);

    ok(&seeded.host, "run-stop", json!({ "id": run })).await;
}

#[tokio::test]
async fn an_idle_machine_has_no_run_and_no_process_but_its_own() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/idle").await;
    let data = ok(&seeded.host, "machine-inspect", json!({ "id": id }))
        .await
        .data
        .unwrap();
    assert_eq!(data["run"], Value::Null, "{data}");
    assert_eq!(data["processesTotal"], 0, "{data}");
    assert_eq!(data["processes"], json!([]), "{data}");
}

#[tokio::test]
async fn it_lists_the_twenty_busiest_and_counts_them_all() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/busy").await;
    let processes: Vec<Process> = (1..=25u64)
        .map(|n| Process {
            pid: n,
            command: if n == 25 {
                "x".repeat(5000)
            } else {
                format!("worker {n}")
            },
            // 25 is the busiest; 10 and 11 tie on processor use, and 10, with more memory, is
            // first of the two.
            cpu_percent: match n {
                10 | 11 => 10.5,
                n => f64::from(u32::try_from(n).unwrap()),
            },
            memory_bytes: match n {
                10 => 900_000_000,
                11 => 800_000_000,
                n => n * 1_000_000,
            },
            elapsed_seconds: Some(n),
        })
        .collect();
    seeded
        .runtime
        .set_processes(&format!("loam-os-{id}"), processes);
    let data = ok(&seeded.host, "machine-inspect", json!({ "id": id }))
        .await
        .data
        .unwrap();
    assert_eq!(data["processesTotal"], 25);
    let listed = data["processes"].as_array().unwrap();
    assert_eq!(listed.len(), BUSIEST);
    let pids: Vec<u64> = listed.iter().map(|p| p["pid"].as_u64().unwrap()).collect();
    let wanted: Vec<u64> = (12..=25).rev().chain([10, 11, 9, 8, 7, 6]).collect();
    assert_eq!(pids, wanted);
    assert_eq!(listed[0]["memoryMb"], 25.0);
    // A command line is cut as a log line is.
    let command = listed[0]["command"].as_str().unwrap();
    assert_eq!(command.chars().count(), 2001, "{}", command.len());
    assert!(command.ends_with('…'));
}

#[tokio::test]
async fn a_look_that_finds_a_measure_older_than_the_last_change_waits_for_a_new_one() {
    // The host waits long enough for two measures, each 300 ms here (the whole disk, then the
    // volumes, 150 ms each).
    let seeded = fixture::seed_with(&fixture::load("fixtures/host.json", None), |plugin| {
        plugin.with_disk_wait(Duration::from_secs(5))
    });
    seeded
        .runtime
        .set_disk_delay(Some(Duration::from_millis(150)));
    // The create's measure begins before the machine is made, so when it ends it is older than
    // the host's last change.
    let id = machine(&seeded, "fix/remeasure").await;
    let result = ok(&seeded.host, "machine-inspect", json!({ "id": id })).await;
    let warnings = serde_json::to_value(&result.warnings).unwrap().to_string();
    assert_eq!(warnings, "null", "{warnings}");
    let data = result.data.unwrap();
    assert!(
        data["mounts"]
            .as_array()
            .unwrap()
            .iter()
            .all(|mount| mount["usedGb"] == json!(0.0)),
        "{data}"
    );
}

#[tokio::test]
async fn a_run_before_its_first_step_has_no_step_yet() {
    use loam_os_host::records::{Records, RunState};
    let seeded = seeded();
    let id = machine(&seeded, "fix/early").await;
    // A run that ended, recorded again as one still running that no supervisor holds: as a run
    // is while the host fetches and checks out, before its first step.
    let started = ok(
        &seeded.host,
        "run-start",
        json!({
            "machine": id,
            "head": "3f9a2c4e5b6d7081928374a5b6c7d8e9f0a1b2c3",
            "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none" }],
        }),
    )
    .await
    .data
    .unwrap();
    seeded.runtime.release_steps();
    let ended = ok(
        &seeded.host,
        "run-wait",
        json!({ "id": started["run"]["id"], "timeoutMs": 10_000 }),
    )
    .await
    .data
    .unwrap();
    assert_eq!(ended["run"]["state"], "passed");
    let mut early = seeded
        .records
        .run(started["run"]["id"].as_str().unwrap())
        .unwrap()
        .unwrap();
    early.id = "r-early00000".to_owned();
    early.state = RunState::Running;
    early.ended_at = None;
    seeded.records.put_run(&early).unwrap();
    let data = ok(&seeded.host, "machine-inspect", json!({ "id": id }))
        .await
        .data
        .unwrap();
    assert_eq!(
        data["run"],
        json!({ "id": "r-early00000", "step": null, "elapsedSeconds": null }),
        "{data}"
    );
}

/// A run between two steps: the first has ended, and the host is stopping what it left running
/// (the container restarts) and starting the next one's relay, which can take a while. A look
/// then finds the run in no step, not the ended one with its time still growing, and the ended
/// step's log is still read by its label.
#[tokio::test]
async fn a_run_between_two_steps_is_in_no_step() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/between").await;
    let head = "3f9a2c4e5b6d7081928374a5b6c7d8e9f0a1b2c3";
    seeded.runtime.head(
        head,
        std::collections::BTreeMap::from([(
            "install".to_owned(),
            StepScript {
                log: vec!["installed".to_owned()],
                ..StepScript::default()
            },
        )]),
        std::collections::BTreeMap::new(),
    );
    seeded.runtime.hold_stops();
    let started = ok(
        &seeded.host,
        "run-start",
        json!({
            "machine": id,
            "head": head,
            "steps": [
                { "label": "install", "args": ["pnpm", "install"], "network": "none" },
                { "label": "validate", "args": ["pnpm", "verify"], "network": "none" },
            ],
        }),
    )
    .await
    .data
    .unwrap();
    let run = started["run"]["id"].as_str().unwrap().to_owned();
    seeded.runtime.release_steps();
    assert!(seeded.runtime.wait_for_a_held_stop(Duration::from_secs(10)));

    let data = ok(&seeded.host, "machine-inspect", json!({ "id": id }))
        .await
        .data
        .unwrap();
    assert_eq!(
        data["run"],
        json!({ "id": run, "step": null, "elapsedSeconds": null }),
        "{data}"
    );
    let log = ok(
        &seeded.host,
        "run-log",
        json!({ "id": run, "step": "install" }),
    )
    .await
    .data
    .unwrap();
    assert_eq!(log["lines"], json!(["installed"]), "{log}");

    seeded.runtime.release_stops();
    let ended = ok(
        &seeded.host,
        "run-wait",
        json!({ "id": run, "timeoutMs": 10_000 }),
    )
    .await
    .data
    .unwrap();
    assert_eq!(ended["run"]["state"], "passed", "{ended}");
}

#[tokio::test]
async fn it_refuses_what_it_cannot_look_at() {
    let seeded = seeded();
    for id in ["m-nothere00", "not an id"] {
        let error = call(&seeded.host, "machine-inspect", json!({ "id": id }))
            .await
            .error
            .unwrap();
        assert_eq!(error.code, "NOT_FOUND", "{id}");
        assert!(error.suggestion.unwrap().contains("machine-list"));
    }
    // host.json's destroyed machine.
    let error = call(
        &seeded.host,
        "machine-inspect",
        json!({ "id": "m-expired" }),
    )
    .await
    .error
    .unwrap();
    assert_eq!(error.code, "MACHINE_NOT_READY");
    assert_eq!(error.details.unwrap()["state"], "destroyed");
    assert!(error.suggestion.unwrap().contains("machine-get"));
    // A broken machine.
    {
        use loam_os_host::records::{MachineState, Records};
        let broken = machine(&seeded, "fix/broken").await;
        let mut record = seeded.records.machine(&broken).unwrap().unwrap();
        record.state = MachineState::Broken;
        seeded.records.put_machine(&record).unwrap();
        let error = call(&seeded.host, "machine-inspect", json!({ "id": broken }))
            .await
            .error
            .unwrap();
        assert_eq!(error.code, "MACHINE_NOT_READY");
        assert_eq!(error.details.unwrap()["state"], "broken");
    }
    // A machine whose container the runtime no longer has.
    let gone = machine(&seeded, "fix/gone").await;
    use loam_os_host::runtime::Runtime;
    assert!(
        seeded
            .runtime
            .remove_container(&format!("loam-os-{gone}"))
            .unwrap()
    );
    let error = call(&seeded.host, "machine-inspect", json!({ "id": gone }))
        .await
        .error
        .unwrap();
    assert_eq!(error.code, "MACHINE_NOT_READY");
    let details = error.details.unwrap();
    assert_eq!(details["container"], "missing", "{details:?}");
    assert_eq!(details["state"], "ready", "{details:?}");
    assert!(error.suggestion.unwrap().contains("machine-destroy"));
    // A closed input.
    let id = machine(&seeded, "fix/x").await;
    let error = call(
        &seeded.host,
        "machine-inspect",
        json!({ "id": id, "exec": ["sh"] }),
    )
    .await
    .error
    .unwrap();
    assert_eq!(error.code, "VALIDATION_ERROR");
    // The runtime's own listing is what it reports: with no runtime, it says so and may retry.
    seeded.runtime.set_version(None);
    let error = call(&seeded.host, "machine-inspect", json!({ "id": id }))
        .await
        .error
        .unwrap();
    assert_eq!(error.code, "RUNTIME_UNAVAILABLE");
    assert_eq!(error.retryable, Some(true));
}

#[tokio::test]
async fn a_mount_with_no_measure_is_null_and_an_old_one_says_so() {
    let seeded = fixture::seed_with(&fixture::load("fixtures/host.json", None), |plugin| {
        plugin.with_disk_wait(Duration::from_millis(50))
    });
    // What the volumes hold is measured after the whole disk, and here takes longer than the
    // host waits for it.
    seeded
        .runtime
        .set_disk_delay(Some(Duration::from_millis(600)));
    let id = machine(&seeded, "fix/slow-disk").await;
    let warnings =
        |result: &CommandResult<Value>| serde_json::to_value(&result.warnings).unwrap().to_string();
    let used = |result: &CommandResult<Value>| -> Vec<Value> {
        result.data.as_ref().unwrap()["mounts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|mount| mount["usedGb"].clone())
            .collect()
    };
    let result = ok(&seeded.host, "machine-inspect", json!({ "id": id })).await;
    assert_eq!(used(&result), [Value::Null, Value::Null, Value::Null]);
    assert!(
        warnings(&result).contains("DISK_UNMEASURED"),
        "{}",
        warnings(&result)
    );
    // Once it has answered (the whole disk, then the volumes, each 600 ms here) it is used. That
    // measure began before the machine was made, so it is stale, and a new one starts; then a
    // fresh one answers with no warning.
    let mut seen: Vec<&str> = Vec::new();
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    loop {
        let result = ok(&seeded.host, "machine-inspect", json!({ "id": id })).await;
        let said = warnings(&result);
        let kind = if said.contains("DISK_UNMEASURED") {
            "unmeasured"
        } else if said.contains("DISK_STALE") {
            "stale"
        } else {
            assert_eq!(said, "null");
            "fresh"
        };
        if kind != "unmeasured" {
            assert_eq!(used(&result), [json!(0.0), json!(0.0), json!(0.0)]);
        }
        if seen.last() != Some(&kind) {
            seen.push(kind);
        }
        if kind == "fresh" {
            break;
        }
        assert!(std::time::Instant::now() < deadline, "{seen:?}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(seen, ["unmeasured", "stale", "fresh"]);
    // A change on the host since makes it stale again.
    machine(&seeded, "fix/another").await;
    let result = ok(&seeded.host, "machine-inspect", json!({ "id": id })).await;
    assert_eq!(used(&result), [json!(0.0), json!(0.0), json!(0.0)]);
    assert!(
        warnings(&result).contains("DISK_STALE"),
        "{}",
        warnings(&result)
    );
}
