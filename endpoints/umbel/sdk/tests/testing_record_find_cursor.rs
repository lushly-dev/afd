//! Contract test for `umbel_sdk::testing`.

#![cfg(feature = "testing")]
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use serde_json::json;
use umbel_sdk::HostError;
use umbel_sdk::testing::TestCx;
use umbel_sdk::umbel_store::Expect;
use umbel_sdk::umbel_store::lane::{FindOrder, RecordFind};

use common::sample_envelope;

#[test]
fn record_find_handles_missing_after_cursor_by_order() {
    let cx = TestCx::builder().space("main").namespace("notes").build();
    for id in ["a", "b", "c", "d"] {
        cx.record_put(
            "main",
            "note",
            id,
            json!({ "statement": format!("note {id}") }),
            sample_envelope("main", None),
            Expect::Absent,
        )
        .unwrap();
    }

    let page = cx
        .record_find(
            "main",
            &RecordFind {
                kind: "note".to_owned(),
                keys: Vec::new(),
                standings: Vec::new(),
                verified_only: false,
                text: None,
                order: FindOrder::Id,
                after: Some("b_missing".to_owned()),
                limit: 10,
                total: false,
            },
        )
        .unwrap();
    let ids: Vec<&str> = page.items.iter().map(|i| i.record.id.as_str()).collect();
    assert_eq!(ids, vec!["c", "d"]);

    let err = cx
        .record_find(
            "main",
            &RecordFind {
                kind: "note".to_owned(),
                keys: Vec::new(),
                standings: Vec::new(),
                verified_only: false,
                text: None,
                order: FindOrder::Recent,
                after: Some("missing-id".to_owned()),
                limit: 10,
                total: false,
            },
        )
        .unwrap_err();
    assert!(matches!(err, HostError::Invalid(_)));
}
