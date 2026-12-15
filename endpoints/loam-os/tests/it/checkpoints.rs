//! Checkpoint records, `checkpoint-list` (M2 step 2, #4874), `checkpoint-create` refusal table,
//! reservation through copy, idempotence, and restart recovery (M2 step 3, #4875).

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use loam_os_host::LoamOs;
use loam_os_host::reaper::Reaper;
use loam_os_host::records::{
    CheckpointRecord, CheckpointState, FromRecord, ImageRecord, MachineState, RECORD_VERSION,
    Records, RunState,
};
use loam_os_host::runtime::{Runtime, checkpoint_helper_name, checkpoint_volumes};
use serde_json::{Value, json};
use umbel::testkit::mcp::Http;

use crate::support::fakes::FakeRuntime;
use crate::support::fixture::{self, Seeded};
use crate::support::{call_as, with_config, workspace};

const PINNED_DIGEST: &str =
    "sha256:9b2d6c4e8f0a1b3c5d7e9f0a2b4c6d8e0f1a3b5c7d9e1f2a4b6c8d0e2f4a6b8c";
const OLD_DIGEST: &str = "sha256:1a2b3c4d1a2b3c4d1a2b3c4d1a2b3c4d1a2b3c4d1a2b3c4d1a2b3c4d1a2b3c4d";

fn warm_seeded() -> Seeded {
    fixture::seed(&fixture::load("fixtures/warm.json", Some("host.json")))
}

async fn ok(host: &umbel::Host, name: &str, input: Value) -> Value {
    let result = call_as(host, "checkpoints", name, input).await;
    assert!(result.success, "{name}: {result:?}");
    result.data.unwrap()
}

fn make_checkpoint(
    id: &str,
    repository: &str,
    head: &str,
    image_digest: &str,
    created_at: &str,
    state: CheckpointState,
) -> CheckpointRecord {
    CheckpointRecord {
        v: RECORD_VERSION,
        id: id.to_owned(),
        repository: repository.to_owned(),
        head: head.to_owned(),
        base: head.to_owned(),
        image: ImageRecord {
            name: "example-image".to_owned(),
            digest: image_digest.to_owned(),
        },
        digest: (state == CheckpointState::Ready).then(|| format!("sha256:{}", "e".repeat(64))),
        size_bytes: (state == CheckpointState::Ready).then_some(50_000_000_000),
        mount_bytes: Default::default(),
        volumes: checkpoint_volumes(id),
        machine: Some("m-main".to_owned()),
        run: Some("r-30".to_owned()),
        dispatch_id: Some(format!("d-{id}")),
        created_at: Some(created_at.to_owned()),
        state,
    }
}

#[tokio::test]
async fn checkpoint_list_orders_newest_first_classifies_current_and_stale_and_filters() {
    let seeded = fixture::seed(&fixture::load("fixtures/host.json", None));
    // Empty repository returns an empty list.
    let empty = ok(
        &seeded.host,
        "checkpoint-list",
        json!({ "repository": "example-repo" }),
    )
    .await;
    assert_eq!(empty["checkpoints"], json!([]));

    // Seed: an older pinned checkpoint, a newer pinned checkpoint, an even newer stale
    // checkpoint (simulating an operator rolling the pinned image back), a creating checkpoint,
    // and another repository's checkpoint.
    for cp in [
        make_checkpoint(
            "c-older",
            "example-repo",
            &"1".repeat(40),
            PINNED_DIGEST,
            "2030-02-03T08:00:00Z",
            CheckpointState::Ready,
        ),
        make_checkpoint(
            "c-pinned-newest",
            "example-repo",
            &"2".repeat(40),
            PINNED_DIGEST,
            "2030-02-03T09:00:00Z",
            CheckpointState::Ready,
        ),
        make_checkpoint(
            "c-stale-newest",
            "example-repo",
            &"3".repeat(40),
            OLD_DIGEST,
            "2030-02-03T10:00:00Z",
            CheckpointState::Ready,
        ),
        make_checkpoint(
            "c-creating",
            "example-repo",
            &"4".repeat(40),
            PINNED_DIGEST,
            "2030-02-03T11:00:00Z",
            CheckpointState::Creating,
        ),
        make_checkpoint(
            "c-other-repo",
            "other-repo",
            &"5".repeat(40),
            PINNED_DIGEST,
            "2030-02-03T12:00:00Z",
            CheckpointState::Ready,
        ),
    ] {
        seeded.records.put_checkpoint(&cp).unwrap();
    }

    let data = ok(
        &seeded.host,
        "checkpoint-list",
        json!({ "repository": "example-repo" }),
    )
    .await;
    let list = data["checkpoints"].as_array().unwrap();
    assert_eq!(list.len(), 3, "{data}");
    assert_eq!(list[0]["id"], "c-stale-newest");
    assert_eq!(list[0]["current"], false);
    assert_eq!(list[0]["stale"], true);
    assert_eq!(list[1]["id"], "c-pinned-newest");
    assert_eq!(list[1]["current"], true);
    assert_eq!(list[1]["stale"], false);
    assert_eq!(list[1]["sizeGb"], 50.0);
    assert_eq!(list[1]["machine"], "m-main");
    assert_eq!(list[1]["run"], "r-30");
    assert_eq!(list[1]["createdAt"], "2030-02-03T09:00:00Z");
    assert!(list[1].get("dispatchId").is_none());
    assert_eq!(list[2]["id"], "c-older");
    assert_eq!(list[2]["current"], false);
    assert_eq!(list[2]["stale"], false);

    // An unpinned repository image (`pinned_digest == None`) marks every ready checkpoint stale
    // and none current.
    let mut unpinned = fixture::load("fixtures/host.json", None);
    unpinned["images"][0]["digest"] = json!("unpinned");
    let unpinned_seeded = fixture::seed(&unpinned);
    unpinned_seeded
        .records
        .put_checkpoint(&make_checkpoint(
            "c-unpinned",
            "example-repo",
            &"6".repeat(40),
            PINNED_DIGEST,
            "2030-02-03T13:00:00Z",
            CheckpointState::Ready,
        ))
        .unwrap();
    let unpinned_list = ok(
        &unpinned_seeded.host,
        "checkpoint-list",
        json!({ "repository": "example-repo" }),
    )
    .await;
    let items = unpinned_list["checkpoints"].as_array().unwrap();
    assert_eq!(items.len(), 1, "{unpinned_list}");
    assert_eq!(items[0]["id"], "c-unpinned");
    assert_eq!(items[0]["current"], false);
    assert_eq!(items[0]["stale"], true);
}

#[tokio::test]
async fn checkpoint_list_refuses_unknown_repository_and_unreadable_records_and_drops_when_journal_down()
 {
    let seeded = warm_seeded();
    // Refuses unknown repository, and caller text never leaks into journal or event log.
    let refused = call_as(
        &seeded.host,
        "checkpoints",
        "checkpoint-list",
        json!({ "repository": "private-cp-repo-note" }),
    )
    .await;
    assert!(!refused.success);
    let err = refused.error.unwrap();
    assert_eq!(err.code, "REPOSITORY_NOT_ALLOWED");
    assert!(err.suggestion.unwrap().contains("host-status"));

    let journal = std::fs::read_to_string(seeded.root.join("state").join("journal.jsonl"))
        .unwrap_or_default();
    assert!(!journal.contains("private-cp-repo-note"), "{journal}");

    // Unreadable records answer retryable RECORDS_UNREADABLE.
    seeded.records.set_unreadable(Some("disk error"));
    let unreadable = call_as(
        &seeded.host,
        "checkpoints",
        "checkpoint-list",
        json!({ "repository": "example-repo" }),
    )
    .await;
    assert!(!unreadable.success);
    let err = unreadable.error.unwrap();
    assert_eq!(err.code, "RECORDS_UNREADABLE");
    assert_eq!(err.retryable, Some(true));
    seeded.records.set_unreadable(None);

    // Droppable: still answers when the journal is down, counting the dropped entry.
    seeded.storage.set_down(Some("disk full"));
    let listed = ok(
        &seeded.host,
        "checkpoint-list",
        json!({ "repository": "example-repo" }),
    )
    .await;
    assert_eq!(listed["checkpoints"].as_array().unwrap().len(), 2);
    let status = ok(&seeded.host, "host-status", json!({})).await;
    assert_eq!(status["journal"]["writable"], false);
    assert!(status["journal"]["dropped"].as_u64().unwrap() >= 1);
}

