//! Contract test for `umbel_sdk::testing`.

#![cfg(feature = "testing")]
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use serde_json::json;
use umbel_sdk::testing::TestCx;
use umbel_sdk::umbel_store::memory::{DAY_MS, Quota, Retention};
use umbel_sdk::umbel_store::{
    AccessSet, AsOf, DocGraph, Expect, GraphBatch, ListQuery, MemoryBatch, Node, ReadFlags,
};
use umbel_sdk::{MemoryPath, MemoryWriteRequest};

use common::{sample_chunk, sample_doc, sample_envelope, sample_memory_write};

#[test]
fn reader_filter_hides_private_entries_across_families() {
    let now = 1_750_000_000_000_i64;
    let expires = now + 10 * DAY_MS;
    let cx = TestCx::builder()
        .space("main")
        .actor("human", Some("alice"))
        .interface("cli")
        .clock_ms(now)
        .namespace("notes")
        .build();

    let mut private_doc = sample_doc("main", "docs", "secret.md", b"Alice's secret");
    private_doc.access = AccessSet::new(["principal:human:alice"]).unwrap();
    private_doc.envelope.access = vec!["principal:human:alice".to_owned()];
    cx.doc_put("main", private_doc, Expect::Absent).unwrap();

    let public_doc = sample_doc("main", "docs", "public.md", b"Shared doc");
    cx.doc_put("main", public_doc, Expect::Absent).unwrap();

    let mut private_env = sample_envelope("main", None);
    private_env.access = vec!["principal:human:alice".to_owned()];
    cx.record_put(
        "main",
        "note",
        "secret-note",
        json!({ "statement": "Private note" }),
        private_env,
        Expect::Absent,
    )
    .unwrap();

    let mut private_chunk = sample_chunk("docs/secret", 0, "Alice's secret chunk", &["secret"]);
    private_chunk.access = AccessSet::new(["principal:human:alice"]).unwrap();
    let mut writer = cx.index_writer("main").unwrap();
    writer
        .replace(&"docs/secret".to_owned(), vec![private_chunk])
        .unwrap();
    writer.commit(1).unwrap();

    cx.graph_apply(
        "main",
        GraphBatch {
            entries: vec![(
                "docs/secret".to_owned(),
                Some(DocGraph {
                    nodes: vec![Node {
                        id: "node:secret".to_owned(),
                        kind: "document".to_owned(),
                        label: "Secret".to_owned(),
                    }],
                    edges: Vec::new(),
                }),
            )],
        },
        1,
    )
    .unwrap();

    let mem = sample_memory_write(
        "main",
        "mem-000000000000000000000001",
        "Secret",
        "Alice only",
        now,
        expires,
    );
    cx.memory_write(
        "main",
        MemoryWriteRequest {
            path: MemoryPath::Remember,
            share: Some("private".to_owned()),
            batch: MemoryBatch {
                idempotency: None,
                capture_key: None,
                at: now,
                quota: Quota::unlimited(),
                retention: Retention::default(),
                entries: vec![mem],
            },
        },
    )
    .unwrap();

    assert!(cx.doc_get("main", "docs/secret").unwrap().is_some());
    assert!(
        cx.record_get("main", "note", "secret-note")
            .unwrap()
            .is_some()
    );
    assert_eq!(cx.index_chunks("main", "docs/secret").unwrap().len(), 1);
    assert_eq!(cx.graph_subgraph("main").unwrap().nodes.len(), 1);
    assert!(
        cx.memory_get(
            "main",
            "mem-000000000000000000000001",
            AsOf::at(now),
            ReadFlags::at(now)
        )
        .unwrap()
        .is_some()
    );

    let bob = cx.as_reader("human:bob").unwrap();
    assert!(bob.doc_get("main", "docs/secret").unwrap().is_none());
    assert!(bob.doc_get("main", "docs/public").unwrap().is_some());
    let bob_list = bob
        .doc_list(
            "main",
            &ListQuery {
                collection: None,
                prefix: None,
                doc_type: None,
                after: None,
                limit: 10,
            },
        )
        .unwrap();
    assert_eq!(bob_list.items.len(), 1);
    assert_eq!(bob_list.items[0].id, "docs/public");
    assert!(
        bob.record_get("main", "note", "secret-note")
            .unwrap()
            .is_none()
    );
    assert!(bob.index_chunks("main", "docs/secret").unwrap().is_empty());
    assert!(bob.graph_subgraph("main").unwrap().nodes.is_empty());
    assert!(cx.derive_document("main", "docs/secret").unwrap().is_some());
}
