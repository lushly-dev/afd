//! Contract test for `umbel_sdk::testing`.

#![cfg(feature = "testing")]
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use serde_json::json;
use umbel_sdk::testing::TestCx;
use umbel_sdk::umbel_store::Expect;
use umbel_sdk::umbel_store::lane::{Decision, Standing};
use umbel_sdk::{CallContext, HostError, PersonDecision};

use common::{sample_doc, sample_envelope};

#[test]
fn person_decision_gate_guards_record_decide_and_own_marks() {
    let ungated = TestCx::builder()
        .space("main")
        .person(false)
        .namespace("notes")
        .build();
    let doc = sample_doc("main", "docs", "a.md", b"hello");
    ungated
        .doc_put("main", doc.clone(), Expect::Absent)
        .unwrap();
    ungated
        .record_put(
            "main",
            "note",
            "n1",
            json!({ "statement": "hello" }),
            sample_envelope("main", None),
            Expect::Absent,
        )
        .unwrap();

    assert!(matches!(
        ungated.record_decide("main", "note", "n1", Decision::Affirm),
        Err(HostError::NotGranted(msg)) if msg.starts_with("RECORD_DECISION_NOT_GATED")
    ));
    assert!(matches!(
        ungated.doc_own_mark("main", &doc.id, &doc.content_hash, Some("Ada")),
        Err(HostError::NotGranted(msg)) if msg.starts_with("RECORD_DECISION_NOT_GATED")
    ));
    assert!(matches!(
        ungated.doc_own_unmark("main", &doc.id),
        Err(HostError::NotGranted(msg)) if msg.starts_with("RECORD_DECISION_NOT_GATED")
    ));
    assert_eq!(
        ungated
            .record_read("main", "note", "n1", &[], false)
            .unwrap()
            .unwrap()
            .label
            .unwrap()
            .standing,
        Standing::Unverified
    );
    assert!(ungated.doc_own("main", &doc.id).unwrap().is_none());

    let gated = TestCx::builder()
        .call(CallContext {
            space: Some("main".to_owned()),
            spaces: vec!["main".to_owned()],
            actor_kind: "human".to_owned(),
            actor_id: Some("ada".to_owned()),
            interface: "cli".to_owned(),
            person_decision: Some(PersonDecision {
                surface: "cli".to_owned(),
                person: "ada".to_owned(),
                level: "local".to_owned(),
                ..PersonDecision::default()
            }),
            ..CallContext::default()
        })
        .namespace("notes")
        .build();
    gated.doc_put("main", doc.clone(), Expect::Absent).unwrap();
    gated
        .record_put(
            "main",
            "note",
            "n1",
            json!({ "statement": "hello" }),
            sample_envelope("main", None),
            Expect::Absent,
        )
        .unwrap();
    let label = gated
        .record_decide("main", "note", "n1", Decision::Affirm)
        .unwrap();
    assert_eq!(label.standing, Standing::Affirmed);
    gated
        .doc_own_mark("main", &doc.id, &doc.content_hash, Some("Ada"))
        .unwrap();
    assert!(gated.doc_own("main", &doc.id).unwrap().is_some());
}
