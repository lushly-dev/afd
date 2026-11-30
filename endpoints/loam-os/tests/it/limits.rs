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
        json!({ "diskGb": null, "peakMemoryGb": null })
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
async fn the_shared_cache_is_not_a_machines_own_disk() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/cache", "small").await;
    // Other machines of the repository filled the cache past this machine's 20 GB.
    seeded.runtime.hold_volume(
        &loam_os_host::runtime::cache_volume_name("example-repo"),
        loam_os_host::runtime::CACHE_LABEL,
        30 * GB,
    );
    let ended = run(&seeded, &id, StepScript::default()).await;
    assert_eq!(ended["state"], "passed", "{ended}");
}

#[tokio::test]
async fn a_machine_gets_its_sizes_processors_and_memory() {
    let seeded = seeded();
    machine(&seeded, "fix/size", "small").await;
    let spec = seeded.runtime.specs().pop().unwrap();
    assert!((spec.cpus - 2.0).abs() < f64::EPSILON);
    assert!((spec.memory_gb - 4.0).abs() < f64::EPSILON);
}
