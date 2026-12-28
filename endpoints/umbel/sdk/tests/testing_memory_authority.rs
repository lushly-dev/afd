//! Contract test for `umbel_sdk::testing`.

#![cfg(feature = "testing")]
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod common;

use umbel_sdk::testing::TestCx;
use umbel_sdk::umbel_store::memory::{
    Confirm, DAY_MS, Invalidate, InvalidationReason, MemoryReceipt, MemoryVersionMeta, Quota,
    Retention,
};
use umbel_sdk::umbel_store::{
    AccessSet, AsOf, Evidence, ForgetSelector, MemoryBatch, MemoryWrite, ReadFlags,
};
use umbel_sdk::{CallContext, HostError, MemoryPath, MemoryWriteRequest, PersonDecision};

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
    cx.memory_write(
        "main",
        MemoryWriteRequest {
            path: MemoryPath::Remember,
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
    for (caller, id) in [(&cx, "mem-a"), (&bob, "mem-b"), (&person, "mem-p")] {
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
    write(&cx, entry("mem-new", &["mem-a"]), None, Some("s")).unwrap();
    let again = write(&cx, entry("mem-new", &["mem-a"]), None, Some("s")).unwrap();
    assert!(again.replayed);
    assert_eq!(cx.memory_history("main", "mem-a").unwrap().len(), 2);
}

#[test]
fn memory_changes_answer_an_unreadable_record_as_a_missing_one() {
    let cx = alice(true);
    let bob = cx.with_call(call("bob", true));
    write(&cx, entry("mem-private", &[]), None, None).unwrap();
    write(&cx, entry("mem-shared", &[]), Some("space"), None).unwrap();
    for id in ["mem-private", "mem-none"] {
        refused(invalidate(&bob, id), "MEMORY_NOT_FOUND");
        assert!(matches!(confirm(&bob, id), Err(HostError::NotFound(_))));
        refused(
            write(&bob, entry("mem-b", &[id]), None, None),
            "MEMORY_NOT_FOUND",
        );
    }
    refused(invalidate(&bob, "mem-shared"), "MEMORY_NOT_OWNED");
    refused(
        write(&bob, entry("mem-b", &["mem-shared"]), Some("space"), None),
        "MEMORY_NOT_OWNED",
    );
    // Authority comes before ownership, and only for a record the caller can read.
    let agent = cx.with_call(call("bob", false));
    refused(invalidate(&agent, "mem-shared"), "MEMORY_AUTHORITY_TOO_LOW");
    let forget = |id: &str| agent.memory_forget("main", ForgetSelector::Ids(vec![id.to_owned()]));
    refused(forget("mem-shared"), "MEMORY_AUTHORITY_TOO_LOW");
    assert_eq!(forget("mem-private").unwrap().not_found, ["mem-private"]);
}

#[test]
fn memory_supersedes_are_checked_and_leave_a_version_the_sweep_purges() {
    let cx = alice(false);
    write(&cx, entry("mem-old", &[]), None, None).unwrap();
    refused(
        write(&cx, entry("mem-self", &["mem-self"]), None, None),
        "MEMORY_NOT_FOUND",
    );
    refused(
        write(&cx, entry("mem-old", &["mem-old"]), None, None),
        "memory write: a record cannot supersede itself",
    );
    refused(
        write(&cx, entry("mem-new", &["mem-old"]), Some("space"), None),
        "MEMORY_SCOPE_MISMATCH",
    );
    let mut elsewhere = entry("mem-new", &["mem-old"]);
    elsewhere.scope.project = Some("other".to_owned());
    refused(write(&cx, elsewhere, None, None), "MEMORY_SCOPE_MISMATCH");
    assert_eq!(cx.memory_history("main", "mem-old").unwrap().len(), 1);

    write(&cx, entry("mem-new", &["mem-old"]), None, None).unwrap();
    let old = cx.memory_history("main", "mem-old").unwrap().pop().unwrap();
    assert_eq!(old.superseded_by.as_deref(), Some("mem-new"));
    assert_eq!(old.valid_until, Some(NOW + 1));
    let mark = old.invalidation.unwrap();
    assert_eq!(mark.reason, InvalidationReason::Other);
    assert_eq!((mark.at, mark.by.as_str()), (NOW, "human:alice"));

    cx.advance_clock_ms(500 * DAY_MS);
    let swept = cx.memory_sweep("main", 10, Retention::default()).unwrap();
    assert_eq!(swept.purged, 1);
    assert!(cx.memory_history("main", "mem-old").unwrap().is_empty());
    assert_eq!(cx.memory_history("main", "mem-new").unwrap().len(), 1);

    // A write dated before its target's current version does not record backwards.
    invalidate(&cx, "mem-new").unwrap();
    write(&cx, entry("mem-newer", &["mem-new"]), None, None).unwrap();
    let new = cx.memory_history("main", "mem-new").unwrap().pop().unwrap();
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
        write(&cx, entry("mem-1", &[]), None, None).unwrap();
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
                confirm(&decided(true), "mem-1"),
                "MEMORY_CONFIRM_NOT_ALLOWED",
            );
        }
        let confirmed = confirm(&decided(false), "mem-1");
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
        write(&bob, entry("mem-b", &[]), Some("group:eng"), None),
        "MEMORY_SHARE_NOT_ALLOWED",
    );
    write(&cx, entry("mem-a", &[]), Some("group:eng"), None).unwrap();
    let stored = cx.memory_history("main", "mem-a").unwrap().pop().unwrap();
    assert_eq!(stored.access.tokens(), ["group:eng"]);
    assert_eq!(stored.provenance.access, ["group:eng"]);
}
