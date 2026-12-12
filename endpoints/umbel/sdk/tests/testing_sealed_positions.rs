//! Contract test for `umbel_sdk::testing`.

#![cfg(feature = "testing")]
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use serde_json::json;
use umbel_sdk::HostError;
use umbel_sdk::testing::TestCx;
use umbel_sdk::umbel_store::{AccessSet, Expect};

use common::sample_doc;

#[test]
fn sealed_positions_are_caller_bound_and_clamped_to_readable_rev() {
    let cx = TestCx::builder()
        .space("main")
        .actor("human", Some("alice"))
        .interface("cli")
        .sealed_positions(true)
        .build();

    let public_doc = sample_doc("main", "docs", "pub.md", b"public");
    let pub_meta = cx.doc_put("main", public_doc, Expect::Absent).unwrap();
    assert_eq!(pub_meta.rev, 1);

    let mut private_doc = sample_doc("main", "docs", "priv.md", b"alice only");
    private_doc.access = AccessSet::new(["principal:human:alice"]).unwrap();
    private_doc.envelope.access = vec!["principal:human:alice".to_owned()];
    let priv_meta = cx.doc_put("main", private_doc, Expect::Absent).unwrap();
    assert_eq!(priv_meta.rev, 2);

    let alice_token = cx.doc_position("main", 99).unwrap();
    assert_eq!(cx.doc_position_of("main", &alice_token).unwrap(), 2);

    assert!(matches!(
        cx.doc_position_of("main", &json!("r1.main:2")),
        Err(HostError::Invalid(_))
    ));
}