#[tokio::test]
async fn host_status_accounts_for_checkpoint_volumes_and_mcp_discovers_checkpoint_list() {
    let seeded = warm_seeded();
    let status = ok(&seeded.host, "host-status", json!({})).await;
    // The seeded checkpoints' 6 volumes (c-main, c-old × 3 mounts) are accounted for in listed.
    assert_eq!(status["unlisted"]["volumes"], 0, "{status}");
    assert_eq!(status["checkpoints"]["keep"], 3);
    assert_eq!(
        status["repositories"][0]["checkpointSteps"][1]["timeoutSeconds"],
        18000
    );
    assert_eq!(
        status["repositories"][0]["checkpointSteps"][1]["network"],
        "registries"
    );

    // An unrecorded checkpoint volume is reported as unlisted.
    seeded
        .runtime
        .hold_volume("loam-os-cp-c-orphan-work", "c-orphan", 0);
    let status = ok(&seeded.host, "host-status", json!({})).await;
    assert_eq!(status["unlisted"]["volumes"], 1, "{status}");

    // MCP discovery exposes checkpoint-list while keeping the eight first-class tools unchanged.
    let http = Http::new(&seeded.host);
    let discovered = http
        .modern(
            "tools/call",
            json!({ "name": "afd-discover", "arguments": { "limit": 200 } }),
        )
        .await;
    assert!(
        discovered.to_string().contains("\"checkpoint-list\""),
        "{discovered}"
    );
}

