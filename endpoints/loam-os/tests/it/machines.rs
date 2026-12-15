//! `machine-create`, `machine-get`, `machine-list` and `machine-destroy` (M1 step 3, #2915),
//! against the fake runtime: what reaches the runtime, what the records keep, every refusal, the
//! journal's policies for each, and the MCP surface the proposal's The host describes.
//!
//! Most tests seed a host from the scenarios' own `host.json` fixture (`support::fixture`), so
//! they read the same offer the scenarios do: `example-repo` on `example-image`, sizes `small`
//! and `standard`, four machines and 400 GB.
use std::sync::Arc;
use std::time::{Duration, Instant};

use afd::CommandResult;
use loam_os_host::records::{
    FileRecords, MachineRecord, MachineState, RECORD_VERSION, Records, RunRecord, RunState,
};
use loam_os_host::runtime::{cache_volume_name, container_name, machine_volumes};
use loam_os_host::{JOURNAL_POLICIES, LoamOs, MANIFEST, REQUIRED_KEEP_ALLOWED};
use serde_json::{Value, json};
use umbel::JournalPolicy;
use umbel::plugins::{Effect, JournalMode, Manifest};
use umbel::testkit::mcp::Http;

use crate::support::fakes::FakeRuntime;
use crate::support::fixture::{self, Seeded};
use crate::support::{EXAMPLE, call_as, workspace};

const IMAGE_DIGEST: &str =
    "sha256:9b2d6c4e8f0a1b3c5d7e9f0a2b4c6d8e0f1a3b5c7d9e1f2a4b6c8d0e2f4a6b8c";

fn host_fixture() -> Value {
    fixture::load("fixtures/host.json", None)
}

fn seeded() -> Seeded {
    fixture::seed(&host_fixture())
}

/// `host.json` with its `machines` replaced.
fn seeded_with(machines: Value) -> Seeded {
    let mut fixture = host_fixture();
    fixture["machines"] = machines;
    fixture::seed(&fixture)
}

async fn call(host: &umbel::Host, name: &str, input: Value) -> CommandResult<Value> {
    call_as(host, "machines", name, input).await
}

async fn ok(host: &umbel::Host, name: &str, input: Value) -> Value {
    let result = call(host, name, input).await;
    assert!(result.success, "{name}: {result:?}");
    result.data.unwrap()
}

/// The refusal's code, and that it carries a suggestion.
async fn refused(host: &umbel::Host, name: &str, input: Value) -> afd::CommandError {
    let result = call(host, name, input).await;
    assert!(!result.success, "{name} passed: {result:?}");
    let error = result.error.unwrap();
    assert!(
        error.suggestion.as_deref().is_some_and(|s| !s.is_empty()),
        "{name}: a refusal with no suggestion: {error:?}"
    );
    error
}

fn details(error: &afd::CommandError) -> Value {
    serde_json::to_value(error.details.clone().unwrap()).unwrap()
}

async fn create(host: &umbel::Host, branch: &str) -> Value {
    ok(
        host,
        "machine-create",
        json!({ "repository": "example-repo", "for": branch }),
    )
    .await
}

#[tokio::test]
async fn a_machine_is_a_labelled_container_and_volumes_with_no_credential() {
    let seeded = seeded();
    let data = create(&seeded.host, "fix/tokens").await;
    assert_eq!(data["created"], true);
    let machine = &data["machine"];
    let id = machine["id"].as_str().unwrap();
    assert!(
        regex::Regex::new("^m-[0-9a-z]{10}$").unwrap().is_match(id),
        "{id}"
    );
    assert_eq!(machine["state"], "ready");
    assert_eq!(machine["repository"], "example-repo");
    assert_eq!(machine["for"], "fix/tokens");
    assert_eq!(
        machine["image"],
        json!({ "name": "example-image", "digest": IMAGE_DIGEST })
    );
    assert_eq!(machine["size"], "standard");
    assert_eq!(
        machine["limits"],
        json!({ "cpus": 6.0, "memoryGb": 16.0, "diskGb": 60.0 })
    );
    assert_eq!(machine["network"], json!({ "default": "none" }));
    assert_eq!(machine["credentials"], json!([]));
    assert_eq!(
        machine["mounts"],
        json!([
            { "name": "work", "kind": "work", "access": "private" },
            { "name": "build", "kind": "build", "access": "private" },
            { "name": "downloads", "kind": "cache", "access": "private" },
        ])
    );
    // The fixture's clock, and its default time to live of 120 minutes.
    assert_eq!(machine["createdAt"], "2030-02-03T10:00:00Z");
    assert_eq!(machine["expiresAt"], "2030-02-03T12:00:00Z");

    // On the runtime: the container and all three private volumes carry the machine's id.
    let container = container_name(id);
    assert_eq!(seeded.runtime.machine_of(&container).as_deref(), Some(id));
    let volumes = machine_volumes(id, "example-repo", crate::support::fixture::HOST_ID);
    assert_eq!(
        seeded.runtime.machine_of(&volumes["work"]).as_deref(),
        Some(id)
    );
    assert_eq!(
        seeded.runtime.machine_of(&volumes["build"]).as_deref(),
        Some(id)
    );
    assert_eq!(
        seeded.runtime.machine_of(&volumes["downloads"]).as_deref(),
        Some(id)
    );
    // What the host asked for: the image by digest, the size's processors and memory, the
    // operator's mount paths and no user of the caller's.
    let specs = seeded.runtime.specs();
    assert_eq!(specs.len(), 1);
    let spec = &specs[0];
    assert_eq!(spec.name, container);
    assert_eq!(spec.machine, id);
    assert_eq!(spec.image, format!("example-image@{IMAGE_DIGEST}"));
    assert!((spec.cpus - 6.0).abs() < f64::EPSILON);
    assert!((spec.memory_gb - 16.0).abs() < f64::EPSILON);
    assert_eq!(spec.user, None);
    let mounts: Vec<(&str, &str)> = spec
        .mounts
        .iter()
        .map(|mount| (mount.volume.as_str(), mount.target.as_str()))
        .collect();
    assert_eq!(
        mounts,
        [
            (volumes["work"].as_str(), "/loam/work"),
            (volumes["build"].as_str(), "/loam/build"),
            (volumes["downloads"].as_str(), "/loam/downloads"),
        ]
    );

    // The record keeps what it was made with.
    let record = seeded.records.machine(id).unwrap().unwrap();
    assert_eq!(record.state, MachineState::Ready);
    assert_eq!(record.container.as_deref(), Some(container.as_str()));
    assert_eq!(record.volumes, volumes);
    assert!(record.limits.is_some());
}

