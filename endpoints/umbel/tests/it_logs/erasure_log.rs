//! What the host keeps of an erasure sweep (phase 5 specification, section 8.5; step 11): the
//! four counts, never an erased id or anything the plugin wrote, on success and on failure.
use crate::logs;
use crate::support;
use afd::{Actor, ActorKind};
use serde_json::json;
use std::sync::atomic::Ordering;
use support::memory::{MemoryProbe, NOW};
use support::plugins::seal;
use support::sweeper::Sweeper;
use umbel::plugins::sdk;

const CONFIG: &str = r#"config_version = 10
default_space = "main"

[principal]
local_id = "ada"

[spaces.main]

[plugins]
enabled = ["mem", "sweeper"]

[plugins.mem]
source = "compiled:mem"
[plugins.mem.grants.memory_write]
allow = ["main"]

[plugins.sweeper]
source = "compiled:knowledge"
[plugins.sweeper.grants.records_write]
allow = ["main"]
"#;

#[tokio::test]
async fn the_log_keeps_the_counts_and_no_id_or_plugin_text() {
    logs::install();
    let dir = support::workspace(CONFIG);
    let sweeper = Sweeper::new();
    let host = seal(dir.path(), |b| {
        b.with_compiled(sdk(MemoryProbe::new()))
            .with_compiled(sdk(sweeper.clone()))
            .with_clock(afd::fixed_clock(NOW))
    })
    .unwrap();
    let ada = Actor::new(ActorKind::Human).with_id("ada");
    let call = |command: &'static str, args: serde_json::Value| {
        support::call(
            &host,
            ada.clone(),
            command,
            json!({ "space": "main", "args": args }),
        )
    };
    let remembered = call(
        "mem-remember",
        json!({ "n": 7, "principal": "human:ada", "text": "Logged never." }),
    )
    .await;
    let id = remembered.data.unwrap()["ids"][0]
        .as_str()
        .unwrap()
        .to_owned();
    let put = call(
        "sweeper-put",
        json!({ "kind": "proposal", "id": "p-1", "body": { "cites": [id] } }),
    )
    .await;
    assert!(put.success, "{put:?}");
    // The first sweep fails, the next succeeds.
    sweeper.fail_next.store(1, Ordering::SeqCst);
    assert!(
        call("mem-change", json!({ "op": "forget", "ids": [id] }))
            .await
            .success
    );
    assert!(
        call("sweeper-get", json!({ "kind": "proposal", "id": "p-1" }))
            .await
            .success
    );

    let failed = logs::lines("the erasure sweep failed");
    assert!(
        failed.iter().any(
            |line| line.contains("code=\"SWEEP_FAILED\"") || line.contains("code=SWEEP_FAILED")
        ),
        "{failed:?}"
    );
    let swept = logs::lines("erasure sweep space=");
    assert!(
        swept
            .iter()
            .any(|line| line.contains("redacted=1") && line.contains("scanned=0")),
        "{swept:?}"
    );
    for line in logs::lines("umbel::erasure") {
        assert!(!line.contains(&id), "an erased id in the log: {line}");
        assert!(
            !line.contains("never be logged"),
            "the plugin's text in the log: {line}"
        );
        assert!(
            !line.contains("told to fail"),
            "the plugin's message in the log: {line}"
        );
    }
}