#[tokio::test]
async fn workspace_doctor_catches_bad_checkpoint_steps_and_path() {
    let bad_toml = with_config(
        r#"
[plugins.loamos.config.runtime]
kind = "docker"

[plugins.loamos.config.images.session]
reference = "loam-os-session@sha256:0000000000000000000000000000000000000000000000000000000000000000"

[plugins.loamos.config.sizes.lane]
cpus = 4
memory_gb = 8
disk_gb = 60

[plugins.loamos.config.policies.none]
hosts = []

[plugins.loamos.config.steps]
max_timeout_seconds = 7200

[plugins.loamos.config.checkpoints]
keep = 3
path = "/dev-work/../escape"

[plugins.loamos.config.repositories.afd]
source = "/srv/afd"
image = "session"
size = "lane"

[[plugins.loamos.config.repositories.afd.checkpoint_steps]]
label = "build"
args = ["pnpm", "verify", "--all"]
network = "registries"
timeout_seconds = 18000
"#,
    );
    let (_dir, root) = workspace(&bad_toml);
    let runtime = Arc::new(FakeRuntime::reachable("docker", "29.10.1"));
    let host = crate::support::host(
        &root,
        LoamOs::default()
            .with_runtime(runtime)
            .with_host_id(crate::support::fixture::HOST_ID),
        None,
        None,
    );
    let result = call_as(&host, "operator", "workspace-doctor", json!({})).await;
    assert!(!result.success, "{result:?}");
    let details = serde_json::to_value(result.error.unwrap().details.unwrap()).unwrap();
    let check = details["checks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == "plugins.config_checks")
        .unwrap();
    assert_eq!(check["status"], "fail", "{check}");
    let message = check["message"].as_str().unwrap();
    assert!(message.contains("POLICY_UNKNOWN"), "{message}");
    assert!(
        message.contains("CHECKPOINT_STEP_TIMEOUT_OVER_MAX"),
        "{message}"
    );
    assert!(message.contains("CHECKPOINTS_PATH_INVALID"), "{message}");
}

async fn refused(host: &umbel::Host, name: &str, input: Value) -> afd::CommandError {
    let result = call_as(host, "checkpoints", name, input).await;
    assert!(!result.success, "expected refusal from {name}: {result:?}");
    result.error.unwrap()
}

fn err_details(error: &afd::CommandError) -> Value {
    serde_json::to_value(error.details.as_ref().expect("error details")).unwrap()
}

/// Seed a fresh host from `warm.json` (which has `m-main` eligible with private mounts) and
/// optionally mutate the fixture before seeding.
fn warm_with(adjust: impl FnOnce(&mut Value)) -> Seeded {
    let mut fixture = fixture::load("fixtures/warm.json", Some("host.json"));
    adjust(&mut fixture);
    fixture::seed(&fixture)
}

#[tokio::test]
async fn checkpoint_create_stops_machine_copies_and_is_idempotent() {
    let seeded = warm_seeded();
    seeded.started().await;
    seeded
        .runtime
        .write_volume_file("loam-os-m-main-work", "dist/out.js", b"compiled");
    seeded
        .runtime
        .write_volume_file("loam-os-m-main-downloads", "uv/pkg.whl", b"wheel");

    let first = ok(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(first["created"], true, "{first}");
    let cp = &first["checkpoint"];
    let cp_id = cp["id"].as_str().unwrap().to_owned();
    assert!(cp_id.starts_with("c-"), "{cp}");
    assert_eq!(cp["repository"], "example-repo");
    assert_eq!(cp["head"], "1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e");
    assert_eq!(cp["base"], "1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e");
    assert_eq!(cp["image"]["digest"], PINNED_DIGEST);
    assert_eq!(cp["current"], true);
    assert_eq!(cp["stale"], false);
    assert_eq!(cp["machine"], "m-main");
    assert_eq!(cp["run"], "r-30");
    assert!(cp["digest"].as_str().unwrap().starts_with("sha256:"));
    assert!(cp["createdAt"].as_str().is_some());

    // Machine was stopped before copying its volumes.
    assert_eq!(seeded.runtime.halted(), vec!["loam-os-m-main"]);
    assert!(!seeded.runtime.running("loam-os-m-main").unwrap());
    assert_eq!(
        seeded.runtime.checkpoint_copies(),
        vec![(cp_id.clone(), true)]
    );
    assert_eq!(
        seeded
            .runtime
            .volume_file(&format!("loam-os-cp-{cp_id}-work"), "dist/out.js")
            .as_deref(),
        Some(b"compiled".as_slice())
    );
    assert_eq!(
        seeded
            .runtime
            .volume_file(&format!("loam-os-cp-{cp_id}-downloads"), "uv/pkg.whl")
            .as_deref(),
        Some(b"wheel".as_slice())
    );
    // Reservation is cleared and checkpoint volumes are accounted for.
    assert_eq!(
        seeded
            .records
            .machine("m-main")
            .unwrap()
            .unwrap()
            .checkpointing,
        None
    );
    let status = ok(&seeded.host, "host-status", json!({})).await;
    assert_eq!(status["unlisted"]["volumes"], 0, "{status}");
    assert_eq!(status["unlisted"]["containers"], 0, "{status}");

    // Event log recorded the checkpoint creation with `checkpoint` record id.
    let events = ok(
        &seeded.host,
        "event-list",
        json!({ "consumer": "cp-test", "limit": 50 }),
    )
    .await;
    let cp_events: Vec<&Value> = events["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["command"] == "checkpoint-create")
        .collect();
    assert_eq!(cp_events.len(), 1, "{events}");

    // Repeat is idempotent: returns the same checkpoint with `created: false`, no second copy,
    // and no second event.
    let second = ok(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(second["created"], false, "{second}");
    assert_eq!(second["checkpoint"]["id"], cp_id);
    assert_eq!(second["checkpoint"]["digest"], cp["digest"]);
    assert_eq!(second["checkpoint"]["current"], true);
    assert_eq!(seeded.runtime.checkpoint_copies().len(), 1);
    let events_after = ok(
        &seeded.host,
        "event-list",
        json!({ "consumer": "cp-test-after", "limit": 50 }),
    )
    .await;
    let cp_events_after: Vec<&Value> = events_after["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["command"] == "checkpoint-create")
        .collect();
    assert_eq!(cp_events_after.len(), 1, "{events_after}");

    // MCP discovery exposes checkpoint-create while keeping the 8 first-class tools unchanged.
    let http = Http::new(&seeded.host);
    let discovered = http
        .modern(
            "tools/call",
            json!({ "name": "afd-discover", "arguments": { "limit": 200 } }),
        )
        .await;
    assert!(
        discovered.to_string().contains("\"checkpoint-create\""),
        "{discovered}"
    );
}

#[tokio::test]
async fn checkpoint_create_refusal_table() {
    // 1. NOT_FOUND (unknown id) and schema VALIDATION_ERROR (invalid id shape).
    let seeded = warm_seeded();
    seeded.started().await;
    let err = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-missing" }),
    )
    .await;
    assert_eq!(err.code, "NOT_FOUND");
    assert!(err.suggestion.as_deref().unwrap().contains("machine-list"));
    let err = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "../bad" }),
    )
    .await;
    assert_eq!(err.code, "VALIDATION_ERROR");

    // 2. MACHINE_NOT_READY: broken and destroyed machines.
    let mut broken = seeded.records.machine("m-main").unwrap().unwrap();
    broken.state = MachineState::Broken;
    seeded.records.put_machine(&broken).unwrap();
    let err = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "MACHINE_NOT_READY");
    assert_eq!(err_details(&err)["state"], "broken");

    broken.state = MachineState::Destroyed;
    seeded.records.put_machine(&broken).unwrap();
    let err = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "MACHINE_NOT_READY");
    assert_eq!(err_details(&err)["state"], "destroyed");

    // 3. MACHINE_HELD (stop_pending and unconfirmed stop on run).
    let seeded = warm_seeded();
    seeded.started().await;
    let mut held = seeded.records.machine("m-main").unwrap().unwrap();
    held.stop_pending = true;
    seeded.records.put_machine(&held).unwrap();
    let err = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "MACHINE_HELD");
    assert!(
        err.suggestion
            .as_deref()
            .unwrap()
            .contains("machine-destroy")
    );

    held.stop_pending = false;
    seeded.records.put_machine(&held).unwrap();
    let mut unconfirmed_run = seeded.records.run("r-30").unwrap().unwrap();
    unconfirmed_run.stop_unconfirmed = Some(true);
    seeded.records.put_run(&unconfirmed_run).unwrap();
    let err = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "MACHINE_HELD");

    // 4. RUN_ACTIVE.
    let seeded = warm_seeded();
    seeded.started().await;
    let mut active_run = seeded.records.run("r-30").unwrap().unwrap();
    active_run.state = RunState::Running;
    seeded.records.put_run(&active_run).unwrap();
    let err = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "RUN_ACTIVE");
    assert_eq!(err_details(&err)["runs"], json!(["r-30"]));

    // 5. NOT_ON_BASE (branch machine).
    let err = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-branch" }),
    )
    .await;
    assert_eq!(err.code, "NOT_ON_BASE");
    assert!(err.suggestion.as_deref().unwrap().contains("base"));

    // 6. RUN_NOT_PASSED (0 runs, and failed run).
    let seeded = warm_seeded();
    seeded.started().await;
    seeded.records.remove_run("r-30").unwrap();
    let err = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "RUN_NOT_PASSED");
    assert_eq!(err_details(&err)["runs"], 0);

    let red = fixture::seed(&fixture::load("fixtures/warm-red.json", Some("host.json")));
    red.started().await;
    let err = refused(
        &red.host,
        "checkpoint-create",
        json!({ "machine": "m-red" }),
    )
    .await;
    assert_eq!(err.code, "RUN_NOT_PASSED");
    assert!(err.suggestion.as_deref().unwrap().contains("run-get"));

    // 7. RUN_NOT_CONFIGURED (multiple runs on the machine).
    let seeded = warm_seeded();
    seeded.started().await;
    let mut second_run = seeded.records.run("r-30").unwrap().unwrap();
    second_run.id = "r-30b".to_owned();
    seeded.records.put_run(&second_run).unwrap();
    let err = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "RUN_NOT_CONFIGURED");
    assert_eq!(err_details(&err)["reason"], "multiple-runs");
    assert!(err.suggestion.as_deref().unwrap().contains("host-status"));

    // 8. MACHINE_NOT_READY (`from-checkpoint`: non-cold machine made from an earlier checkpoint).
    let seeded = warm_seeded();
    seeded.started().await;
    let mut warm_machine = seeded.records.machine("m-main").unwrap().unwrap();
    warm_machine.from = Some(FromRecord {
        checkpoint: "c-main".to_owned(),
        head: "0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f".to_owned(),
    });
    seeded.records.put_machine(&warm_machine).unwrap();
    let err = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "MACHINE_NOT_READY");
    assert_eq!(err_details(&err)["reason"], "from-checkpoint");

    // 9. CHECKPOINTS_UNSUPPORTED on Podman, naming the runtime.
    let podman = warm_with(|fixture| {
        fixture["host"]["runtime"]["kind"] = json!("podman");
    });
    podman.started().await;
    let err = refused(
        &podman.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "CHECKPOINTS_UNSUPPORTED");
    assert!(
        err.message.to_ascii_lowercase().contains("podman"),
        "{err:?}"
    );
    assert!(
        err.suggestion
            .as_deref()
            .unwrap()
            .to_ascii_lowercase()
            .contains("podman")
    );

    // 10. JOURNAL_UNAVAILABLE (required policy) and no caller-text leak into journal/event log.
    let seeded = warm_seeded();
    seeded.started().await;
    seeded.storage.set_down(Some("disk full"));
    let err = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-secret-marker-999" }),
    )
    .await;
    assert_eq!(err.code, "JOURNAL_UNAVAILABLE");
    assert_eq!(err.retryable, Some(true));
    seeded.storage.set_down(None);
    let _ = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-secret-marker-999" }),
    )
    .await;
    let journal = std::fs::read_to_string(seeded.root.join("state").join("journal.jsonl"))
        .unwrap_or_default();
    let ahead = serde_json::to_string(&seeded.storage.ahead()).unwrap();
    assert!(!journal.contains("secret-marker-999"), "{journal}");
    assert!(!ahead.contains("secret-marker-999"), "{ahead}");

    // 11. RUNTIME_UNAVAILABLE & missing container cleanup.
    let seeded = warm_seeded();
    seeded.started().await;
    seeded.runtime.set_version(None);
    let err = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "RUNTIME_UNAVAILABLE");
    assert_eq!(err.retryable, Some(true));
    assert_eq!(
        seeded
            .records
            .machine("m-main")
            .unwrap()
            .unwrap()
            .checkpointing,
        None
    );

    seeded.runtime.set_version(Some("27.0"));
    seeded
        .runtime
        .remove_container("loam-os-m-main", crate::support::fixture::HOST_ID)
        .unwrap();
    let err = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "MACHINE_NOT_READY");
    assert_eq!(err_details(&err)["container"], "missing");
    let broken_now = seeded.records.machine("m-main").unwrap().unwrap();
    assert_eq!(broken_now.state, MachineState::Broken);
    assert_eq!(broken_now.checkpointing, None);
    assert_eq!(seeded.records.checkpoints().unwrap().len(), 2);

    // 11b. Container vanishes between ownership inspection and `halt` (`StopError::Restart(missing)`).
    let vanished = warm_seeded();
    vanished.started().await;
    vanished.runtime.vanish_at_the_next_stop();
    let err = refused(
        &vanished.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "MACHINE_NOT_READY");
    assert_eq!(err_details(&err)["container"], "missing");
    assert!(err.suggestion.is_some());
    let vanished_m = vanished.records.machine("m-main").unwrap().unwrap();
    assert_eq!(vanished_m.state, MachineState::Broken);
    assert_eq!(vanished_m.checkpointing, None);
    assert!(vanished.runtime.checkpoint_copies().is_empty());

    // 12. REPOSITORY_NOT_ALLOWED, RECORDS_UNREADABLE, and RECORDS_UNWRITABLE.
    let unknown_repo = warm_seeded();
    unknown_repo.started().await;
    let mut foreign_repo_m = unknown_repo.records.machine("m-main").unwrap().unwrap();
    foreign_repo_m.repository = "retired-repo".to_owned();
    unknown_repo.records.put_machine(&foreign_repo_m).unwrap();
    let err = refused(
        &unknown_repo.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "REPOSITORY_NOT_ALLOWED");
    assert!(err.suggestion.is_some());
    assert!(unknown_repo.runtime.checkpoint_copies().is_empty());

    let unreadable = warm_seeded();
    unreadable.started().await;
    unreadable
        .records
        .set_unreadable(Some("records unreadable"));
    let err = refused(
        &unreadable.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "RECORDS_UNREADABLE");
    assert_eq!(err.retryable, Some(true));
    assert!(err.suggestion.is_some());
    assert!(unreadable.runtime.checkpoint_copies().is_empty());

    let unwritable = warm_seeded();
    unwritable.started().await;
    unwritable.records.set_unwritable(Some("records disk full"));
    let err = refused(
        &unwritable.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "RECORDS_UNWRITABLE");
    assert_eq!(err.retryable, Some(true));
    assert!(err.suggestion.is_some());
    assert!(unwritable.runtime.checkpoint_copies().is_empty());
}

