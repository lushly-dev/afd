//! Contract test for `umbel_sdk::testing`.

#![cfg(feature = "testing")]
#![allow(clippy::unwrap_used, clippy::expect_used)]

use umbel_sdk::HostError;
use umbel_sdk::testing::TestCx;

#[test]
fn index_writer_is_exclusive_per_space_until_closed_or_dropped() {
    let cx = TestCx::builder().space("main").build();
    let writer = cx.index_writer("main").unwrap();
    assert!(matches!(cx.index_writer("main"), Err(HostError::Busy(_))));

    drop(writer);
    let mut writer2 = cx.index_writer("main").unwrap();
    assert!(matches!(cx.index_writer("main"), Err(HostError::Busy(_))));
    writer2.commit(1).unwrap();

    let writer3 = cx.index_writer("main").unwrap();
    assert_eq!(writer3.applied().unwrap(), 1);
}
