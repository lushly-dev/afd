//! Contract test for `umbel_sdk::testing`.

#![cfg(feature = "testing")]
#![allow(clippy::unwrap_used, clippy::expect_used)]

use umbel_sdk::HostError;
use umbel_sdk::testing::TestCx;
use umbel_sdk::umbel_store::memory::Retention;
use umbel_sdk::umbel_store::{IndexFilters, IndexQuery};

#[test]
fn grant_checks_precede_argument_validation() {
    let cx = TestCx::builder().space("main").grants(["config"]).build();

    assert!(matches!(
        cx.events(None, None, 0),
        Err(HostError::NotGranted(_))
    ));
    assert!(matches!(
        cx.pack_read("packs", "../escape"),
        Err(HostError::NotGranted(_))
    ));
    assert!(matches!(
        cx.content_read("main", "docs", "../escape"),
        Err(HostError::NotGranted(_))
    ));
    assert!(matches!(
        cx.index_search(
            "main",
            &IndexQuery {
                text: "rust".to_owned(),
                filters: IndexFilters::default(),
                limit: 0,
            },
        ),
        Err(HostError::NotGranted(_))
    ));
    assert!(matches!(
        cx.memory_sweep("main", 0, Retention::default()),
        Err(HostError::NotGranted(_))
    ));
}
