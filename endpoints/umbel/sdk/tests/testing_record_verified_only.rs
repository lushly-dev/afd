//! Contract test for `umbel_sdk::testing`.

#![cfg(feature = "testing")]
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use serde_json::json;
use umbel_sdk::testing::TestCx;
use umbel_sdk::umbel_store::Expect;
use umbel_sdk::umbel_store::lane::{FindOrder, RecordFind, Standing};

use common::sample_envelope;

#[test]
fn record_read_verified_only_strips_unverified_from_admitted() {
    let cx = TestCx::builder().space("main").namespace("notes").build();
    cx.record_put(
        "main",
        "note",
        "unverified",
        json!({ "statement": "No citation." }),
        sample_envelope("main", None),
        Expect::Absent,
    )
    .unwrap();

    let read = cx
        .record_read("main", "note", "unverified", &[Standing::Unverified], true)
        .unwrap();
    assert!(read.is_none());

    let found = cx
        .record_find(
            "main",
            &RecordFind {
                kind: "note".to_owned(),
                keys: Vec::new(),
                standings: vec![Standing::Unverified],
                verified_only: true,
                text: None,
                order: FindOrder::Id,
                after: None,
                limit: 10,
                total: true,
            },
        )
        .unwrap();
    assert!(found.items.is_empty());
    assert_eq!(found.total, Some(0));
    assert!(!found.admitted.contains(&Standing::Unverified));
}
