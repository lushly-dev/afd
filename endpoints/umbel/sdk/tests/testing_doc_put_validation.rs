//! Contract test for `umbel_sdk::testing`.

#![cfg(feature = "testing")]
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use umbel_sdk::HostError;
use umbel_sdk::testing::TestCx;
use umbel_sdk::umbel_store::{ContentHash, Expect};

use common::sample_doc;

#[test]
fn doc_put_validates_space_and_content_hash_without_advancing_head() {
    let cx = TestCx::builder().space("main").build();

    let wrong_space = sample_doc("other", "docs", "a.md", b"hello");
    assert!(matches!(
        cx.doc_put("main", wrong_space, Expect::Absent),
        Err(HostError::Invalid(_))
    ));
    assert_eq!(cx.derive_head("main").unwrap(), 0);

    let mut bad_hash = sample_doc("main", "docs", "b.md", b"hello");
    bad_hash.content_hash = ContentHash::of(b"different");
    assert!(matches!(
        cx.doc_put("main", bad_hash, Expect::Absent),
        Err(HostError::Invalid(_))
    ));
    assert_eq!(cx.derive_head("main").unwrap(), 0);
}