#[tokio::test]
async fn asking_again_for_a_branch_returns_its_machine_and_makes_nothing() {
    let seeded = seeded();
    let first = create(&seeded.host, "fix/tokens").await;
    let again = create(&seeded.host, "fix/tokens").await;
    assert_eq!(again["created"], false);
    assert_eq!(again["machine"]["id"], first["machine"]["id"]);
    // Naming the repository's own image and size is the same request.
    let named = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/tokens", "image": "example-image", "size": "standard" }),
    )
    .await;
    assert_eq!(named["created"], false);
    assert_eq!(seeded.runtime.specs().len(), 1);
    assert_eq!(seeded.runtime.listed().containers.len(), 1);
    // Another branch is another machine.
    let other = create(&seeded.host, "fix/parser").await;
    assert_ne!(other["machine"]["id"], first["machine"]["id"]);
    // The repeats changed nothing, so the event log holds the two that made a machine (D224's
    // no-change marker).
    let events = ok(
        &seeded.host,
        "event-list",
        json!({ "consumer": "audit", "limit": 50 }),
    )
    .await;
    let creates = events["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|event| event["command"] == "machine-create")
        .count();
    assert_eq!(creates, 2, "{events}");
}

#[tokio::test]
async fn two_calls_at_once_for_one_branch_make_one_machine() {
    let seeded = seeded();
    let input = json!({ "repository": "example-repo", "for": "fix/race" });
    let (a, b) = tokio::join!(
        call(&seeded.host, "machine-create", input.clone()),
        call(&seeded.host, "machine-create", input.clone()),
    );
    let (a, b) = (a.data.unwrap(), b.data.unwrap());
    assert_eq!(a["machine"]["id"], b["machine"]["id"]);
    let created: Vec<bool> = [&a, &b]
        .iter()
        .map(|data| data["created"].as_bool().unwrap())
        .collect();
    assert_eq!(
        created.iter().filter(|made| **made).count(),
        1,
        "{created:?}"
    );
    assert_eq!(seeded.runtime.specs().len(), 1);
}

#[tokio::test]
async fn a_branch_with_a_machine_of_another_size_or_image_is_refused_and_named() {
    let seeded = seeded();
    let id = create(&seeded.host, "fix/tokens").await["machine"]["id"].clone();
    let error = refused(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/tokens", "size": "small" }),
    )
    .await;
    assert_eq!(error.code, "ALREADY_EXISTS");
    assert_eq!(details(&error)["machineId"], id);
    assert!(
        error
            .suggestion
            .as_deref()
            .unwrap()
            .contains("machine-destroy")
    );
    // A machine recorded on an earlier digest of the same image is on another image.
    let mut record = seeded
        .records
        .machine(id.as_str().unwrap())
        .unwrap()
        .unwrap();
    record.image.as_mut().unwrap().digest = format!("sha256:{}", "1".repeat(64));
    seeded.records.put_machine(&record).unwrap();
    let error = refused(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/tokens" }),
    )
    .await;
    assert_eq!(error.code, "ALREADY_EXISTS");
    assert!(error.message.contains(IMAGE_DIGEST), "{}", error.message);
}

#[tokio::test]
async fn what_the_host_does_not_offer_is_refused_with_the_offer() {
    let seeded = seeded();
    for (input, code, key, offered) in [
        (
            json!({ "repository": "other-repo", "for": "fix/x" }),
            "REPOSITORY_NOT_ALLOWED",
            "repositories",
            json!(["example-repo"]),
        ),
        (
            json!({ "repository": "example-repo", "for": "fix/x", "image": "nightly" }),
            "IMAGE_UNKNOWN",
            "images",
            json!(["example-image"]),
        ),
        (
            json!({ "repository": "example-repo", "for": "fix/x", "size": "huge" }),
            "SIZE_UNKNOWN",
            "sizes",
            json!(["small", "standard"]),
        ),
    ] {
        let error = refused(&seeded.host, "machine-create", input).await;
        assert_eq!(error.code, code);
        assert_eq!(details(&error)[key], offered, "{code}");
        assert!(
            error.suggestion.as_deref().unwrap().contains("host-status"),
            "{code}"
        );
        assert_ne!(error.retryable, Some(true), "{code}");
    }
    // A time to live past the host's most (480 minutes in the fixture).
    let error = refused(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/x", "ttlMinutes": 481 }),
    )
    .await;
    assert_eq!(error.code, "VALIDATION_ERROR");
    assert!(error.suggestion.as_deref().unwrap().contains("480"));
    let within = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/x", "ttlMinutes": 480 }),
    )
    .await;
    assert_eq!(within["machine"]["expiresAt"], "2030-02-03T18:00:00Z");
    assert_eq!(
        seeded.runtime.specs().len(),
        1,
        "no refusal reached the runtime"
    );
}

#[tokio::test]
async fn every_input_is_a_closed_object() {
    let seeded = seeded();
    for (command, input) in [
        (
            "machine-create",
            json!({ "repository": "example-repo", "for": "fix/x", "mounts": [{ "host": "/etc", "at": "/c" }] }),
        ),
        (
            "machine-create",
            json!({ "repository": "example-repo", "for": "fix/x", "env": { "GH_TOKEN": "x" } }),
        ),
        (
            "machine-create",
            json!({ "repository": "example-repo", "for": "fix/x", "privileged": true }),
        ),
        ("machine-get", json!({ "id": "m-01", "verbose": true })),
        ("machine-list", json!({ "space": "main" })),
        ("machine-destroy", json!({ "id": "m-01", "volumes": true })),
        // A branch is one name, with no whitespace or control character.
        (
            "machine-create",
            json!({ "repository": "example-repo", "for": "fix x" }),
        ),
    ] {
        let error = refused(&seeded.host, command, input.clone()).await;
        assert_eq!(error.code, "VALIDATION_ERROR", "{command} {input}");
    }
    assert!(seeded.runtime.specs().is_empty());
}

