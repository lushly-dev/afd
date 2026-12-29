//! Contract test for `umbel_sdk::testing`.

#![cfg(feature = "testing")]
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use umbel_sdk::testing::TestCx;
use umbel_sdk::umbel_store::memory::{
    Confirm, DAY_MS, Invalidate, InvalidationReason, MemoryChangeKind, MemoryReceipt,
    MemoryVersionMeta, Quota, Retention,
};
use umbel_sdk::umbel_store::{
    AccessSet, AsOf, Evidence, ForgetSelector, MemoryBatch, MemoryWrite, ReadFlags,
};
use umbel_sdk::{CallContext, HostError, MemoryPath, MemoryWriteRequest, PersonDecision};

use common::sample_memory_write;

const ID_NEWER: &str = "mem-00000000000000000000000b";
const ID_SELF: &str = "mem-00000000000000000000000a";
const ID_OLD: &str = "mem-000000000000000000000009";
const ID_NONE: &str = "mem-000000000000000000000008";
const ID_SHARED: &str = "mem-000000000000000000000007";
const ID_PRIVATE: &str = "mem-000000000000000000000006";
const ID_NEW: &str = "mem-000000000000000000000005";
const ID_P: &str = "mem-000000000000000000000004";
const ID_B: &str = "mem-000000000000000000000003";
const ID_A: &str = "mem-000000000000000000000002";
const ID_NOTE: &str = "mem-000000000000000000000001";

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

    let mut forged = sample_memory_write("other-space", ID_NOTE, "Note", "Body", now, expires);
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
        .memory_get("main", ID_NOTE, AsOf::at(now), ReadFlags::at(now))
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
                id: ID_NOTE.to_owned(),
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

const NOW: i64 = 1_750_000_000_000;

fn call(who: &str, person: bool) -> CallContext {
    CallContext {
        space: Some("main".to_owned()),
        spaces: vec!["main".to_owned()],
        actor_kind: "human".to_owned(),
        actor_id: Some(who.to_owned()),
        interface: "cli".to_owned(),
        person,
        ..CallContext::default()
    }
}

/// Alice (a person when `person`), who holds `group:eng`, in the space `main`.
fn alice(person: bool) -> TestCx {
    TestCx::builder()
        .call(call("alice", person))
        .principal_tokens(
            "main",
            "human:alice",
            ["space", "group:eng", "principal:human:alice"],
        )
        .clock_ms(NOW)
        .build()
}

fn entry(id: &str, supersedes: &[&str]) -> MemoryWrite {
    let mut entry = sample_memory_write("main", id, id, "Body", NOW, NOW + 1000 * DAY_MS);
    entry.supersedes = supersedes.iter().map(|&id| id.to_owned()).collect();
    entry
}

fn write(
    cx: &TestCx,
    entry: MemoryWrite,
    share: Option<&str>,
    idempotency: Option<&str>,
) -> Result<MemoryReceipt, HostError> {
    write_on(cx, entry, share, idempotency, MemoryPath::Remember)
}

fn write_on(
    cx: &TestCx,
    entry: MemoryWrite,
    share: Option<&str>,
    idempotency: Option<&str>,
    path: MemoryPath,
) -> Result<MemoryReceipt, HostError> {
    cx.memory_write(
        "main",
        MemoryWriteRequest {
            path,
            share: share.map(str::to_owned),
            batch: MemoryBatch {
                idempotency: idempotency.map(str::to_owned),
                capture_key: None,
                at: NOW,
                quota: Quota::unlimited(),
                retention: Retention::default(),
                entries: vec![entry],
            },
        },
    )
}

fn invalidate(cx: &TestCx, id: &str) -> Result<MemoryVersionMeta, HostError> {
    cx.memory_invalidate(
        "main",
        Invalidate {
            id: id.to_owned(),
            at: NOW + 1,
            valid_until: NOW + 1,
            by: String::new(),
            reason: InvalidationReason::Outdated,
            note: None,
            expect_version: None,
            trace_id: None,
        },
    )
}