#[tokio::test]
async fn checkpoint_create_refuses_non_base_head_or_base_and_allows_moved_main_after_start() {
    let main_head = "1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e";
    let other_commit = "4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e";
    let newer_main = "2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f";

    // Run on `for: main` with a different head.
    let seeded = warm_seeded();
    seeded.started().await;
    let mut r = seeded.records.run("r-30").unwrap().unwrap();
    r.head = other_commit.to_owned();
    seeded.records.put_run(&r).unwrap();
    let err = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "NOT_ON_BASE");
    assert!(err.suggestion.as_deref().unwrap().contains("base"));

    // Run on `for: main` with a different base.
    r.head = main_head.to_owned();
    r.base = Some(other_commit.to_owned());
    seeded.records.put_run(&r).unwrap();
    let err = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "NOT_ON_BASE");

    // Run on `for: main` where BOTH caller head and caller base equalled an older commit, while
    // the host's own reading of `main` (`base_branch_head`) was `main_head`.
    r.head = other_commit.to_owned();
    r.base = Some(other_commit.to_owned());
    r.base_branch_head = Some(main_head.to_owned());
    seeded.records.put_run(&r).unwrap();
    let err = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "NOT_ON_BASE");

    // Missing `base_branch_head` (e.g. host had no reading of the base branch) fails closed.
    r.head = main_head.to_owned();
    r.base = Some(main_head.to_owned());
    r.base_branch_head = None;
    seeded.records.put_run(&r).unwrap();
    let err = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "NOT_ON_BASE");

    // Conversely, if `main` advances in the source AFTER the run started at `main_head`, the run's
    // own recorded `base_branch_head` still matches `head` and `base`, so checkpoint-create passes.
    r.base_branch_head = Some(main_head.to_owned());
    seeded.records.put_run(&r).unwrap();
    seeded.source.branch("example-repo", "main", newer_main);
    let created = ok(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(created["created"], true);
    assert_eq!(created["checkpoint"]["head"], main_head);
}

#[tokio::test]
async fn checkpoint_create_refuses_step_mismatches_including_env_and_pass_line() {
    // Repository with no checkpointSteps configured.
    let no_steps = warm_with(|fixture| {
        fixture["repositories"][0]
            .as_object_mut()
            .unwrap()
            .remove("checkpointSteps");
        // Avoid fixture seeding trying to expand `steps: "checkpointSteps"`.
        fixture["machines"][0]["lastRun"]["steps"] = json!([{
            "label": "validate",
            "args": ["pnpm", "test"],
            "network": "none"
        }]);
    });
    no_steps.started().await;
    let err = refused(
        &no_steps.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "RUN_NOT_CONFIGURED");
    assert_eq!(err_details(&err)["reason"], "no-checkpoint-steps");
    assert!(err.suggestion.as_deref().unwrap().contains("host-status"));

    // Configure a fixture where step 1 has a `passLine` and step 0 has no `env`.
    let seeded = warm_with(|fixture| {
        fixture["repositories"][0]["checkpointSteps"][1]["passLine"] = json!("[verify] summary");
    });
    seeded.started().await;
    let base_run = seeded.records.run("r-30").unwrap().unwrap();

    // 1. Differs ONLY in `env` (caller added an extra env variable).
    let mut with_env = base_run.clone();
    with_env.steps[0].env = Some(BTreeMap::from([("EXTRA".to_owned(), "1".to_owned())]));
    seeded.records.put_run(&with_env).unwrap();
    let err = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "RUN_NOT_CONFIGURED");
    assert_eq!(err_details(&err)["field"], "env");
    assert_eq!(err_details(&err)["step"], 0);
    assert!(err.suggestion.as_deref().unwrap().contains("host-status"));

    // 2. Differs ONLY in `passLine` (missing or changed).
    let mut no_pass_line = base_run.clone();
    no_pass_line.steps[1].pass_line = None;
    seeded.records.put_run(&no_pass_line).unwrap();
    let err = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "RUN_NOT_CONFIGURED");
    assert_eq!(err_details(&err)["field"], "passLine");
    assert_eq!(err_details(&err)["step"], 1);

    let mut wrong_pass_line = base_run.clone();
    wrong_pass_line.steps[1].pass_line = Some("[verify] other".to_owned());
    seeded.records.put_run(&wrong_pass_line).unwrap();
    let err = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "RUN_NOT_CONFIGURED");
    assert_eq!(err_details(&err)["field"], "passLine");

    // 3. Differs in `timeoutSeconds`, `network`, `args`, `label`, or step count.
    let mut wrong_timeout = base_run.clone();
    wrong_timeout.steps[0].timeout_seconds = Some(900);
    seeded.records.put_run(&wrong_timeout).unwrap();
    let err = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "RUN_NOT_CONFIGURED");
    assert_eq!(err_details(&err)["field"], "timeoutSeconds");

    let mut wrong_net = base_run.clone();
    wrong_net.steps[1].network = "none".to_owned();
    seeded.records.put_run(&wrong_net).unwrap();
    let err = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "RUN_NOT_CONFIGURED");
    assert_eq!(err_details(&err)["field"], "network");

    let mut wrong_args = base_run.clone();
    wrong_args.steps[0].args.push("--offline".to_owned());
    seeded.records.put_run(&wrong_args).unwrap();
    let err = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "RUN_NOT_CONFIGURED");
    assert_eq!(err_details(&err)["field"], "args");

    let mut fewer = base_run.clone();
    fewer.steps.pop();
    seeded.records.put_run(&fewer).unwrap();
    let err = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "RUN_NOT_CONFIGURED");
    assert_eq!(err_details(&err)["reason"], "step-count");

    // Restoring exact match succeeds.
    seeded.records.put_run(&base_run).unwrap();
    let created = ok(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(created["created"], true);
}