#[tokio::test]
async fn a_full_host_refuses_for_its_count_and_for_its_disk_and_says_retry() {
    // Four seats in the fixture.
    let seeded = seeded();
    for branch in ["fix/a", "fix/b", "fix/c", "fix/d"] {
        create(&seeded.host, branch).await;
    }
    let error = refused(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/e" }),
    )
    .await;
    assert_eq!(error.code, "HOST_FULL");
    assert_eq!(error.retryable, Some(true));
    assert!(error.message.contains("machines"), "{}", error.message);
    assert_eq!(
        details(&error),
        json!({ "reason": "machines", "active": 4, "max": 4 })
    );
    // A branch that has a machine still gets it back on a full host.
    assert_eq!(create(&seeded.host, "fix/a").await["created"], false);

    // 400 GB with 20 GB kept free: labelled objects holding 381 GB leave 19.
    let seeded = self::seeded();
    seeded
        .runtime
        .hold_volume("loam-os-m-old-build", "m-old", 381_000_000_000);
    let error = refused(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/e" }),
    )
    .await;
    assert_eq!(error.code, "HOST_FULL");
    assert_eq!(error.retryable, Some(true));
    assert!(error.message.contains("disk"), "{}", error.message);
    assert!(error.suggestion.as_deref().unwrap().contains("host-prune"));
    let details = details(&error);
    assert_eq!(details["reason"], "disk");
    assert_eq!(details["usedGb"], 381.0);
    assert_eq!(details["minFreeDiskGb"], 20.0);
    assert!(seeded.runtime.specs().is_empty());
}

#[tokio::test]
async fn an_unreachable_runtime_is_the_hosts_trouble_and_retryable() {
    let seeded = seeded();
    seeded.runtime.set_version(None);
    let error = refused(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/x" }),
    )
    .await;
    assert_eq!(error.code, "RUNTIME_UNAVAILABLE");
    assert_eq!(error.retryable, Some(true));
    assert!(error.suggestion.as_deref().unwrap().contains("host-status"));
    assert!(
        seeded
            .records
            .machines()
            .unwrap()
            .iter()
            .all(|m| m.id == "m-expired")
    );
}

#[tokio::test]
async fn a_create_that_fails_part_way_leaves_nothing_of_the_machine() {
    let seeded = seeded();
    seeded
        .runtime
        .fail_containers(Some("no such image: example-image"));
    let error = refused(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/x" }),
    )
    .await;
    assert_eq!(error.code, "RUNTIME_UNAVAILABLE");
    assert!(error.message.contains("no such image"), "{}", error.message);
    // All three private volumes went again on container creation failure.
    let labelled = seeded.runtime.listed();
    assert!(labelled.containers.is_empty(), "{labelled:?}");
    assert!(labelled.volumes.is_empty(), "{labelled:?}");
    assert_eq!(
        seeded.records.machines().unwrap().len(),
        1,
        "only m-expired"
    );

    // A record that cannot be written takes the machine off the runtime again.
    seeded.runtime.fail_containers(None);
    seeded.records.set_unwritable(Some("disk full"));
    let error = refused(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/x" }),
    )
    .await;
    assert_eq!(error.code, "RECORDS_UNWRITABLE");
    assert_eq!(error.retryable, Some(true));
    assert!(seeded.runtime.listed().containers.is_empty());
    seeded.records.set_unwritable(None);
    assert_eq!(create(&seeded.host, "fix/x").await["created"], true);
}

#[tokio::test]
async fn a_broken_machine_is_destroyed_and_replaced_not_returned() {
    let seeded = seeded_with(json!([{
        "id": "m-08", "repository": "example-repo", "for": "fix/tokens",
        "size": "standard", "state": "broken",
    }]));
    let data = create(&seeded.host, "fix/tokens").await;
    assert_eq!(data["created"], true);
    assert_ne!(data["machine"]["id"], "m-08");
    let old = seeded.records.machine("m-08").unwrap().unwrap();
    assert_eq!(old.state, MachineState::Destroyed);
    assert_eq!(old.destroyed_by.unwrap().kind, "test");
    assert!(
        !seeded
            .runtime
            .listed()
            .containers
            .contains(&container_name("m-08"))
    );
}

#[tokio::test]
async fn destroying_removes_the_machine_and_its_own_volumes_and_keeps_the_record() {
    let seeded = seeded();
    let id = create(&seeded.host, "fix/tokens").await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let other = create(&seeded.host, "fix/parser").await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let data = ok(
        &seeded.host,
        "machine-destroy",
        json!({ "id": id, "reason": "Validated" }),
    )
    .await;
    assert_eq!(data["destroyed"], true);
    assert_eq!(data["changed"], true);
    assert_eq!(
        data["removed"],
        json!({ "container": true, "volumes": ["work", "build", "downloads"] })
    );
    assert!(data["freedGb"].as_f64().is_some());
    let labelled = seeded.runtime.listed();
    assert_eq!(labelled.containers, [container_name(&other)]);
    // Only the other machine's three private volumes stay.
    let mut expected: Vec<String> =
        machine_volumes(&other, "example-repo", crate::support::fixture::HOST_ID)
            .into_values()
            .collect();
    expected.sort();
    assert_eq!(labelled.volumes, expected);

    let machine = ok(&seeded.host, "machine-get", json!({ "id": id })).await["machine"].clone();
    assert_eq!(machine["state"], "destroyed");
    assert_eq!(machine["mounts"], json!([]));
    assert_eq!(machine["reason"], "Validated");
    assert_eq!(
        machine["destroyedBy"],
        json!({ "kind": "test", "id": "machines" })
    );
    assert_eq!(machine["destroyedAt"], "2030-02-03T10:00:00Z");
    assert_eq!(machine["credentials"], json!([]));

    let again = ok(&seeded.host, "machine-destroy", json!({ "id": id })).await;
    assert_eq!(
        again,
        json!({ "destroyed": true, "changed": false, "freedGb": 0, "removed": { "container": false, "volumes": [] } })
    );
    // The record still says why, not the repeat's missing reason.
    assert_eq!(
        seeded
            .records
            .machine(&id)
            .unwrap()
            .unwrap()
            .reason
            .as_deref(),
        Some("Validated")
    );
    // A destroyed branch gets a new machine.
    let next = create(&seeded.host, "fix/tokens").await;
    assert_eq!(next["created"], true);
    assert_ne!(next["machine"]["id"], json!(id));

    let error = refused(&seeded.host, "machine-destroy", json!({ "id": "m-99" })).await;
    assert_eq!(error.code, "NOT_FOUND");
    assert!(
        error
            .suggestion
            .as_deref()
            .unwrap()
            .contains("machine-list")
    );
    let error = refused(&seeded.host, "machine-get", json!({ "id": "m-99" })).await;
    assert_eq!(error.code, "NOT_FOUND");
}