fn confirm(cx: &TestCx, id: &str) -> Result<MemoryVersionMeta, HostError> {
    let entry = entry(id, &[]);
    let hash = umbel_sdk::umbel_store::memory::memory_content_hash(&entry.subject, &entry.text);
    cx.memory_confirm(
        "main",
        Confirm {
            id: id.to_owned(),
            at: NOW + 1,
            by: String::new(),
            equivalents: Vec::new(),
            content_hash: hash.as_str().to_owned(),
            trace_id: None,
            assurance: None,
        },
    )
}

fn refused<T: std::fmt::Debug>(result: Result<T, HostError>, code: &str) {
    match result {
        Err(HostError::NotGranted(msg) | HostError::Invalid(msg) | HostError::NotFound(msg))
            if msg.starts_with(code) => {}
        other => panic!("expected {code}: {other:?}"),
    }
}

#[test]
fn memory_write_idempotency_is_scoped_by_owner_and_authority() {
    let cx = alice(false);
    let bob = cx.with_call(call("bob", false));
    let person = cx.with_call(call("alice", true));
    for (caller, id) in [(&cx, ID_A), (&bob, ID_B), (&person, ID_P)] {
        assert!(
            !write(caller, entry(id, &[]), None, Some("k"))
                .unwrap()
                .replayed
        );
        assert_eq!(caller.memory_history("main", id).unwrap().len(), 1);
        let again = write(caller, entry(id, &[]), None, Some("k")).unwrap();
        assert!(again.replayed);
        assert_eq!(again.entries[0].id, id);
    }
    // A superseding write replays too, though its target now has a later version.
    write(&cx, entry(ID_NEW, &[ID_A]), None, Some("s")).unwrap();
    let again = write(&cx, entry(ID_NEW, &[ID_A]), None, Some("s")).unwrap();
    assert!(again.replayed);
    assert_eq!(cx.memory_history("main", ID_A).unwrap().len(), 2);
}

#[test]
fn memory_changes_answer_an_unreadable_record_as_a_missing_one() {
    let cx = alice(true);
    let bob = cx.with_call(call("bob", true));
    write(&cx, entry(ID_PRIVATE, &[]), None, None).unwrap();
    write(&cx, entry(ID_SHARED, &[]), Some("space"), None).unwrap();
    for id in [ID_PRIVATE, ID_NONE] {
        refused(invalidate(&bob, id), "MEMORY_NOT_FOUND");
        assert!(matches!(confirm(&bob, id), Err(HostError::NotFound(_))));
        refused(
            write(&bob, entry(ID_B, &[id]), None, None),
            "MEMORY_NOT_FOUND",
        );
    }
    refused(invalidate(&bob, ID_SHARED), "MEMORY_NOT_OWNED");
    refused(
        write(&bob, entry(ID_B, &[ID_SHARED]), Some("space"), None),
        "MEMORY_NOT_OWNED",
    );
    // Authority comes before ownership, and only for a record the caller can read.
    let agent = cx.with_call(call("bob", false));
    refused(invalidate(&agent, ID_SHARED), "MEMORY_AUTHORITY_TOO_LOW");
    let forget = |id: &str| agent.memory_forget("main", ForgetSelector::Ids(vec![id.to_owned()]));
    refused(forget(ID_SHARED), "MEMORY_AUTHORITY_TOO_LOW");
    assert_eq!(forget(ID_PRIVATE).unwrap().not_found, [ID_PRIVATE]);
}