#[tokio::test]
async fn checkpoint_create_succeeds_for_private_machine_and_records_base_branch_head_on_run_start()
{
    // Real `machine-create` now allocates private `work`, `build`, and `downloads` volumes.
    // After running exact `checkpointSteps` on `main`'s head and passing, `checkpoint-create`
    // succeeds on the real machine.
    let seeded = warm_with(|fixture| {
        fixture["machines"] = json!([]);
        fixture["heads"]["1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e"] = json!({
            "steps": [
                { "label": "install", "code": 0, "durationMs": 100 },
                { "label": "build", "code": 0, "durationMs": 200 }
            ]
        });
    });
    seeded.started().await;
    seeded.runtime.release_steps();

    let made = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": "main" }),
    )
    .await;
    let machine_id = made["machine"]["id"].as_str().unwrap().to_owned();

    let started = ok(
        &seeded.host,
        "run-start",
        json!({
            "machine": machine_id,
            "head": "1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e",
            "steps": [
                {
                    "label": "install",
                    "args": ["pnpm", "install", "--frozen-lockfile"],
                    "timeoutSeconds": 1800,
                    "network": "registries"
                },
                {
                    "label": "build",
                    "args": ["pnpm", "verify", "--all"],
                    "timeoutSeconds": 18000,
                    "network": "registries"
                }
            ]
        }),
    )
    .await;
    let run_id = started["run"]["id"].as_str().unwrap().to_owned();
    let waited = ok(&seeded.host, "run-wait", json!({ "id": run_id })).await;
    assert_eq!(waited["run"]["state"], "passed", "{waited}");

    // Confirm `run-start` persisted the host's own reading of `main`'s head.
    let recorded_run = seeded.records.run(&run_id).unwrap().unwrap();
    assert_eq!(
        recorded_run.base_branch_head.as_deref(),
        Some("1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e")
    );

    // Real machine has private mounts, so `checkpoint-create` succeeds.
    let created = ok(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": machine_id }),
    )
    .await;
    assert_eq!(created["created"], true);

    // A legacy pre-step-4 machine mounting the retired shared `downloads` cache is still refused!
    let legacy = warm_with(|fixture| {
        fixture["machines"][0]["sharedDownloads"] = json!(true);
    });
    legacy.started().await;
    let err = refused(
        &legacy.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "MACHINE_NOT_READY");
    assert_eq!(err_details(&err)["reason"], "shared-mount");
    assert_eq!(err_details(&err)["mount"], "downloads");

    // Explicit `base` on `run-start`: even when caller passes `head == base == other_commit`,
    // the host reads `main`'s head from its own source and stores that as `base_branch_head`,
    // so `checkpoint-create` refuses with `NOT_ON_BASE`.
    let other_commit = "4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e";
    let explicit_base = warm_with(|fixture| {
        fixture["machines"] = json!([
            {
                "id": "m-explicit",
                "repository": "example-repo",
                "for": "main",
                "size": "standard",
                "createdAt": "2030-02-03T09:00:00Z",
                "expiresAt": "2030-02-03T11:00:00Z"
            }
        ]);
        fixture["runs"] = json!([]);
        fixture["heads"][other_commit] = json!({
            "steps": [
                { "label": "install", "code": 0, "durationMs": 100 },
                { "label": "build", "code": 0, "durationMs": 200 }
            ]
        });
    });
    explicit_base.started().await;
    explicit_base.runtime.release_steps();
    let started_other = ok(
        &explicit_base.host,
        "run-start",
        json!({
            "machine": "m-explicit",
            "head": other_commit,
            "base": other_commit,
            "steps": [
                {
                    "label": "install",
                    "args": ["pnpm", "install", "--frozen-lockfile"],
                    "timeoutSeconds": 1800,
                    "network": "registries"
                },
                {
                    "label": "build",
                    "args": ["pnpm", "verify", "--all"],
                    "timeoutSeconds": 18000,
                    "network": "registries"
                }
            ]
        }),
    )
    .await;
    let other_run_id = started_other["run"]["id"].as_str().unwrap().to_owned();
    let waited_other = ok(
        &explicit_base.host,
        "run-wait",
        json!({ "id": other_run_id }),
    )
    .await;
    assert_eq!(waited_other["run"]["state"], "passed", "{waited_other}");
    let recorded_other = explicit_base.records.run(&other_run_id).unwrap().unwrap();
    assert_eq!(recorded_other.head, other_commit);
    assert_eq!(recorded_other.base.as_deref(), Some(other_commit));
    assert_eq!(
        recorded_other.base_branch_head.as_deref(),
        Some("1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e")
    );
    let err = refused(
        &explicit_base.host,
        "checkpoint-create",
        json!({ "machine": "m-explicit" }),
    )
    .await;
    assert_eq!(err.code, "NOT_ON_BASE");
    assert_eq!(
        err_details(&err)["baseBranchHead"],
        "1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e"
    );

    // Also test a fake machine sharing a custom volume name with another active machine.
    let shared_fake = warm_seeded();
    shared_fake.started().await;
    let mut branch_m = shared_fake.records.machine("m-branch").unwrap().unwrap();
    let main_vol = shared_fake
        .records
        .machine("m-main")
        .unwrap()
        .unwrap()
        .volumes["downloads"]
        .clone();
    branch_m.volumes.insert("downloads".to_owned(), main_vol);
    shared_fake.records.put_machine(&branch_m).unwrap();
    let err = refused(
        &shared_fake.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "MACHINE_NOT_READY");
    assert_eq!(err_details(&err)["reason"], "shared-mount");
}

struct ReleaseCopies<'a>(&'a crate::support::fakes::FakeRuntime);