fn run(id: &str, machine: &str, state: RunState, started: &str) -> RunRecord {
    RunRecord {
        v: RECORD_VERSION,
        id: id.to_owned(),
        machine: machine.to_owned(),
        head: "3f9a2c4e5b6d7081928374a5b6c7d8e9f0a1b2c3".to_owned(),
        base: None,
        tree: None,
        state,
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
        started_at: Some(started.to_owned()),
        ended_at: None,
        dispatch_id: None,
        log_expired: None,
        stop_unconfirmed: None,
        stop: None,
        base_branch_head: None,
        from: None,
    }
}

#[tokio::test]
async fn a_machine_with_a_run_active_is_destroyed_only_by_force_and_its_run_ends() {
    let seeded = seeded();
    let id = create(&seeded.host, "fix/slow").await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    seeded
        .records
        .put_run(&run("r-1", &id, RunState::Running, "2030-02-03T10:00:00Z"))
        .unwrap();
    let error = refused(&seeded.host, "machine-destroy", json!({ "id": id })).await;
    assert_eq!(error.code, "RUN_ACTIVE");
    assert!(error.suggestion.as_deref().unwrap().contains("force"));
    assert_eq!(details(&error)["runs"], json!(["r-1"]));
    assert_eq!(seeded.runtime.listed().containers.len(), 1);

    let data = ok(
        &seeded.host,
        "machine-destroy",
        json!({ "id": id, "force": true, "reason": "The branch left the queue" }),
    )
    .await;
    assert_eq!(data["changed"], true);
    let ended = seeded.records.run("r-1").unwrap().unwrap();
    assert_eq!(ended.state, RunState::Cancelled);
    assert!(ended.ended_at.is_some());
}

#[tokio::test]
async fn machine_get_lists_the_last_ten_runs_and_counts_them_all() {
    let seeded = seeded();
    let id = create(&seeded.host, "fix/tokens").await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    for n in 0..12 {
        seeded
            .records
            .put_run(&run(
                &format!("r-{n:02}"),
                &id,
                RunState::Passed,
                &format!("2030-02-03T10:{n:02}:00Z"),
            ))
            .unwrap();
    }
    seeded
        .records
        .put_run(&run(
            "r-other",
            "m-other",
            RunState::Failed,
            "2030-02-03T11:00:00Z",
        ))
        .unwrap();
    let machine = ok(&seeded.host, "machine-get", json!({ "id": id })).await["machine"].clone();
    assert_eq!(machine["runsTotal"], 12);
    let ids: Vec<&str> = machine["runs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|run| run["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids.len(), 10);
    assert_eq!(ids.first(), Some(&"r-02"));
    assert_eq!(ids.last(), Some(&"r-11"));
    assert_eq!(machine["runs"][0]["state"], "passed");
}

#[tokio::test]
async fn machine_list_filters_and_pages_by_id() {
    let seeded = seeded_with(json!([
        { "id": "m-01", "repository": "example-repo", "for": "fix/a", "size": "standard", "state": "ready" },
        { "id": "m-02", "repository": "example-repo", "for": "fix/b", "size": "standard", "state": "broken" },
        { "id": "m-03", "repository": "example-repo", "for": "fix/c", "state": "destroyed" },
        { "id": "m-04", "repository": "other-repo", "for": "fix/a", "size": "small", "state": "ready" },
    ]));
    let ids = |data: &Value| -> Vec<String> {
        data["machines"]
            .as_array()
            .unwrap()
            .iter()
            .map(|machine| machine["id"].as_str().unwrap().to_owned())
            .collect()
    };
    let all = ok(&seeded.host, "machine-list", json!({})).await;
    assert_eq!(ids(&all), ["m-01", "m-02", "m-03", "m-04"]);
    assert!(all.get("nextCursor").is_none());
    let active = ok(&seeded.host, "machine-list", json!({ "state": "active" })).await;
    assert_eq!(ids(&active), ["m-01", "m-02", "m-04"]);
    let broken = ok(&seeded.host, "machine-list", json!({ "state": "broken" })).await;
    assert_eq!(ids(&broken), ["m-02"]);
    let branch = ok(&seeded.host, "machine-list", json!({ "for": "fix/a" })).await;
    assert_eq!(ids(&branch), ["m-01", "m-04"]);
    let repository = ok(
        &seeded.host,
        "machine-list",
        json!({ "repository": "example-repo", "state": "destroyed" }),
    )
    .await;
    assert_eq!(ids(&repository), ["m-03"]);
    assert_eq!(repository["machines"][0]["mounts"], json!([]));

    let first = ok(&seeded.host, "machine-list", json!({ "limit": 3 })).await;
    assert_eq!(ids(&first), ["m-01", "m-02", "m-03"]);
    assert_eq!(first["nextCursor"], "m-03");
    let rest = ok(
        &seeded.host,
        "machine-list",
        json!({ "limit": 3, "cursor": "m-03" }),
    )
    .await;
    assert_eq!(ids(&rest), ["m-04"]);
    assert!(rest.get("nextCursor").is_none());
}

#[tokio::test]
async fn records_that_cannot_be_read_refuse_with_a_retry() {
    let seeded = seeded();
    seeded.records.set_unreadable(Some("permission denied"));
    for (command, input) in [
        (
            "machine-create",
            json!({ "repository": "example-repo", "for": "fix/x" }),
        ),
        ("machine-get", json!({ "id": "m-expired" })),
        ("machine-list", json!({})),
        ("machine-destroy", json!({ "id": "m-expired" })),
    ] {
        let error = refused(&seeded.host, command, input).await;
        assert_eq!(error.code, "RECORDS_UNREADABLE", "{command}");
        assert_eq!(error.retryable, Some(true), "{command}");
    }
}

