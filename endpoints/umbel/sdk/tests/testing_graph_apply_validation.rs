//! Contract test for `umbel_sdk::testing`.

#![cfg(feature = "testing")]
#![allow(clippy::unwrap_used, clippy::expect_used)]

use umbel_sdk::HostError;
use umbel_sdk::testing::TestCx;
use umbel_sdk::umbel_store::{DocGraph, GraphBatch, Node};

#[test]
fn graph_apply_rejects_missing_origin_and_future_revision() {
    let cx = TestCx::builder().space("main").build();
    let batch = GraphBatch {
        entries: vec![(
            "docs/missing".to_owned(),
            Some(DocGraph {
                nodes: vec![Node {
                    id: "n:1".to_owned(),
                    kind: "document".to_owned(),
                    label: "Missing".to_owned(),
                }],
                edges: Vec::new(),
            }),
        )],
    };

    assert!(matches!(
        cx.graph_apply("main", GraphBatch::default(), 5),
        Err(HostError::Invalid(_))
    ));

    assert!(matches!(
        cx.graph_apply("main", batch, 0),
        Err(HostError::Invalid(_))
    ));
    assert_eq!(cx.graph_applied("main").unwrap(), 0);
}
