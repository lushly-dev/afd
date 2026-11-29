//! Section 14's point 10, unchanged locally: on the hosted workspace, while both processes serve
//! it, stdio and the command line are the operator's as before, with version 0 cursors and plain
//! positions, and a stored version 0 cursor still works for a stdio consumer. Phase 4's exit tests
//! (`exit_curator.rs`, `exit_memory.rs`) run unchanged in the same job.
use serde_json::json;

use crate::support::binary::{Mcp, run_in};
use crate::support::hosted::{self, Deployment};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stdio_and_the_command_line_are_unchanged_beside_the_hosted_processes() {
    let deployment = Deployment::start("", &super::documents()).await;
    let ada = deployment.login_token("ada").await;
    // A hosted caller's writes: events in `alpha`.
    super::refresh(&deployment, &ada, "alpha").await;
    hosted::data(
        &deployment.client(),
        &ada,
        "memory-remember",
        json!({ "space": "alpha", "class": "semantic", "subject": "Hosted", "text": "written over HTTP" }),
    )
    .await;

    // stdio: version 0 cursors, and a stored version 0 string accepted back.
    let mut stdio = Mcp::in_workspace(deployment.dir.path());
    let page = stdio.call(
        "event-list",
        &json!({ "space": "alpha", "after": "v0:alpha:0" }),
    );
    assert_eq!(page["success"], json!(true), "{page}");
    let cursor = page["data"]["cursor"].as_str().unwrap().to_owned();
    assert!(cursor.starts_with("v0:alpha:"), "{page}");
    let events = page["data"]["events"].as_array().unwrap();
    assert!(!events.is_empty(), "{page}");
    assert!(
        events.iter().all(|event| event.get("seq").is_some()),
        "plain positions: {page}"
    );
    let total = events.len();
    assert!(total >= 2, "{page}");
    // It acknowledges the first event alone, so later ones remain.
    let first = "v0:alpha:1";
    let acked = stdio.call("event-ack", &json!({ "space": "alpha", "cursor": first }));
    assert_eq!(acked["success"], json!(true), "{acked}");
    drop(stdio);

    // A new stdio consumer resumes from the stored version 0 cursor: no `after`, the
    // acknowledgement it reads is the first process's, and the acknowledged event is not served
    // again.
    let mut again = Mcp::in_workspace(deployment.dir.path());
    let next = again.call("event-list", &json!({ "space": "alpha" }));
    assert_eq!(next["success"], json!(true), "{next}");
    assert_eq!(next["data"]["acknowledged"], json!(first), "{next}");
    let resumed = next["data"]["events"].as_array().unwrap();
    assert_eq!(resumed.len(), total - 1, "{next}");
    assert!(
        resumed.iter().all(|event| event["seq"].as_u64() > Some(1)),
        "{next}"
    );
    assert!(
        next["data"]["cursor"]
            .as_str()
            .unwrap()
            .starts_with("v0:alpha:"),
        "{next}"
    );

    // The command line: the operator, version 0 too.
    let (code, stdout) = run_in(
        deployment.dir.path(),
        &[
            "--format",
            "json",
            "call",
            "event-list",
            r#"{"space":"alpha"}"#,
        ],
    );
    let listed: serde_json::Value = serde_json::from_slice(&stdout).unwrap();
    assert_eq!(code, 0, "{listed}");
    assert!(
        listed["data"]["cursor"]
            .as_str()
            .unwrap()
            .starts_with("v0:alpha:"),
        "{listed}"
    );
}