#[tokio::test]
async fn a_create_writes_its_intent_first_and_a_journal_that_is_down_refuses_it() {
    let seeded = seeded();
    let id = create(&seeded.host, "fix/tokens").await["machine"]["id"].clone();
    // The intent keeps none of the caller's text (D224, digest mode): no branch (#3166) and no
    // name the host might refuse.
    let ahead = seeded.storage.ahead();
    let intent = ahead
        .iter()
        .find(|record| record["kind"] == "intent")
        .unwrap_or_else(|| panic!("no intent in {ahead:?}"));
    assert_eq!(intent["command"], "machine-create", "{intent}");
    // With no time to live given, it keeps no input at all.
    assert_eq!(intent.get("input"), None, "{intent}");
    let text = intent.to_string();
    assert!(
        !text.contains("example-repo") && !text.contains("fix/tokens"),
        "{intent}"
    );

    seeded.storage.set_down(Some("disk full"));
    let error = refused(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/parser" }),
    )
    .await;
    assert_eq!(error.code, "JOURNAL_UNAVAILABLE");
    assert_eq!(error.retryable, Some(true));
    assert!(error.suggestion.as_deref().unwrap().contains("host-status"));
    assert_eq!(seeded.runtime.specs().len(), 1, "the handler never ran");

    // A destroy is carried out, and its entry held.
    let data = ok(&seeded.host, "machine-destroy", json!({ "id": id })).await;
    assert_eq!(data["changed"], true);
    let status = ok(&seeded.host, "host-status", json!({})).await;
    assert_eq!(status["journal"]["writable"], false);
    assert_eq!(status["journal"]["pending"], 1, "{}", status["journal"]);
    // Reads still answer.
    ok(&seeded.host, "machine-list", json!({})).await;
}

#[test]
fn each_command_has_its_policy_and_a_required_intent_keeps_no_secret() {
    let policy = |name: &str| {
        JOURNAL_POLICIES
            .iter()
            .find(|(command, _)| *command == name)
            .map(|(_, policy)| *policy)
    };
    assert_eq!(policy("machine-create"), Some(JournalPolicy::Required));
    assert_eq!(policy("checkpoint-create"), Some(JournalPolicy::Required));
    assert_eq!(policy("machine-destroy"), Some(JournalPolicy::Buffered));
    assert_eq!(policy("machine-get"), Some(JournalPolicy::Droppable));
    assert_eq!(policy("machine-list"), Some(JournalPolicy::Droppable));
    assert_eq!(policy("host-status"), Some(JournalPolicy::Droppable));

    let manifest = Manifest::parse(MANIFEST, "manifests/compiled.toml").unwrap();
    for command in &manifest.commands {
        let name = command.name.as_str();
        if policy(name) == Some(JournalPolicy::Required) {
            let journal = command.journal.as_ref().unwrap_or_else(|| {
                panic!("{name}: a required command keeps its intent's keys in digest mode")
            });
            assert_eq!(journal.mode, JournalMode::Digest, "{name}");
            for key in &journal.keep {
                assert!(
                    REQUIRED_KEEP_ALLOWED.contains(&key.as_str()),
                    "{name} keeps `{key}`, which is not known to hold no secret"
                );
            }
        }
        // What changes something on the runtime says so (D42's `external`), so the doctor and
        // plugin-show list it; a read stays `inspect`.
        let changes_the_runtime = matches!(
            name,
            "machine-create"
                | "machine-destroy"
                | "run-start"
                | "run-stop"
                | "host-prune"
                | "host-recover"
                | "checkpoint-create"
        );
        assert_eq!(
            command.effects.contains(&Effect::External),
            changes_the_runtime,
            "{name}: {:?}",
            command.effects
        );
    }
}

