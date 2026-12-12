//! Contract test for `umbel_sdk::testing`.

#![cfg(feature = "testing")]
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use umbel_sdk::HostError;
use umbel_sdk::testing::TestCx;

use common::sample_chunk;

#[test]
fn as_reader_checks_human_cli_eligibility_and_defers_family_grants() {
    let cx = TestCx::builder()
        .space("main")
        .actor("human", Some("ada"))
        .interface("cli")
        .grants(["index", "index_write"])
        .build();
    let mut writer = cx.index_writer("main").unwrap();
    writer
        .replace(
            &"docs/a".to_owned(),
            vec![sample_chunk("docs/a", 0, "hello world", &["rust"])],
        )
        .unwrap();
    writer.commit(1).unwrap();

    let reader = cx.as_reader("human:bob").unwrap();
    assert_eq!(reader.index_chunks("main", "docs/a").unwrap().len(), 1);
    assert!(matches!(
        reader.doc_get("main", "docs/a"),
        Err(HostError::NotGranted(_))
    ));

    let agent_cx = TestCx::builder()
        .space("main")
        .actor("agent", Some("bot"))
        .interface("cli")
        .grants(["documents"])
        .build();
    assert!(matches!(
        agent_cx.as_reader("human:bob"),
        Err(HostError::NotGranted(_))
    ));

    let mcp_cx = TestCx::builder()
        .space("main")
        .actor("human", Some("ada"))
        .interface("mcp")
        .grants(["documents"])
        .build();
    assert!(matches!(
        mcp_cx.as_reader("human:bob"),
        Err(HostError::NotGranted(_))
    ));
}