#[test]
fn memory_supersedes_are_checked_and_leave_a_version_the_sweep_purges() {
    let cx = alice(false);
    write(&cx, entry(ID_OLD, &[]), None, None).unwrap();
    refused(
        write(&cx, entry(ID_SELF, &[ID_SELF]), None, None),
        "MEMORY_NOT_FOUND",
    );
    refused(
        write(&cx, entry(ID_OLD, &[ID_OLD]), None, None),
        "memory write: a record cannot supersede itself",
    );
    refused(
        write(
            &cx.with_call(call("alice", true)),
            entry(ID_NEW, &[ID_OLD]),
            Some("space"),
            None,
        ),
        "MEMORY_SCOPE_MISMATCH",
    );
    let mut elsewhere = entry(ID_NEW, &[ID_OLD]);
    elsewhere.scope.project = Some("other".to_owned());
    refused(write(&cx, elsewhere, None, None), "MEMORY_SCOPE_MISMATCH");
    assert_eq!(cx.memory_history("main", ID_OLD).unwrap().len(), 1);

    let receipt = write(&cx, entry(ID_NEW, &[ID_OLD]), None, None).unwrap();
    let changes = cx.memory_changes("main", 1, 10, None).unwrap();
    assert_eq!(changes.len(), 2);
    assert_eq!(changes[0].kind, MemoryChangeKind::Created);
    assert_eq!(changes[0].id, ID_NEW);
    assert_eq!(changes[1].kind, MemoryChangeKind::Invalidated);
    assert_eq!(changes[1].id, ID_OLD);
    assert_eq!(receipt.from_rev, Some(changes[0].rev));
    assert_eq!(receipt.to_rev, Some(changes[1].rev));
    let old = cx.memory_history("main", ID_OLD).unwrap().pop().unwrap();
    assert_eq!(old.superseded_by.as_deref(), Some(ID_NEW));
    assert_eq!(old.valid_until, Some(NOW + 1));
    let mark = old.invalidation.unwrap();
    assert_eq!(mark.reason, InvalidationReason::Other);
    assert_eq!((mark.at, mark.by.as_str()), (NOW, "human:alice"));

    cx.advance_clock_ms(500 * DAY_MS);
    let swept = cx.memory_sweep("main", 10, Retention::default()).unwrap();
    assert_eq!(swept.purged, 1);
    assert!(cx.memory_history("main", ID_OLD).unwrap().is_empty());
    assert_eq!(cx.memory_history("main", ID_NEW).unwrap().len(), 1);

    // A write dated before its target's current version does not record backwards.
    invalidate(&cx, ID_NEW).unwrap();
    write(&cx, entry(ID_NEWER, &[ID_NEW]), None, None).unwrap();
    let new = cx.memory_history("main", ID_NEW).unwrap().pop().unwrap();
    assert_eq!(new.recorded_at, NOW + 1);
    assert_eq!(new.invalidation.unwrap().at, NOW + 1);
}

#[test]
fn memory_person_authority_takes_only_the_decisions_the_host_does() {
    let evidence = |rule: &str| {
        Some(Box::new(Evidence {
            rule: rule.to_owned(),
            acr_claim: "acr".to_owned(),
            amr: vec!["mfa".to_owned()],
        }))
    };
    for (level, evidence, accepted) in [
        ("verified", None, true),
        ("declared", evidence("phishing-resistant"), true),
        ("verified", evidence("phishing-resistant"), false),
        ("declared", None, false),
        ("declared", evidence("standard"), false),
        ("local", None, false),
        ("bogus", None, false),
        ("", None, false),
    ] {
        let cx = alice(false);
        write(&cx, entry(ID_NOTE, &[]), None, None).unwrap();
        let decided = |person| {
            cx.with_call(CallContext {
                person_decision: Some(PersonDecision {
                    level: level.to_owned(),
                    evidence: evidence.clone(),
                    ..PersonDecision::default()
                }),
                ..call("alice", person)
            })
        };
        // A forget by selector takes the terminal check alone, whatever the decision.
        refused(
            decided(false).memory_forget("main", ForgetSelector::Before(NOW + 1)),
            "MEMORY_FORGET_HUMAN_REQUIRED",
        );
        // A decision on the local page confirms nothing, even at a terminal.
        if level == "local" {
            refused(
                confirm(&decided(true), ID_NOTE),
                "MEMORY_CONFIRM_NOT_ALLOWED",
            );
        }
        let confirmed = confirm(&decided(false), ID_NOTE);
        if accepted {
            confirmed.unwrap();
        } else {
            refused(confirmed, "MEMORY_CONFIRM_NOT_ALLOWED");
        }
    }
}

