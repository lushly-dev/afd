//! Contract test for `umbel_sdk::testing`.

#![cfg(feature = "testing")]
#![allow(clippy::unwrap_used, clippy::expect_used)]

use umbel_sdk::testing::TestCx;
use umbel_sdk::{CallContext, HostError};

#[test]
fn call_override_preserves_none_space() {
    let custom_call = CallContext {
        command: "multi-space".to_owned(),
        space: None,
        spaces: vec!["one".to_owned(), "two".to_owned()],
        ..CallContext::default()
    };
    let cx = TestCx::builder().call(custom_call).build();
    assert_eq!(cx.call().space, None);
    assert_eq!(cx.call().spaces, vec!["one", "two"]);
    assert!(matches!(
        cx.events(None, None, 10),
        Err(HostError::Invalid(_))
    ));
}