/// The text of a `tools/call` result's first content item, as JSON.
fn tool_result(reply: &Value) -> Value {
    let text = reply["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or_else(|| panic!("{reply}"));
    serde_json::from_str(text).unwrap()
}

#[tokio::test]
async fn mcp_lists_the_ordinary_path_and_leaves_the_rest_to_discovery() {
    let (_dir, root) = workspace(EXAMPLE);
    let runtime = Arc::new(FakeRuntime::reachable("fake", "29.9.3"));
    let host = crate::support::host(&root, LoamOs::default().with_runtime(runtime), None, None);
    let http = Http::new(&host);
    let tools = http.modern("tools/list", json!({})).await;
    let mut ours: Vec<&str> = tools["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .filter(|name| {
            ["host-", "machine-", "run-", "checkpoint-"]
                .iter()
                .any(|p| name.starts_with(p))
        })
        .collect();
    ours.sort_unstable();
    // The proposal's eight; run-log, machine-list and host-prune are left to discovery, and
    // run-settle is on no surface.
    assert_eq!(
        ours,
        [
            "host-status",
            "machine-create",
            "machine-destroy",
            "machine-get",
            "run-get",
            "run-start",
            "run-stop",
            "run-wait",
        ]
    );
    let destroy = tools["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|tool| tool["name"] == "machine-destroy")
        .unwrap();
    assert_eq!(destroy["annotations"]["destructiveHint"], true, "{destroy}");

    let discovered = tool_result(
        &http
            .modern(
                "tools/call",
                json!({ "name": "afd-discover", "arguments": { "limit": 200 } }),
            )
            .await,
    );
    let text = discovered.to_string();
    for name in [
        "machine-list",
        "machine-create",
        "host-status",
        "host-prune",
    ] {
        assert!(
            text.contains(&format!("\"{name}\"")),
            "{name} not discovered: {text}"
        );
    }

    // The server's instructions carry what the descriptions cannot: the order of calls, a
    // policy on every step, the final states, and that `for` is a branch.
    let discover = http.modern("server/discover", json!({})).await;
    let instructions = discover["result"]["instructions"].as_str().unwrap();
    for phrase in [
        "Call host-status first",
        "for, which is the branch",
        "names its network policy",
        "passed, failed, timed-out, over-limit, cancelled or lost",
        "created: false",
    ] {
        assert!(instructions.contains(phrase), "{phrase}: {instructions}");
    }
}

#[tokio::test]
async fn machines_are_kept_in_the_workspace_and_outlive_the_host() {
    let (_dir, root) = workspace(EXAMPLE);
    let runtime = Arc::new(FakeRuntime::reachable("fake", "29.9.3"));
    let plugin = LoamOs::default().with_runtime(runtime.clone());
    let host = crate::support::host(&root, plugin.clone(), None, None);
    let data = ok(
        &host,
        "machine-create",
        json!({ "repository": "afd", "for": "fix/tokens" }),
    )
    .await;
    let id = data["machine"]["id"].as_str().unwrap().to_owned();
    // The example's own mounts and size.
    assert_eq!(data["machine"]["size"], "lane");
    drop(host);

    let records = FileRecords::in_state(&root.join("state"));
    let record: MachineRecord = records.machine(&id).unwrap().unwrap();
    assert_eq!(record.branch, "fix/tokens");
    let host = crate::support::host(&root, plugin, None, None);
    let again = ok(
        &host,
        "machine-create",
        json!({ "repository": "afd", "for": "fix/tokens" }),
    )
    .await;
    assert_eq!(again["created"], false);
    assert_eq!(again["machine"]["id"], json!(id));
    let status = ok(&host, "host-status", json!({})).await;
    assert_eq!(status["capacity"]["machines"]["active"], 1);
    // The machine's objects and the shared cache are all accounted for.
    assert_eq!(status["unlisted"]["volumes"], 0, "{}", status["unlisted"]);
    assert_eq!(status["unlisted"]["containers"], 0);
    assert!(
        runtime
            .listed()
            .volumes
            .contains(&record.volumes["downloads"])
    );
}

/// Releases any held disk probes when dropped, so a failing test never leaves a probe thread hung.
struct ReleaseDisk(Arc<FakeRuntime>);

impl Drop for ReleaseDisk {
    fn drop(&mut self) {
        self.0.release_disk_usage();
        self.0.release_disk();
    }
}

#[tokio::test]
async fn a_slow_disk_measure_never_holds_a_call_past_its_wait() {
    let wait = Duration::from_millis(20);
    // Strictly below Umbel's 25 s compiled-call deadline so a real wait on a held probe hits this
    // timeout first instead of returning `OUTCOME_UNKNOWN`, while giving loaded runners headroom.
    let bounded = Duration::from_secs(20);
    // A cold `system df` took 23.5 s on the Windows machine, and a compiled call's deadline is 25 s.
    let seeded = fixture::seed_with(&host_fixture(), |plugin| plugin.with_disk_wait(wait));
    // Hold both parts of the probe rather than sleeping a fixed duration, so runner load cannot
    // look like a wait on the probe while a real wait on the probe fails at `bounded` (#5181).
    seeded.runtime.hold_disk_usage();
    seeded.runtime.hold_disk();
    let _release = ReleaseDisk(Arc::clone(&seeded.runtime));
    // 381 of the fixture's 400 GB, which leaves less than its 20 GB minimum.
    seeded
        .runtime
        .hold_volume("loam-os-m-old-build", "m-old", 381_000_000_000);
    let started = Instant::now();
    let result = tokio::time::timeout(
        bounded,
        call(
            &seeded.host,
            "machine-create",
            json!({ "repository": "example-repo", "for": "fix/a" }),
        ),
    )
    .await
    .expect("machine-create did not return within the bounded wait while the disk probe was held");
    assert!(
        started.elapsed() >= wait,
        "machine-create returned after {:?}, before its {:?} disk wait",
        started.elapsed(),
        wait
    );
    assert_eq!(
        seeded.runtime.usage_completed(),
        0,
        "whole-disk probe finished before release"
    );
    assert!(
        tokio::task::spawn_blocking({
            let runtime = Arc::clone(&seeded.runtime);
            move || runtime.wait_for_held_disk_usage(bounded)
        })
        .await
        .unwrap(),
        "whole-disk probe never reached the hold barrier"
    );
    // Made without the disk check, and it says so.
    assert!(result.success, "{result:?}");
    let warnings = serde_json::to_value(&result.warnings).unwrap().to_string();
    assert!(warnings.contains("DISK_UNMEASURED"), "{warnings}");

    // The measure went on, and once its whole-disk part publishes, the next call uses it even
    // while the labelled part is still blocked in flight.
    seeded.runtime.release_disk_usage();
    assert!(
        tokio::task::spawn_blocking({
            let runtime = Arc::clone(&seeded.runtime);
            move || runtime.wait_for_held_disk(bounded)
        })
        .await
        .unwrap(),
        "labelled disk probe never reached the hold barrier"
    );
    let started = Instant::now();
    let error = tokio::time::timeout(
        bounded,
        refused(
            &seeded.host,
            "machine-create",
            json!({ "repository": "example-repo", "for": "fix/b" }),
        ),
    )
    .await
    .expect("second machine-create did not return within the bounded wait while the labelled probe was held");
    assert!(
        started.elapsed() >= wait,
        "second machine-create returned after {:?}, before its {:?} disk wait",
        started.elapsed(),
        wait
    );
    assert_eq!(
        seeded.runtime.disk_completed(),
        0,
        "labelled disk probe finished before release"
    );
    assert_eq!(error.code, "HOST_FULL");
    let details = details(&error);
    assert_eq!(details["reason"], "disk");
    assert_eq!(details["measureStale"], true, "{details}");

    // A repeat is answered without a measure, and a destroy never takes one: once the first
    // measure has ended in full, so the destroy could start one if it asked.
    seeded.runtime.release_disk();
    assert!(
        tokio::task::spawn_blocking({
            let runtime = Arc::clone(&seeded.runtime);
            move || runtime.wait_for_disk_completed(1, bounded)
        })
        .await
        .unwrap(),
        "labelled disk probe did not finish after release"
    );
    // `FakeRuntime::disk` increments `disk_completed` just before returning, and `DiskGauge::start`
    // clears `measuring` immediately afterward under an uncontended mutex (no I/O); allow a brief
    // settle window without adding a test-only hook to `src/disk.rs`.
    tokio::time::sleep(Duration::from_millis(200)).await;
    let calls = (seeded.runtime.disk_calls(), seeded.runtime.usage_calls());
    assert_eq!(calls, (1, 1));
    let again = create(&seeded.host, "fix/a").await;
    assert_eq!(again["created"], false);
    let id = again["machine"]["id"].clone();
    let destroyed = ok(&seeded.host, "machine-destroy", json!({ "id": id })).await;
    assert_eq!(destroyed["changed"], true);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        (seeded.runtime.disk_calls(), seeded.runtime.usage_calls()),
        calls
    );
}

