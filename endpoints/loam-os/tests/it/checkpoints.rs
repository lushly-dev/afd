//! Checkpoint records, `checkpoint-list`, `checkpoint_steps` configuration checks, and warm
//! fixture host-status accounting (M2 step 2, #4874).

use std::sync::Arc;

use loam_os_host::LoamOs;
use loam_os_host::records::{
    CheckpointRecord, CheckpointState, ImageRecord, RECORD_VERSION, Records,
};
use loam_os_host::runtime::checkpoint_volumes;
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