#[test]
fn memory_group_share_needs_membership_and_stores_the_group_alone() {
    let cx = alice(true);
    let bob = cx.with_call(call("bob", true));
    refused(
        write(&bob, entry(ID_B, &[]), Some("group:eng"), None),
        "MEMORY_SHARE_NOT_ALLOWED",
    );
    write(&cx, entry(ID_A, &[]), Some("group:eng"), None).unwrap();
    let stored = cx.memory_history("main", ID_A).unwrap().pop().unwrap();
    assert_eq!(stored.access.tokens(), ["group:eng"]);
    assert_eq!(stored.provenance.access, ["group:eng"]);
}

#[test]
fn sharing_requires_a_writer_even_when_the_agent_holds_the_group() {
    let cx = TestCx::builder()
        .actor("agent", Some("bot"))
        .reader_tokens("main", ["space", "group:eng"])
        .build();
    for share in ["space", "group:eng"] {
        assert!(matches!(write(&cx, entry(ID_A, &[]), Some(share), None),
            Err(HostError::NotGranted(msg)) if msg.starts_with("MEMORY_SHARE_NOT_ALLOWED")));
    }
}

#[test]
fn confirmation_rejects_readable_non_owned_flagged_and_person_records() {
    let cx = alice(false);
    let person = cx.with_call(call("alice", true));
    let bob = cx.with_call(call("bob", true));
    let mut flagged = entry(ID_A, &[]);
    flagged.flags.push(umbel_store::MemoryFlag::InstructionLike);
    write(&cx, flagged, None, None).unwrap();
    write(&person, entry(ID_P, &[]), Some("space"), None).unwrap();
    write_on(
        &person,
        entry(ID_SHARED, &[]),
        Some("space"),
        None,
        MemoryPath::Import,
    )
    .unwrap();
    for (caller, id) in [(&bob, ID_SHARED), (&person, ID_A), (&person, ID_P)] {
        assert!(matches!(confirm(caller, id), Err(HostError::Invalid(_))));
    }
    assert_eq!(cx.memory_head("main").unwrap(), 3);
    confirm(&person, ID_SHARED).unwrap();
}

#[test]
fn a_person_cannot_confirm_a_transcript() {
    let cx = alice(true);
    write_on(
        &cx,
        entry(ID_NOTE, &[]),
        Some("space"),
        None,
        MemoryPath::Capture,
    )
    .unwrap();
    assert!(matches!(confirm(&cx, ID_NOTE), Err(HostError::Invalid(_))));
    let history = cx.memory_history("main", ID_NOTE).unwrap();
    assert_eq!(history.len(), 1);
    assert_eq!(history[0].access.tokens(), ["principal:human:alice"]);
    assert_eq!(
        history[0].authority(),
        Some(umbel_store::Authority::Transcript)
    );
}

#[test]
fn a_listed_writer_can_share_as_an_agent_only_with_permission() {
    for (kind, writer, agents_may_share, allowed) in [
        ("human", "group:eng", false, true),
        ("agent", "group:eng", false, false),
        ("agent", "group:other", true, false),
        ("agent", "group:eng", true, true),
    ] {
        let cx = TestCx::builder()
            .actor(kind, Some("writer"))
            .reader_tokens("main", ["space", "group:eng"])
            .memory_sharing([writer], agents_may_share)
            .build();
        for (id, share) in [
            (ID_A, "space"),
            (ID_B, "group:eng"),
            (ID_NOTE, "group:other"),
        ] {
            let result = write(&cx, entry(id, &[]), Some(share), None);
            if allowed && share != "group:other" {
                result.unwrap();
                assert_eq!(
                    cx.memory_history("main", id).unwrap()[0].access.tokens(),
                    [share]
                );
            } else {
                refused(result, "MEMORY_SHARE_NOT_ALLOWED");
            }
        }
    }
}
