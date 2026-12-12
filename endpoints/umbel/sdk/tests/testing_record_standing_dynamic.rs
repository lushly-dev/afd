//! Contract test for `umbel_sdk::testing`.

#![cfg(feature = "testing")]
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use serde_json::json;
use umbel_sdk::testing::TestCx;
use umbel_sdk::umbel_store::Expect;
use umbel_sdk::umbel_store::lane::{Decision, Evidence, Standing};

use common::{sample_doc, sample_envelope};

#[test]
fn record_read_recomputes_standing_when_cited_document_changes() {
    let cx = TestCx::builder()
        .space("main")
        .person(true)
        .namespace("notes")
        .build();
    let doc = sample_doc("main", "docs", "source.md", b"Original words.");
    let doc_meta = cx.doc_put("main", doc.clone(), Expect::Absent).unwrap();
    cx.doc_own_mark("main", &doc.id, &doc.content_hash, Some("Ada"))
        .unwrap();

    let evidence = Evidence {
        doc: doc.id.clone(),
        doc_hash: doc.content_hash.clone(),
        units: vec![1],
        rule: "sentences/1".to_owned(),
        speaker: Some("Ada".to_owned()),
        verbatim: true,
    };
    cx.record_put_cited(
        "main",
        "note",
        "n1",
        json!({ "statement": "Original words." }),
        sample_envelope("main", None),
        Expect::Absent,
        evidence,
    )
    .unwrap();

    // Affirming must not freeze `source`: deleting/unmarking the cited doc and withdrawing
    // must recompute standing dynamically to Unverified instead of stale Attested.
    let affirmed = cx
        .record_decide("main", "note", "n1", Decision::Affirm)
        .unwrap();
    assert_eq!(affirmed.standing, Standing::Affirmed);
    assert!(affirmed.source.is_some());

    cx.doc_own_unmark("main", &doc.id).unwrap();
    let after_unmark = cx
        .record_read("main", "note", "n1", &[], false)
        .unwrap()
        .unwrap();
    assert!(after_unmark.label.as_ref().unwrap().source.is_none());

    let withdrawn = cx
        .record_decide("main", "note", "n1", Decision::Withdraw)
        .unwrap();
    assert_eq!(withdrawn.standing, Standing::Unverified);

    cx.doc_delete(
        "main",
        &doc.id,
        Expect::Rev(doc_meta.rev),
        sample_envelope("main", None),
    )
    .unwrap();
    let after_delete = cx
        .record_read("main", "note", "n1", &[], false)
        .unwrap()
        .unwrap();
    assert_eq!(after_delete.label.unwrap().standing, Standing::Unverified);
}
