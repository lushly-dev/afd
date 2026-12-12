//! Contract test for `umbel_sdk::testing`.

#![cfg(feature = "testing")]
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use umbel_sdk::testing::TestCx;
use umbel_sdk::umbel_store::memory::{Confirm, DAY_MS, Quota, Retention};
use umbel_sdk::umbel_store::{AccessSet, AsOf, ForgetSelector, MemoryBatch, ReadFlags};
use umbel_sdk::{HostError, MemoryPath, MemoryWriteRequest};

use common::sample_memory_write;

#[test]
fn memory_write_derives_host_fields_and_enforces_ownership_and_authority() {
    let now = 1_750_000_000_000_i64;
    let expires = now + 10 * DAY_MS;
    let cx = TestCx::builder()
        .space("main")
        .actor("human", Some("alice"))
        .person(false)
        .clock_ms(now)
        .build();

    let mut forged = sample_memory_write("other-space", "mem-1", "Note", "Body", now, expires);
    forged.scope.principal = "human:forged".to_owned();
    forged.access = AccessSet::new(["space"]).unwrap();
    forged.envelope.authority = Some("person".to_owned());

    cx.memory_write(
        "main",
        MemoryWriteRequest {
            path: MemoryPath::Remember,
            share: None,
            batch: MemoryBatch {
                idempotency: None,
                capture_key: None,
                at: now,
                quota: Quota::unlimited(),
                retention: Retention::default(),
                entries: vec![forged],
            },
        },
    )
    .unwrap();

    let stored = cx
        .memory_get("main", "mem-1", AsOf::at(now), ReadFlags::at(now))
        .unwrap()
        .unwrap();
    assert_eq!(stored.scope.space, "main");
    assert_eq!(stored.scope.principal, "human:alice");
    assert_eq!(stored.access.tokens(), &["principal:human:alice"]);
    assert_eq!(stored.provenance.authority.as_deref(), Some("agent"));

    assert!(matches!(
        cx.memory_confirm(
            "main",
            Confirm {
                id: "mem-1".to_owned(),
                at: now + 10,
                by: "human:alice".to_owned(),
                equivalents: Vec::new(),
                content_hash: stored.content_hash.as_str().to_owned(),
                trace_id: None,
                assurance: None,
            },
        ),
        Err(HostError::NotGranted(msg)) if msg.starts_with("MEMORY_CONFIRM_NOT_ALLOWED")
    ));

    assert!(matches!(
        cx.memory_forget("main", ForgetSelector::Before(now + 100)),
        Err(HostError::NotGranted(msg)) if msg.starts_with("MEMORY_FORGET_HUMAN_REQUIRED")
    ));
}
