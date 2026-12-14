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
            .remove_container(&format!("loam-os-{gone}"), crate::support::fixture::HOST_ID)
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
    // host waits for it: it is held until the first look has seen it unanswered, however long
    // making the machine takes on a loaded runner (#4972).
    seeded
        .runtime
        .set_disk_delay(Some(Duration::from_millis(600)));
    seeded.runtime.hold_disk();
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
    seeded.runtime.release_disk();
    // Once it has answered (the whole disk, then the volumes, each 600 ms here) it is used. That
    // measure began before the machine was made, so it is stale, and a new one starts; then a
    // fresh one answers with no warning.
    // The first look above was the unmeasured one.
    let mut seen: Vec<&str> = vec!["unmeasured"];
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

#[tokio::test(flavor = "multi_thread")]
async fn inspect_get_and_run_start_read_only_the_machines_own_runs() {
    use loam_os_host::LoamOs;
    use loam_os_host::records::{
        FileRecords, RECORD_VERSION, Records, RunRecord, RunState, StepRecord,
    };
    use loam_os_host::supervisor::supervision;
    use std::sync::Arc;

    let (_dir, root) = crate::support::workspace(crate::support::EXAMPLE);
    let records = Arc::new(FileRecords::in_state(&root.join("state")));
    let runtime = Arc::new(crate::support::fakes::FakeRuntime::reachable(
        "docker", "29.0",
    ));
    let source = Arc::new(crate::support::fakes::FakeSource::default());
    let head = "3f9a2c4e5b6d7081928374a5b6c7d8e9f0a1b2c3";
    source.branch("afd", "main", head);
    let (sup, supervisor) = supervision(Arc::new(loam_os_host::network::Proxy::default()));
    let plugin = LoamOs::default()
        .with_runtime(Arc::clone(&runtime) as Arc<dyn loam_os_host::runtime::Runtime>)
        .with_source(Arc::clone(&source) as Arc<dyn loam_os_host::source::Source>)
        .with_records(Arc::clone(&records) as Arc<dyn Records>)
        .with_supervision(sup);
    let host = Arc::new(crate::support::host(&root, plugin, None, None));

    // Seed 120 retained finished runs across 12 other machines on disk.
    for m_idx in 0..12 {
        let m_id = format!("m-other{m_idx:02}");
        for r_idx in 0..10 {
            let r = RunRecord {
                v: RECORD_VERSION,
                id: format!("r-old{m_idx:02}-{r_idx:02}"),
                machine: m_id.clone(),
                head: head.to_owned(),
                base: Some(head.to_owned()),
                tree: None,
                state: RunState::Passed,
                fault: None,
                failed: None,
                limit: None,
                usage: None,
                reason: None,
                recovered: None,
                steps: vec![StepRecord {
                    label: "validate".to_owned(),
                    args: vec!["pnpm".to_owned(), "verify".to_owned()],
                    env: None,
                    timeout_seconds: Some(600),
                    pass_line: None,
                    network: "none".to_owned(),
                    code: Some(0),
                    timed_out: None,
                    duration_ms: Some(10),
                    log_start: None,
                    log_end: None,
                    host_env: None,
                    connections: None,
                }],
                branch: Some(format!("fix/old-{m_idx}")),
                size: Some("standard".to_owned()),
                image: None,
                outputs: Vec::new(),
                log: None,
                started_at: Some("2030-02-03T10:00:00Z".to_owned()),
                ended_at: Some("2030-02-03T10:01:00Z".to_owned()),
                dispatch_id: None,
                stop_unconfirmed: None,
                stop: None,
                log_expired: None,
                base_branch_head: None,
            };
            records.put_run(&r).unwrap();
        }
    }

    // Also create a busy sibling machine on the same repository with 50 retained finished runs + 1
    // running run under policy `none`: `run-start` on another machine must read only its 1 active
    // run, not its 50 finished runs (#3247, #3240).
    let sibling = ok(
        &host,
        "machine-create",
        json!({ "repository": "afd", "for": "fix/busy-sibling" }),
    )
    .await
    .data
    .unwrap()["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    for r_idx in 0..50 {
        let r = RunRecord {
            v: RECORD_VERSION,
            id: format!("r-sib-{r_idx:02}"),
            machine: sibling.clone(),
            head: head.to_owned(),
            base: Some(head.to_owned()),
            tree: None,
            state: RunState::Passed,
            fault: None,
            failed: None,
            limit: None,
            usage: None,
            reason: None,
            recovered: None,
            steps: vec![StepRecord {
                label: "validate".to_owned(),
                args: vec!["pnpm".to_owned(), "verify".to_owned()],
                env: None,
                timeout_seconds: Some(600),
                pass_line: None,
                network: "none".to_owned(),
                code: Some(0),
                timed_out: None,
                duration_ms: Some(10),
                log_start: None,
                log_end: None,
                host_env: None,
                connections: None,
            }],
            branch: Some("fix/busy-sibling".to_owned()),
            size: Some("standard".to_owned()),
            image: None,
            outputs: Vec::new(),
            log: None,
            started_at: Some("2030-02-03T10:00:00Z".to_owned()),
            ended_at: Some("2030-02-03T10:01:00Z".to_owned()),
            dispatch_id: None,
            stop_unconfirmed: None,
            stop: None,
            log_expired: None,
            base_branch_head: None,
        };
        records.put_run(&r).unwrap();
    }
    // Seed `sibling`'s single active `Running` record directly (instead of keeping a live
    // background supervisor thread polling `FileRecords`) so record-read counts are deterministic.
    let active_sib = RunRecord {
        v: RECORD_VERSION,
        id: "r-sib-active".to_owned(),
        machine: sibling.clone(),
        head: head.to_owned(),
        base: Some(head.to_owned()),
        tree: None,
        state: RunState::Running,
        fault: None,
        failed: None,
        limit: None,
        usage: None,
        reason: None,
        recovered: None,
        steps: vec![StepRecord {
            label: "validate".to_owned(),
            args: vec!["pnpm".to_owned(), "verify".to_owned()],
            env: None,
            timeout_seconds: Some(600),
            pass_line: None,
            network: "none".to_owned(),
            code: None,
            timed_out: None,
            duration_ms: None,
            log_start: None,
            log_end: None,
            host_env: None,
            connections: None,
        }],
        branch: Some("fix/busy-sibling".to_owned()),
        size: Some("standard".to_owned()),
        image: None,
        outputs: Vec::new(),
        log: None,
        started_at: Some("2030-02-03T10:02:00Z".to_owned()),
        ended_at: None,
        dispatch_id: None,
        stop_unconfirmed: None,
        stop: None,
        log_expired: None,
        base_branch_head: None,
    };
    records.put_run(&active_sib).unwrap();
    let mut sib_machine = records.machine(&sibling).unwrap().unwrap();
    sib_machine.state = loam_os_host::records::MachineState::Busy;
    records.put_machine(&sib_machine).unwrap();

    let created = ok(
        &host,
        "machine-create",
        json!({ "repository": "afd", "for": "fix/bounded" }),
    )
    .await
    .data
    .unwrap();
    let id = created["machine"]["id"].as_str().unwrap().to_owned();

    // `machine-inspect`: 1 machine record read, 0 run record reads (bounded, far below 170).
    let before = records.record_reads();
    let inspected = ok(&host, "machine-inspect", json!({ "id": id })).await;
    let reads = records.record_reads() - before;
    assert!(inspected.success);
    assert!(reads <= 4, "machine-inspect did {reads} record reads");

    // `machine-get`: 1 machine record read, 0 run record reads.
    let before = records.record_reads();
    let got = ok(&host, "machine-get", json!({ "id": id })).await;
    let reads = records.record_reads() - before;
    assert_eq!(got.data.unwrap()["machine"]["runsTotal"], 0);
    assert!(reads <= 4, "machine-get did {reads} record reads");

    // A conflicting policy on `id` must see `sibling`'s 1 active run and reject with
    // `POLICY_CONFLICT` without scanning its 50 finished runs or the 120 other runs.
    let before = records.record_reads();
    let conflict = call(
        &host,
        "run-start",
        json!({
            "machine": id,
            "head": head,
            "steps": [{ "label": "install", "args": ["pnpm", "install"], "network": "registries" }],
        }),
    )
    .await;
    let reads = records.record_reads() - before;
    assert!(!conflict.success);
    assert_eq!(conflict.error.unwrap().code, "POLICY_CONFLICT");
    assert!(
        reads <= 6,
        "conflicting run-start did {reads} record reads (should read only sibling's 1 active run)"
    );

    // `run-start` with matching policy while `sibling` is busy with 50 retained finished runs + 1
    // running run: must read only `sibling`'s 1 active run, never scanning its 50 finished runs or
    // the 120 other runs. The supervisor starts AFTER sampling so background polling cannot perturb
    // the read count.
    let before = records.record_reads();
    let started = ok(
        &host,
        "run-start",
        json!({
            "machine": id,
            "head": head,
            "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none" }],
        }),
    )
    .await;
    let reads = records.record_reads() - before;
    assert!(started.success);
    assert!(
        reads <= 12,
        "run-start did {reads} record reads (should not scan busy sibling's 50 finished runs)"
    );
    let run_id = started.data.unwrap()["run"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let _worker = tokio::spawn({
        let host = Arc::clone(&host);
        async move { supervisor.run(&host).await }
    });
    let waited = ok(
        &host,
        "run-wait",
        json!({ "id": run_id, "timeoutMs": 10_000 }),
    )
    .await;
    assert_eq!(waited.data.unwrap()["run"]["state"], "passed");

    // After 1 run on this machine, `machine-get` reads only its 1 run (not the 170 others).
    let before = records.record_reads();
    let got = ok(&host, "machine-get", json!({ "id": id })).await;
    let reads = records.record_reads() - before;
    assert_eq!(got.data.unwrap()["machine"]["runsTotal"], 1);
    assert!(reads <= 4, "machine-get after 1 run did {reads} reads");
}
