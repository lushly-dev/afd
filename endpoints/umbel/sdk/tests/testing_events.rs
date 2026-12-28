//! Contract test for `umbel_sdk::testing`.

#![cfg(feature = "testing")]
#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::json;
use umbel_sdk::testing::TestCx;

#[test]
fn events_scopes_omitted_space_to_active_space_and_returns_host_shape() {
    let cx = TestCx::builder()
        .spaces(["alpha", "beta"])
        .active_space("beta")
        .event("alpha", json!({ "id": "a1" }))
        .events(
            "beta",
            [
                json!({ "id": "b1" }),
                json!({ "id": "b2" }),
                json!({ "id": "b3" }),
            ],
        )
        .build();

    let page1 = cx.events(None, None, 2).unwrap();
    assert_eq!(page1["space"], "beta");
    assert_eq!(page1["head"], "v2:beta:3");
    assert_eq!(page1["acknowledged"], "v2:beta:0");
    assert_eq!(page1["hasMore"], true);
    assert!(page1.get("next").is_none());
    let first_ids: Vec<&str> = page1["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["id"].as_str().unwrap())
        .collect();
    assert_eq!(first_ids, vec!["b1", "b2"]);

    let cursor = page1["cursor"].as_str().unwrap();
    let page2 = cx.events(None, Some(cursor), 2).unwrap();
    assert_eq!(page2["space"], "beta");
    assert_eq!(page2["hasMore"], false);
    let second_ids: Vec<&str> = page2["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["id"].as_str().unwrap())
        .collect();
    assert_eq!(second_ids, vec!["b3"]);
}

#[test]
fn events_are_filtered_by_the_access_in_their_provenance() {
    let cx = TestCx::builder()
        .space("main")
        .actor("human", Some("bob"))
        .events(
            "main",
            [
                json!({ "id": "alice", "provenance": { "access": ["principal:human:alice"] } }),
                json!({ "id": "bob", "provenance": { "access": ["principal:human:bob"] } }),
                json!({ "id": "all", "provenance": { "access": ["space"] } }),
                json!({ "id": "nobody", "provenance": { "access": [] } }),
                json!({ "id": "unnamed", "provenance": {} }),
            ],
        )
        .build();
    let page = cx.events(None, None, 10).unwrap();
    let ids: Vec<&str> = page["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|event| event["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["bob", "all"]);
}
