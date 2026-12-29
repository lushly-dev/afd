//! Contract test for `umbel_sdk::testing`.

#![cfg(feature = "testing")]
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use umbel_sdk::testing::TestCx;
use umbel_sdk::umbel_store::memory::{DAY_MS, Quota, Retention};
use umbel_sdk::umbel_store::{AsOf, MemoryBatch, ReadFlags};
use umbel_sdk::{HostError, MemoryPath, MemoryWriteRequest};

use common::sample_memory_write;

#[test]
fn memory_write_rejects_conflicting_batch_atomically() {
    let now = 1_750_000_000_000_i64;
    let expires = now + 10 * DAY_MS;
    let cx = TestCx::builder()
        .space("main")
        .actor("human", Some("ada"))
        .clock_ms(now)
        .build();

    let existing = sample_memory_write(
        "main",
        "mem-000000000000000000000001",
        "First",
        "Already here",
        now,
        expires,
    );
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
                entries: vec![existing.clone()],
            },
        },
    )
    .unwrap();
    let head_before = cx.memory_head("main").unwrap();
    let changes_before = cx.memory_changes("main", 0, 50, None).unwrap().len();

    let mut fresh = sample_memory_write(
        "main",
        "mem-000000000000000000000002",
        "Fresh",
        "Should roll back",
        now,
        expires,
    );
    fresh.supersedes = vec![existing.id.clone()];
    let err = cx
        .memory_write(
            "main",
            MemoryWriteRequest {
                path: MemoryPath::Remember,
                share: None,
                batch: MemoryBatch {
                    idempotency: Some("idem-fail".to_owned()),
                    capture_key: None,
                    at: now + 10,
                    quota: Quota::unlimited(),
                    retention: Retention::default(),
                    entries: vec![fresh, existing],
                },
            },
        )
        .unwrap_err();
    assert!(matches!(err, HostError::Conflict { .. }));

    assert!(
        cx.memory_get(
            "main",
            "mem-000000000000000000000002",
            AsOf::at(now + 10),
            ReadFlags::at(now + 10)
        )
        .unwrap()
        .is_none()
    );
    assert_eq!(
        cx.memory_history("main", "mem-000000000000000000000001")
            .unwrap()
            .len(),
        1
    );
    assert_eq!(cx.memory_head("main").unwrap(), head_before);
    assert_eq!(
        cx.memory_changes("main", 0, 50, None).unwrap().len(),
        changes_before
    );
}

#[test]
fn invalid_batches_are_rejected_before_any_write() {
    let now = 1_750_000_000_000;
    let entry = |n| {
        sample_memory_write(
            "main",
            &format!("mem-{n:024x}"),
            "Note",
            "Body",
            now,
            now + DAY_MS,
        )
    };
    for case in [
        "too many",
        "empty key",
        "two lines",
        "interval",
        "duplicate",
    ] {
        let cx = TestCx::builder().clock_ms(now).build();
        let mut batch = MemoryBatch {
            idempotency: None,
            capture_key: None,
            at: now,
            quota: Quota::unlimited(),
            retention: Retention::default(),
            entries: vec![entry(1)],
        };
        match case {
            "too many" => batch.entries = (1..=257).map(entry).collect(),
            "empty key" => batch.idempotency = Some(String::new()),
            "two lines" => batch.entries[0].subject = "two\nlines".into(),
            "interval" => {
                batch.entries[0].valid_until = Some(now - 1);
                batch.entries[0].envelope.valid_until =
                    Some(umbel_store::memory::format_instant(now - 1));
            }
            "duplicate" => batch.entries.push(entry(1)),
            _ => unreachable!(),
        }
        let result = cx.memory_write(
            "main",
            MemoryWriteRequest {
                path: MemoryPath::Remember,
                share: None,
                batch,
            },
        );
        assert!(matches!(result, Err(HostError::Invalid(_))), "{case}");
        assert_eq!(cx.memory_head("main").unwrap(), 0);
    }
}