#[tokio::test]
async fn an_id_no_record_can_have_is_not_found_on_the_workspaces_records() {
    let (_dir, root) = workspace(EXAMPLE);
    let runtime = Arc::new(FakeRuntime::reachable("fake", "29.9.3"));
    let host = crate::support::host(&root, LoamOs::default().with_runtime(runtime), None, None);
    for id in ["-a", "../m-01", "M-01", "m01", "con"] {
        for command in ["machine-get", "machine-destroy"] {
            let error = refused(&host, command, json!({ "id": id })).await;
            assert_eq!(error.code, "NOT_FOUND", "{command} {id}");
        }
    }
}

#[tokio::test]
async fn a_forced_destroy_that_cannot_write_finishes_when_called_again() {
    let seeded = seeded();
    let id = create(&seeded.host, "fix/slow").await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    seeded
        .records
        .put_run(&run("r-1", &id, RunState::Running, "2030-02-03T10:00:00Z"))
        .unwrap();
    // Only the run's write fails, so an order that recorded the machine first would leave it
    // destroyed with its run still running.
    seeded.records.set_runs_unwritable(Some("disk full"));
    let error = refused(
        &seeded.host,
        "machine-destroy",
        json!({ "id": id, "force": true }),
    )
    .await;
    assert_eq!(error.code, "RECORDS_UNWRITABLE");
    assert_eq!(error.retryable, Some(true));
    // The container went; the records still say active, so a repeat is not a no-op.
    assert!(seeded.runtime.listed().containers.is_empty());
    assert_eq!(
        seeded.records.machine(&id).unwrap().unwrap().state,
        MachineState::Ready
    );
    assert_eq!(
        seeded.records.run("r-1").unwrap().unwrap().state,
        RunState::Running
    );

    seeded.records.set_runs_unwritable(None);
    let data = ok(
        &seeded.host,
        "machine-destroy",
        json!({ "id": id, "force": true }),
    )
    .await;
    assert_eq!(data["changed"], true);
    assert_eq!(
        data["removed"],
        json!({ "container": false, "volumes": [] })
    );
    assert_eq!(
        seeded.records.run("r-1").unwrap().unwrap().state,
        RunState::Cancelled
    );
    assert_eq!(
        seeded.records.machine(&id).unwrap().unwrap().state,
        MachineState::Destroyed
    );
}

#[tokio::test]
async fn destroying_the_last_machine_leaves_nothing_and_a_legacy_cache_is_unlisted() {
    let seeded = seeded();
    let id = create(&seeded.host, "fix/tokens").await["machine"]["id"].clone();
    ok(&seeded.host, "machine-destroy", json!({ "id": id })).await;
    let labelled = seeded.runtime.listed();
    assert!(labelled.containers.is_empty());
    assert!(labelled.volumes.is_empty(), "{labelled:?}");
    let status = ok(&seeded.host, "host-status", json!({})).await;
    assert_eq!(status["capacity"]["machines"]["active"], 0);
    assert_eq!(
        status["unlisted"],
        json!({ "containers": 0, "volumes": 0, "error": null })
    );
    // A leftover legacy shared cache volume is now unlisted (prunable by `host-prune`), and a
    // container taking that name is also unlisted.
    let legacy = cache_volume_name("example-repo", crate::support::fixture::HOST_ID);
    seeded
        .runtime
        .hold_volume(&legacy, loam_os_host::runtime::CACHE_LABEL, 0);
    seeded.runtime.hold_container(&legacy, "unknown", 0);
    let status = ok(&seeded.host, "host-status", json!({})).await;
    assert_eq!(status["unlisted"]["containers"], 1);
    assert_eq!(status["unlisted"]["volumes"], 1);
}

#[tokio::test]
async fn an_image_not_pinned_by_digest_runs_nothing() {
    let mut fixture = host_fixture();
    fixture["images"][0]["digest"] = json!("latest");
    let seeded = fixture::seed(&fixture);
    let error = refused(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/x" }),
    )
    .await;
    assert_eq!(error.code, "HOST_CONFIG_INVALID");
    assert!(
        error.message.contains("not pinned by digest"),
        "{}",
        error.message
    );
    assert!(
        error
            .suggestion
            .as_deref()
            .unwrap()
            .contains("workspace-doctor")
    );
    assert!(seeded.runtime.specs().is_empty());
}

#[tokio::test]
async fn the_operators_user_and_mount_paths_reach_the_container() {
    let config = EXAMPLE
        .replace("work = \"/loam/work\"", "work = \"/srv/checkout\"")
        .replace("build = \"/loam/build\"", "build = \"/srv/out\"")
        + "\n[plugins.loamos.config.machine]\nuser = \"1000:1000\"\n";
    let (_dir, root) = workspace(&config);
    let runtime = Arc::new(FakeRuntime::reachable("fake", "29.9.3"));
    let host = crate::support::host(
        &root,
        LoamOs::default().with_runtime(runtime.clone()),
        None,
        None,
    );
    ok(
        &host,
        "machine-create",
        json!({ "repository": "afd", "for": "fix/tokens" }),
    )
    .await;
    let spec = runtime.specs().pop().unwrap();
    assert_eq!(spec.user.as_deref(), Some("1000:1000"));
    let targets: Vec<&str> = spec
        .mounts
        .iter()
        .map(|mount| mount.target.as_str())
        .collect();
    assert_eq!(targets, ["/srv/checkout", "/srv/out", "/loam/downloads"]);
}

#[tokio::test]
async fn a_create_that_cannot_clean_up_names_what_it_left() {
    let seeded = seeded();
    seeded
        .runtime
        .fail_containers(Some("no such image: example-image"));
    seeded.runtime.fail_removals(Some("device busy"));
    let result = call(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/x" }),
    )
    .await;
    assert!(!result.success);
    assert_eq!(result.error.as_ref().unwrap().code, "RUNTIME_UNAVAILABLE");
    let warnings = serde_json::to_value(&result.warnings).unwrap().to_string();
    assert!(warnings.contains("MACHINE_LEFT_ON_RUNTIME"), "{warnings}");
    let left = seeded.runtime.listed().volumes;
    let work = left
        .iter()
        .find(|name| name.ends_with("-work"))
        .unwrap_or_else(|| panic!("{left:?}"));
    assert!(warnings.contains(work.as_str()), "{warnings}");

    // A record that cannot be written, with nothing removable, says what is left.
    let seeded = self::seeded();
    seeded.records.set_unwritable(Some("disk full"));
    seeded.runtime.fail_removals(Some("device busy"));
    let error = refused(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/x" }),
    )
    .await;
    assert_eq!(error.code, "RECORDS_UNWRITABLE");
    assert!(
        error.message.contains("could not be removed again"),
        "{}",
        error.message
    );
    assert!(error.message.contains("loam-os-m-"), "{}", error.message);
}