impl Drop for ReleaseCopies<'_> {
    fn drop(&mut self) {
        self.0.release_checkpoint_copies();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn checkpoint_create_reserves_machine_during_copy_and_rolls_back_on_failure_or_force_destroy()
{
    let seeded = warm_seeded();
    seeded.started().await;
    // Give m-main an expiresAt already in the past so we can test the reaper during the copy.
    let mut main_m = seeded.records.machine("m-main").unwrap().unwrap();
    main_m.expires_at = Some("2030-02-03T09:00:00Z".to_owned());
    seeded.records.put_machine(&main_m).unwrap();

    seeded.runtime.hold_checkpoint_copies();
    let _release_main = ReleaseCopies(&seeded.runtime);
    let host_for_create = Arc::clone(&seeded.host);
    let creating = tokio::spawn(async move {
        call_as(
            &host_for_create,
            "checkpoints",
            "checkpoint-create",
            json!({ "machine": "m-main" }),
        )
        .await
    });
    assert!(
        seeded
            .runtime
            .wait_for_checkpoint_copy_held(Duration::from_secs(10)),
        "checkpoint-create did not reach copy"
    );

    // Mid-copy assertions: machine is reserved, container is already stopped, and `Creating`
    // checkpoint is hidden from `checkpoint-list`.
    let mid_machine = seeded.records.machine("m-main").unwrap().unwrap();
    let cp_id = mid_machine
        .checkpointing
        .clone()
        .expect("machine reserved during copy");
    assert!(!seeded.runtime.running("loam-os-m-main").unwrap());
    assert_eq!(
        seeded.records.checkpoint(&cp_id).unwrap().unwrap().state,
        CheckpointState::Creating
    );
    let listed = ok(
        &seeded.host,
        "checkpoint-list",
        json!({ "repository": "example-repo" }),
    )
    .await;
    assert_eq!(listed["checkpoints"].as_array().unwrap().len(), 2);

    // 1. `run-start` is refused while reserved.
    let err = refused(
        &seeded.host,
        "run-start",
        json!({
            "machine": "m-main",
            "head": "1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e",
            "steps": [{ "label": "validate", "args": ["pnpm", "test"], "network": "none" }]
        }),
    )
    .await;
    assert_eq!(err.code, "CHECKPOINT_IN_PROGRESS");
    assert_eq!(err.retryable, Some(true));

    // 2. Idle `machine-destroy` (`force: false`) is refused while reserved.
    let err = refused(
        &seeded.host,
        "machine-destroy",
        json!({ "id": "m-main", "reason": "done" }),
    )
    .await;
    assert_eq!(err.code, "CHECKPOINT_IN_PROGRESS");
    assert_eq!(err.retryable, Some(true));

    // 3. Concurrent `checkpoint-create` on the same machine is refused.
    let err = refused(
        &seeded.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "CHECKPOINT_IN_PROGRESS");
    assert_eq!(err.retryable, Some(true));

    // 4. The reaper leaves the expired reserved machine alone.
    let reaper = Reaper::new(seeded.records.clone());
    let reaped = reaper.reap(&seeded.host).await;
    assert!(reaped.left.contains(&"m-main".to_owned()), "{reaped:?}");
    assert!(
        !reaped.destroyed.contains(&"m-main".to_owned()),
        "{reaped:?}"
    );

    // 5. `host-recover` triggered while this process is actively copying leaves the in-flight
    //    checkpoint and reservation untouched.
    let rec = loam_os_host::call_as_service(
        &seeded.host,
        loam_os_host::supervisor::SUPERVISOR,
        "host-recover",
        json!({ "after": "runtime" }),
    )
    .await;
    assert!(rec.success, "{rec:?}");
    assert!(seeded.records.checkpoint(&cp_id).unwrap().is_some());
    assert_eq!(
        seeded
            .records
            .machine("m-main")
            .unwrap()
            .unwrap()
            .checkpointing,
        Some(cp_id.clone())
    );

    // Release copy and confirm completion releases reservation so idle destroy now works.
    seeded.runtime.release_checkpoint_copies();
    let finished = creating.await.unwrap();
    assert!(finished.success, "{finished:?}");
    assert_eq!(finished.data.unwrap()["checkpoint"]["id"], cp_id);
    assert_eq!(
        seeded
            .records
            .machine("m-main")
            .unwrap()
            .unwrap()
            .checkpointing,
        None
    );
    let destroyed = ok(
        &seeded.host,
        "machine-destroy",
        json!({ "id": "m-main", "reason": "done" }),
    )
    .await;
    assert_eq!(destroyed["destroyed"], true);

    // Copy failure rolls back Creating record and clears reservation.
    let failed_copy = warm_seeded();
    failed_copy.started().await;
    failed_copy
        .runtime
        .fail_checkpoint_copy(Some("ENOSPC: no space left"));
    let err = refused(
        &failed_copy.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(err.code, "RUNTIME_UNAVAILABLE");
    assert_eq!(err.retryable, Some(true));
    assert_eq!(
        failed_copy
            .records
            .machine("m-main")
            .unwrap()
            .unwrap()
            .checkpointing,
        None
    );
    assert_eq!(failed_copy.records.checkpoints().unwrap().len(), 2);

    // `machine-destroy --force` during a held copy removes the copy helper container and causes
    // checkpoint-create to discard the copy.
    let forced = warm_seeded();
    forced.started().await;
    forced.runtime.hold_checkpoint_copies();
    let _release_forced = ReleaseCopies(&forced.runtime);
    let host_for_forced = Arc::clone(&forced.host);
    let creating = tokio::spawn(async move {
        call_as(
            &host_for_forced,
            "checkpoints",
            "checkpoint-create",
            json!({ "machine": "m-main" }),
        )
        .await
    });
    assert!(
        forced
            .runtime
            .wait_for_checkpoint_copy_held(Duration::from_secs(10))
    );
    let discarded_cp = forced
        .records
        .machine("m-main")
        .unwrap()
        .unwrap()
        .checkpointing
        .unwrap();
    let helper_name = checkpoint_helper_name("create", &discarded_cp);
    let destroy = ok(
        &forced.host,
        "machine-destroy",
        json!({ "id": "m-main", "force": true, "reason": "abort" }),
    )
    .await;
    assert_eq!(destroy["destroyed"], true);
    assert!(
        forced.runtime.removal_attempts(&helper_name) >= 1,
        "force destroy should attempt to remove copy helper {helper_name}"
    );
    forced.runtime.release_checkpoint_copies();
    let outcome = creating.await.unwrap();
    assert!(!outcome.success, "{outcome:?}");
    assert_eq!(outcome.error.unwrap().code, "MACHINE_NOT_READY");
    assert_eq!(forced.records.checkpoint(&discarded_cp).unwrap(), None);
    let labelled = forced.runtime.listed();
    assert!(!labelled.containers.contains(&helper_name), "{labelled:?}");
    for vol in checkpoint_volumes(&discarded_cp).values() {
        assert!(!labelled.volumes.contains(vol), "{labelled:?}");
    }

    // Even if `machine-destroy --force` fails partway on `volume rm` (e.g. a busy source volume
    // mount on Docker) AFTER removing the machine's container, it persisted cancellation first so
    // the finishing copy MUST discard the checkpoint instead of committing it as `Ready`.
    let partial_force = warm_seeded();
    partial_force.started().await;
    partial_force.runtime.hold_checkpoint_copies();
    let _release_partial = ReleaseCopies(&partial_force.runtime);
    let host_for_partial = Arc::clone(&partial_force.host);
    let creating_partial = tokio::spawn(async move {
        call_as(
            &host_for_partial,
            "checkpoints",
            "checkpoint-create",
            json!({ "machine": "m-main" }),
        )
        .await
    });
    assert!(
        partial_force
            .runtime
            .wait_for_checkpoint_copy_held(Duration::from_secs(10))
    );
    let partial_cp = partial_force
        .records
        .machine("m-main")
        .unwrap()
        .unwrap()
        .checkpointing
        .unwrap();
    partial_force
        .runtime
        .fail_removal_of("loam-os-m-main-work", Duration::ZERO);
    let destroy_err = refused(
        &partial_force.host,
        "machine-destroy",
        json!({ "id": "m-main", "force": true, "reason": "abort-busy" }),
    )
    .await;
    assert_eq!(destroy_err.code, "RUNTIME_UNAVAILABLE");
    assert_eq!(
        partial_force
            .records
            .machine("m-main")
            .unwrap()
            .unwrap()
            .checkpointing,
        None
    );
    partial_force.runtime.release_checkpoint_copies();
    let partial_outcome = creating_partial.await.unwrap();
    assert!(!partial_outcome.success, "{partial_outcome:?}");
    assert_eq!(partial_outcome.error.unwrap().code, "MACHINE_NOT_READY");
    assert_eq!(partial_force.records.checkpoint(&partial_cp).unwrap(), None);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn checkpoint_create_clears_broken_reservation_mid_copy() {
    // Machine transitions to `Broken` mid-copy (e.g. `host-recover` sees its container gone
    // while `cp_id` is in flight): `checkpoint-create` discards the checkpoint AND clears
    // `machine.checkpointing` so non-force `machine-destroy` succeeds.
    let broken_mid = warm_seeded();
    broken_mid.started().await;
    broken_mid.runtime.hold_checkpoint_copies();
    let _release_broken = ReleaseCopies(&broken_mid.runtime);
    let host_for_broken = Arc::clone(&broken_mid.host);
    let creating = tokio::spawn(async move {
        call_as(
            &host_for_broken,
            "checkpoints",
            "checkpoint-create",
            json!({ "machine": "m-main" }),
        )
        .await
    });
    assert!(
        broken_mid
            .runtime
            .wait_for_checkpoint_copy_held(Duration::from_secs(10))
    );
    let cp_id = broken_mid
        .records
        .machine("m-main")
        .unwrap()
        .unwrap()
        .checkpointing
        .unwrap();
    broken_mid
        .runtime
        .remove_container("loam-os-m-main", crate::support::fixture::HOST_ID)
        .unwrap();
    let _ = loam_os_host::call_as_service(
        &broken_mid.host,
        "supervisor",
        "host-recover",
        json!({ "after": "runtime" }),
    )
    .await;
    let mid = broken_mid.records.machine("m-main").unwrap().unwrap();
    assert_eq!(mid.state, MachineState::Broken);
    assert_eq!(mid.checkpointing.as_deref(), Some(cp_id.as_str()));

    broken_mid.runtime.release_checkpoint_copies();
    let outcome = creating.await.unwrap();
    assert!(!outcome.success, "{outcome:?}");
    assert_eq!(outcome.error.unwrap().code, "MACHINE_NOT_READY");
    assert_eq!(broken_mid.records.checkpoint(&cp_id).unwrap(), None);
    assert_eq!(
        broken_mid
            .records
            .machine("m-main")
            .unwrap()
            .unwrap()
            .checkpointing,
        None
    );
    let destroyed = ok(
        &broken_mid.host,
        "machine-destroy",
        json!({ "id": "m-main" }),
    )
    .await;
    assert_eq!(destroyed["destroyed"], true);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn checkpoint_create_requests_rebuild_on_rollback_and_release_record_failures() {
    // 1. Rollback record write failure (`put_checkpoint(&ready)` fails when disk is full and
    // rollback `put_machine` also fails): requests a supervisor rebuild so `host-recover` clears
    // the wedged reservation and `Creating` record once the disk becomes writable again.
    let rollback_full = warm_seeded();
    rollback_full.started().await;
    rollback_full.runtime.hold_checkpoint_copies();
    let _release_rb = ReleaseCopies(&rollback_full.runtime);
    let host_for_rb = Arc::clone(&rollback_full.host);
    let creating_rb = tokio::spawn(async move {
        call_as(
            &host_for_rb,
            "checkpoints",
            "checkpoint-create",
            json!({ "machine": "m-main" }),
        )
        .await
    });
    assert!(
        rollback_full
            .runtime
            .wait_for_checkpoint_copy_held(Duration::from_secs(10))
    );
    let rb_cp = rollback_full
        .records
        .machine("m-main")
        .unwrap()
        .unwrap()
        .checkpointing
        .unwrap();
    rollback_full.records.set_unwritable(Some("disk full"));
    rollback_full.runtime.release_checkpoint_copies();
    let rb_outcome = creating_rb.await.unwrap();
    assert!(!rb_outcome.success, "{rb_outcome:?}");
    assert_eq!(rb_outcome.error.unwrap().code, "RECORDS_UNWRITABLE");
    assert!(
        rollback_full.supervision.rebuild_due(),
        "failed rollback release must schedule a supervisor rebuild"
    );
    rollback_full.records.set_unwritable(None);
    let _ = loam_os_host::call_as_service(
        &rollback_full.host,
        "supervisor",
        "host-recover",
        json!({ "after": "runtime" }),
    )
    .await;
    assert_eq!(rollback_full.records.checkpoint(&rb_cp).unwrap(), None);
    assert_eq!(
        rollback_full
            .records
            .machine("m-main")
            .unwrap()
            .unwrap()
            .checkpointing,
        None
    );

    // 3. `put_checkpoint(&ready)` succeeds, then `put_machine(&released)` fails: `in_flight` is
    // dropped BEFORE `request_rebuild()`, so `host-recover` clears the stale reservation while
    // keeping the `Ready` checkpoint intact.
    let release_full = warm_seeded();
    release_full.started().await;
    release_full.runtime.hold_checkpoint_copies();
    let _release_rel = ReleaseCopies(&release_full.runtime);
    let host_for_rel = Arc::clone(&release_full.host);
    let creating_rel = tokio::spawn(async move {
        call_as(
            &host_for_rel,
            "checkpoints",
            "checkpoint-create",
            json!({ "machine": "m-main" }),
        )
        .await
    });
    assert!(
        release_full
            .runtime
            .wait_for_checkpoint_copy_held(Duration::from_secs(10))
    );
    let rel_cp = release_full
        .records
        .machine("m-main")
        .unwrap()
        .unwrap()
        .checkpointing
        .unwrap();
    release_full
        .records
        .set_machines_unwritable(Some("machine disk full"));
    release_full.runtime.release_checkpoint_copies();
    let rel_outcome = creating_rel.await.unwrap();
    assert!(!rel_outcome.success, "{rel_outcome:?}");
    assert_eq!(rel_outcome.error.unwrap().code, "RECORDS_UNWRITABLE");
    assert!(release_full.supervision.rebuild_due());
    assert_eq!(
        release_full
            .records
            .checkpoint(&rel_cp)
            .unwrap()
            .unwrap()
            .state,
        CheckpointState::Ready
    );
    release_full.records.set_machines_unwritable(None);
    let _ = loam_os_host::call_as_service(
        &release_full.host,
        "supervisor",
        "host-recover",
        json!({ "after": "runtime" }),
    )
    .await;
    assert_eq!(
        release_full
            .records
            .machine("m-main")
            .unwrap()
            .unwrap()
            .checkpointing,
        None
    );
    assert!(release_full.records.checkpoint(&rel_cp).unwrap().is_some());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn checkpoint_create_warns_left_on_runtime_on_commit_read_error() {
    // Commit-phase `records.machine` unreadable + leftover runtime object attaches
    // `CHECKPOINT_LEFT_ON_RUNTIME` warning and requests a rebuild.
    let unreadable_commit = warm_seeded();
    unreadable_commit.started().await;
    unreadable_commit.runtime.hold_checkpoint_copies();
    let _release_uc = ReleaseCopies(&unreadable_commit.runtime);
    let host_for_uc = Arc::clone(&unreadable_commit.host);
    let creating_uc = tokio::spawn(async move {
        call_as(
            &host_for_uc,
            "checkpoints",
            "checkpoint-create",
            json!({ "machine": "m-main" }),
        )
        .await
    });
    assert!(
        unreadable_commit
            .runtime
            .wait_for_checkpoint_copy_held(Duration::from_secs(10))
    );
    let uc_cp = unreadable_commit
        .records
        .machine("m-main")
        .unwrap()
        .unwrap()
        .checkpointing
        .unwrap();
    let stuck_vol = checkpoint_volumes(&uc_cp).remove("work").unwrap();
    unreadable_commit
        .runtime
        .fail_removal_of(&stuck_vol, Duration::ZERO);
    unreadable_commit
        .records
        .set_machines_unreadable(Some("machine record unreadable"));
    unreadable_commit.runtime.release_checkpoint_copies();
    let uc_outcome = creating_uc.await.unwrap();
    assert!(!uc_outcome.success, "{uc_outcome:?}");
    assert_eq!(
        uc_outcome.error.as_ref().unwrap().code,
        "RECORDS_UNREADABLE"
    );
    assert!(
        uc_outcome
            .warnings
            .as_deref()
            .unwrap_or_default()
            .iter()
            .any(|w| w.code == "CHECKPOINT_LEFT_ON_RUNTIME"),
        "{uc_outcome:?}"
    );
    assert!(unreadable_commit.supervision.rebuild_due());
}

#[tokio::test]
async fn host_recover_cleans_up_interrupted_checkpoint_create_and_releases_machine() {
    let fixture = fixture::load("fixtures/warm.json", Some("host.json"));
    let before = fixture::seed(&fixture);
    before.started().await;

    // Plant an interrupted `creating` checkpoint, its helper container, its volumes, and the
    // machine's reservation as a crashed host process would leave them.
    let interrupted_id = "c-interrupted";
    let interrupted_vols = checkpoint_volumes(interrupted_id);
    let helper = checkpoint_helper_name("create", interrupted_id);
    let interrupted = CheckpointRecord {
        v: RECORD_VERSION,
        id: interrupted_id.to_owned(),
        repository: "example-repo".to_owned(),
        head: "1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e".to_owned(),
        base: "1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e".to_owned(),
        image: ImageRecord {
            name: "example-image".to_owned(),
            digest: PINNED_DIGEST.to_owned(),
        },
        digest: None,
        size_bytes: None,
        mount_bytes: Default::default(),
        volumes: interrupted_vols.clone(),
        machine: Some("m-main".to_owned()),
        run: Some("r-30".to_owned()),
        dispatch_id: Some("d-cp-crashed".to_owned()),
        created_at: None,
        state: CheckpointState::Creating,
    };
    before.records.put_checkpoint(&interrupted).unwrap();
    // Also plant a damaged `creating` record whose `volumes["work"]` points at a `Ready`
    // checkpoint's volume (`c-main`): recovery must delete only `c-damaged`'s own volume names,
    // never another checkpoint's backing data.
    let mut damaged_vols = checkpoint_volumes("c-damaged");
    damaged_vols.insert("work".to_owned(), "loam-os-cp-c-main-work".to_owned());
    let damaged = CheckpointRecord {
        v: RECORD_VERSION,
        id: "c-damaged".to_owned(),
        repository: "example-repo".to_owned(),
        head: "1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e".to_owned(),
        base: "1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e".to_owned(),
        image: ImageRecord {
            name: "example-image".to_owned(),
            digest: PINNED_DIGEST.to_owned(),
        },
        digest: None,
        size_bytes: None,
        mount_bytes: Default::default(),
        volumes: damaged_vols,
        machine: Some("m-main".to_owned()),
        run: Some("r-30".to_owned()),
        dispatch_id: None,
        created_at: None,
        state: CheckpointState::Creating,
    };
    before.records.put_checkpoint(&damaged).unwrap();
    let mut main_m = before.records.machine("m-main").unwrap().unwrap();
    main_m.checkpointing = Some(interrupted_id.to_owned());
    before.records.put_machine(&main_m).unwrap();

    // Restart a fresh host over a snapshot of those records and the leftover runtime objects.
    let snapshot = before.records.snapshot();
    let restarted = fixture::seed_restarted(&fixture, snapshot, |runtime| {
        runtime.hold_container(&helper, interrupted_id, 0);
        runtime.label_made_by(&helper, "d-cp-crashed");
        for vol in interrupted_vols.values() {
            runtime.hold_volume(vol, interrupted_id, 1_000_000);
            runtime.label_made_by(vol, "d-cp-crashed");
        }
    });
    restarted.started().await;

    // Interrupted checkpoint records, their volumes and helper container are gone; ready
    // checkpoints and their backing volumes survive; `m-main` is unreserved and can make a new
    // checkpoint now.
    assert_eq!(restarted.records.checkpoint(interrupted_id).unwrap(), None);
    assert_eq!(restarted.records.checkpoint("c-damaged").unwrap(), None);
    assert!(restarted.records.checkpoint("c-main").unwrap().is_some());
    assert_eq!(
        restarted
            .records
            .machine("m-main")
            .unwrap()
            .unwrap()
            .checkpointing,
        None
    );
    let labelled = restarted.runtime.listed();
    assert!(!labelled.containers.contains(&helper), "{labelled:?}");
    for vol in interrupted_vols.values() {
        assert!(!labelled.volumes.contains(vol), "{labelled:?}");
    }
    assert!(
        labelled
            .volumes
            .contains(&"loam-os-cp-c-main-work".to_owned()),
        "recovery must never delete a Ready checkpoint's volume referenced by a damaged Creating record: {labelled:?}"
    );
    let status = ok(&restarted.host, "host-status", json!({})).await;
    assert!(status["host"]["restartedAt"].is_string(), "{status}");
    assert_eq!(status["unlisted"]["volumes"], 0, "{status}");
    assert_eq!(status["unlisted"]["containers"], 0, "{status}");

    // Now `checkpoint-create` succeeds cleanly on `m-main`.
    let created = ok(
        &restarted.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    assert_eq!(created["created"], true);

    // Also verify a crash AFTER `put_checkpoint(Ready)` but BEFORE clearing `machine.checkpointing`
    // keeps the ready checkpoint intact while clearing the stale reservation.
    let after_ready = fixture::seed(&fixture);
    after_ready.started().await;
    let ready_cp = make_checkpoint(
        "c-just-finished",
        "example-repo",
        "1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e",
        PINNED_DIGEST,
        "2030-02-03T10:00:00Z",
        CheckpointState::Ready,
    );
    after_ready.records.put_checkpoint(&ready_cp).unwrap();
    let mut main_m = after_ready.records.machine("m-main").unwrap().unwrap();
    main_m.checkpointing = Some("c-just-finished".to_owned());
    after_ready.records.put_machine(&main_m).unwrap();
    let restarted2 = fixture::seed_restarted(&fixture, after_ready.records.snapshot(), |runtime| {
        for vol in ready_cp.volumes.values() {
            runtime.hold_volume(vol, "c-just-finished", 0);
        }
    });
    restarted2.started().await;
    assert!(
        restarted2
            .records
            .checkpoint("c-just-finished")
            .unwrap()
            .is_some()
    );
    assert_eq!(
        restarted2
            .records
            .machine("m-main")
            .unwrap()
            .unwrap()
            .checkpointing,
        None
    );

    // Unsettled `checkpoint-create` journal intent (crash before or after record write):
    // capture a real `checkpoint-create` intent from the write-ahead log, then restart over it
    // with leftover `made_by` helper/volumes and no checkpoint record on disk.
    let intent_source = warm_seeded();
    intent_source.started().await;
    let _ = ok(
        &intent_source.host,
        "checkpoint-create",
        json!({ "machine": "m-main" }),
    )
    .await;
    let cp_intent = intent_source
        .storage
        .ahead()
        .into_iter()
        .find(|record| record["kind"] == "intent" && record["command"] == "checkpoint-create")
        .expect("checkpoint-create writes a required journal intent");
    let dispatch = cp_intent["dispatchId"].as_str().unwrap().to_owned();

    let storage = crate::support::fakes::FlakyStorage::default();
    storage.hold_ahead(std::slice::from_ref(&cp_intent));
    let orphan_helper = checkpoint_helper_name("create", "c-orphan-intent");
    let orphan_vol = checkpoint_volumes("c-orphan-intent")
        .remove("work")
        .unwrap();
    let restarted_intent = fixture::seed_over(&fixture, storage, |plugin| plugin);
    restarted_intent
        .runtime
        .hold_container(&orphan_helper, "c-orphan-intent", 0);
    restarted_intent
        .runtime
        .label_made_by(&orphan_helper, &dispatch);
    restarted_intent
        .runtime
        .hold_volume(&orphan_vol, "c-orphan-intent", 1_000_000);
    restarted_intent
        .runtime
        .label_made_by(&orphan_vol, &dispatch);
    restarted_intent.started().await;
    let labelled = restarted_intent.runtime.listed();
    assert!(
        !labelled.containers.contains(&orphan_helper),
        "{labelled:?}"
    );
    assert!(!labelled.volumes.contains(&orphan_vol), "{labelled:?}");
    let status = ok(&restarted_intent.host, "host-status", json!({})).await;
    assert!(status["host"]["restartedAt"].is_string(), "{status}");
}