#[tokio::test]
async fn a_minimum_of_no_free_disk_still_refuses_a_disk_used_past_its_size() {
    let mut fixture = host_fixture();
    fixture["minFreeDiskGb"] = json!(0);
    let seeded = fixture::seed(&fixture);
    seeded
        .runtime
        .hold_volume("loam-os-m-old-build", "m-old", 410_000_000_000);
    let error = refused(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "fix/x" }),
    )
    .await;
    assert_eq!(error.code, "HOST_FULL");
    assert_eq!(details(&error)["freeGb"], 0.0);
}

#[tokio::test]
async fn image_override_with_current_checkpoint_matches_checkpoint_list_and_refuses_stale() {
    use loam_os_host::records::{CheckpointRecord, CheckpointState, ImageRecord};
    use loam_os_host::runtime::checkpoint_volumes;

    const OLD_DIGEST: &str =
        "sha256:1a2b3c4d1a2b3c4d1a2b3c4d1a2b3c4d1a2b3c4d1a2b3c4d1a2b3c4d1a2b3c4d";
    let mut fx = fixture::load("fixtures/warm.json", Some("host.json"));
    fx["images"].as_array_mut().unwrap().push(json!({
        "name": "alt-image",
        "reference": format!("example-image@{OLD_DIGEST}"),
        "digest": OLD_DIGEST,
        "toolchain": {}
    }));
    fx["machines"] = json!([]);
    fx["runs"] = json!([]);
    fx["checkpointList"] = json!([]);
    let seeded = fixture::seed(&fx);
    for (id, digest, created_at) in [
        ("c-pinned", IMAGE_DIGEST, "2030-02-03T09:00:00Z"),
        ("c-alt", OLD_DIGEST, "2030-02-03T09:30:00Z"),
    ] {
        let volumes = checkpoint_volumes(id);
        for vol in volumes.values() {
            seeded.runtime.hold_volume(vol, id, 0);
        }
        seeded
            .records
            .put_checkpoint(&CheckpointRecord {
                v: RECORD_VERSION,
                id: id.to_owned(),
                repository: "example-repo".to_owned(),
                head: "1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e".to_owned(),
                base: "1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e".to_owned(),
                image: ImageRecord {
                    name: "example-image".to_owned(),
                    digest: digest.to_owned(),
                },
                digest: Some(format!("sha256:{}", "c".repeat(64))),
                size_bytes: Some(0),
                mount_bytes: Default::default(),
                volumes,
                machine: Some("m-main".to_owned()),
                run: Some("r-30".to_owned()),
                dispatch_id: Some(format!("d-{id}")),
                created_at: Some(created_at.to_owned()),
                state: CheckpointState::Ready,
            })
            .unwrap();
    }
    let before = seeded.runtime.listed();

    let error = refused(
        &seeded.host,
        "machine-create",
        json!({
            "repository": "example-repo",
            "for": "fix/override",
            "image": "alt-image",
            "checkpoint": "current",
        }),
    )
    .await;
    assert_eq!(error.code, "CHECKPOINT_STALE", "{error:?}");
    assert_eq!(details(&error)["checkpoint"], "c-pinned");
    assert_eq!(seeded.runtime.listed(), before);
}

#[tokio::test]
async fn repeat_machine_create_matches_image_alias_by_digest() {
    use loam_os_host::records::{CheckpointRecord, CheckpointState, ImageRecord};
    use loam_os_host::runtime::checkpoint_volumes;

    let mut fx = fixture::load("fixtures/warm.json", Some("host.json"));
    fx["images"].as_array_mut().unwrap().push(json!({
        "name": "example-image-alias",
        "reference": format!("example-image@{IMAGE_DIGEST}"),
        "digest": IMAGE_DIGEST,
        "toolchain": {}
    }));
    fx["machines"] = json!([]);
    fx["runs"] = json!([]);
    fx["checkpointList"] = json!([]);
    let seeded = fixture::seed(&fx);
    let volumes = checkpoint_volumes("c-alias");
    for vol in volumes.values() {
        seeded.runtime.hold_volume(vol, "c-alias", 0);
    }
    seeded
        .records
        .put_checkpoint(&CheckpointRecord {
            v: RECORD_VERSION,
            id: "c-alias".to_owned(),
            repository: "example-repo".to_owned(),
            head: "1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e".to_owned(),
            base: "1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e".to_owned(),
            image: ImageRecord {
                name: "example-image".to_owned(),
                digest: IMAGE_DIGEST.to_owned(),
            },
            digest: Some(format!("sha256:{}", "c".repeat(64))),
            size_bytes: Some(0),
            mount_bytes: Default::default(),
            volumes,
            machine: Some("m-main".to_owned()),
            run: Some("r-30".to_owned()),
            dispatch_id: Some("d-c-alias".to_owned()),
            created_at: Some("2030-02-03T09:00:00Z".to_owned()),
            state: CheckpointState::Ready,
        })
        .unwrap();

    let first = ok(
        &seeded.host,
        "machine-create",
        json!({
            "repository": "example-repo",
            "for": "fix/alias",
            "image": "example-image",
            "checkpoint": "c-alias",
        }),
    )
    .await;
    assert_eq!(first["created"], true);
    let id = first["machine"]["id"].as_str().unwrap().to_owned();
    let listed = seeded.runtime.listed();

    let repeat = ok(
        &seeded.host,
        "machine-create",
        json!({
            "repository": "example-repo",
            "for": "fix/alias",
            "image": "example-image-alias",
            "checkpoint": "current",
        }),
    )
    .await;
    assert_eq!(repeat["created"], false, "{repeat}");
    assert_eq!(repeat["machine"]["id"], id);
    assert_eq!(seeded.runtime.listed(), listed);
}
