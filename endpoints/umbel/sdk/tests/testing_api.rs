//! Integration tests exercising `umbel_sdk::testing` as an external crate consumer.

#![cfg(feature = "testing")]
#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::{Map, json};
use umbel_sdk::testing::TestCx;
use umbel_sdk::umbel_store::lane::{Decision, Standing};
use umbel_sdk::umbel_store::memory::{DAY_MS, MemoryScope, Quota, Retention};
use umbel_sdk::umbel_store::{
    AccessSet, AsOf, ContentHash, DocumentWrite, Envelope, Expect, MemoryBatch, MemoryClass,
    MemoryWrite, ReadFlags, Sensitivity, Status, Tier, Verification,
};
use umbel_sdk::{CallContext, HostError, MemoryPath, MemoryWriteRequest, PersonDecision};

fn sample_envelope(space: &str, access: &[&str]) -> Envelope {
    Envelope::from_value(json!({
        "version": 5,
        "origin": "user-stated",
        "space": space,
        "plugin": "test",
        "agent": null,
        "principal": "human:alice",
        "session": null,
        "traceId": "trace-1",
        "observedAt": "2026-12-01T00:00:00.000Z",
        "validFrom": null,
        "validUntil": null,
        "confidence": null,
        "authority": null,
        "sources": null,
        "generated": null,
        "contentHash": null,
        "derivedFrom": null,
        "access": access,
        "sensitivity": "internal"
    }))
    .unwrap()
}

fn sample_doc(space: &str, path: &str, body: &[u8], access: &[&str]) -> DocumentWrite {
    let id = format!("docs/{}", path.trim_end_matches(".md"));
    DocumentWrite {
        version: 1,
        id,
        space: space.to_owned(),
        collection: "docs".to_owned(),
        path: path.to_owned(),
        content_hash: ContentHash::of(body),
        bytes: body.to_vec(),
        frontmatter: Map::new(),
        doc_type: "guide".to_owned(),
        title: format!("Title for {path}"),
        description: None,
        tags: Vec::new(),
        aliases: Vec::new(),
        owners: Vec::new(),
        status: Status::Stable,
        stale_after: None,
        superseded_by: None,
        verification: Verification {
            tier: Tier::Human,
            last: None,
            count: 1,
        },
        access: AccessSet::new(access.iter().copied()).unwrap(),
        sensitivity: Sensitivity::Internal,
        flags: Vec::new(),
        size: body.len() as u64,
        lines: 1,
        envelope: sample_envelope(space, access),
    }
}

#[test]
fn external_consumer_exercises_multi_caller_isolation_and_builder_helpers() {
    let now = 1_750_000_000_000_i64;
    let expires = now + 10 * DAY_MS;

    // no_active_space preserves call.space == None.
    let no_space = TestCx::builder()
        .spaces(["alpha", "beta"])
        .no_active_space()
        .build();
    assert_eq!(no_space.call().space, None);
    assert!(matches!(
        no_space.events(None, None, 10),
        Err(HostError::Invalid(_))
    ));

    // person_decision builder method gates record_decide.
    let decided = TestCx::builder()
        .space("main")
        .person_decision(PersonDecision {
            surface: "cli".to_owned(),
            person: "alice".to_owned(),
            level: "local".to_owned(),
            ..PersonDecision::default()
        })
        .build();
    decided
        .record_put(
            "main",
            "note",
            "n1",
            json!({ "statement": "confirmed" }),
            sample_envelope("main", &["space"]),
            Expect::Absent,
        )
        .unwrap();
    let label = decided
        .record_decide("main", "note", "n1", Decision::Affirm)
        .unwrap();
    assert_eq!(label.standing, Standing::Affirmed);

    // Multi-caller isolation via TestCx::with_call and principal_tokens.
    let alice = TestCx::builder()
        .space("main")
        .actor("human", Some("alice"))
        .interface("cli")
        .sealed_positions(true)
        .clock_ms(now)
        .principal_tokens("main", "human:carol", ["space", "group:team"])
        .build();

    alice
        .doc_put(
            "main",
            sample_doc("main", "pub.md", b"public", &["space"]),
            Expect::Absent,
        )
        .unwrap();
    alice
        .doc_put(
            "main",
            sample_doc("main", "priv.md", b"alice only", &["principal:human:alice"]),
            Expect::Absent,
        )
        .unwrap();
    alice
        .doc_put(
            "main",
            sample_doc("main", "team.md", b"team doc", &["group:team"]),
            Expect::Absent,
        )
        .unwrap();

    alice
        .memory_write(
            "main",
            MemoryWriteRequest {
                path: MemoryPath::Remember,
                share: Some("private".to_owned()),
                batch: MemoryBatch {
                    idempotency: None,
                    capture_key: None,
                    at: now,
                    quota: Quota::unlimited(),
                    retention: Retention::default(),
                    entries: vec![MemoryWrite {
                        id: "mem-000000000000000000000001".to_owned(),
                        class: MemoryClass::Semantic,
                        scope: MemoryScope {
                            space: "main".to_owned(),
                            project: None,
                            principal: "human:alice".to_owned(),
                            agent: None,
                            session: None,
                        },
                        subject: "Private".to_owned(),
                        text: "Only Alice".to_owned(),
                        tags: Vec::new(),
                        access: AccessSet::new(["principal:human:alice"]).unwrap(),
                        sensitivity: Sensitivity::Internal,
                        flags: Vec::new(),
                        valid_from: now,
                        valid_until: None,
                        expires_at: expires,
                        supersedes: Vec::new(),
                        renew: None,
                        envelope: Envelope {
                            valid_from: Some(umbel_store::memory::format_instant(now)),
                            ..sample_envelope("main", &["principal:human:alice"])
                        },
                    }],
                },
            },
        )
        .unwrap();

    let alice_token = alice.doc_position("main", 99).unwrap();
    assert_eq!(alice.doc_position_of("main", &alice_token).unwrap(), 2);

    let bob = alice.with_call(CallContext {
        space: Some("main".to_owned()),
        spaces: vec!["main".to_owned()],
        actor_kind: "human".to_owned(),
        actor_id: Some("bob".to_owned()),
        interface: "cli".to_owned(),
        sealed_positions: true,
        ..CallContext::default()
    });
    assert!(
        bob.memory_get(
            "main",
            "mem-000000000000000000000001",
            AsOf::at(now),
            ReadFlags::at(now)
        )
        .unwrap()
        .is_none()
    );
    assert!(matches!(
        bob.doc_position_of("main", &alice_token),
        Err(HostError::Invalid(_))
    ));
    let bob_token = bob.doc_position("main", 99).unwrap();
    assert_eq!(bob.doc_position_of("main", &bob_token).unwrap(), 1);
    assert!(bob.doc_get("main", "docs/team").unwrap().is_none());

    // Carol holds `group:team` via principal_tokens, so she reads `docs/team` but not Alice's private doc.
    let carol = alice.with_call(CallContext {
        space: Some("main".to_owned()),
        spaces: vec!["main".to_owned()],
        actor_kind: "human".to_owned(),
        actor_id: Some("carol".to_owned()),
        interface: "cli".to_owned(),
        ..CallContext::default()
    });
    assert!(carol.doc_get("main", "docs/team").unwrap().is_some());
    assert!(carol.doc_get("main", "docs/priv").unwrap().is_none());
}

#[test]
fn edge_case_access_authority_and_token_precedence() {
    let now = 1_750_000_000_000_i64;
    let expires = now + 10 * DAY_MS;

    // 1. Invalid envelope.access token is rejected by record_put.
    let cx = TestCx::builder()
        .space("main")
        .actor("human", Some("alice"))
        .person(true)
        .sealed_positions(true)
        .reader_tokens("main", ["space"])
        // The host gives every caller its own `principal:` token.
        .principal_tokens("main", "human:alice", ["space", "principal:human:alice"])
        .principal_tokens("main", "human:carol", ["space", "group:team"])
        .clock_ms(now)
        .build();
    let mut bad_env = sample_envelope("main", &["space"]);
    bad_env.access = vec!["not a valid token!!!".to_owned()];
    assert!(matches!(
        cx.record_put(
            "main",
            "note",
            "bad",
            json!({ "statement": "bad" }),
            bad_env,
            Expect::Absent,
        ),
        Err(HostError::Invalid(_))
    ));

    // 2. Sealed doc_position clamps to the last readable document change (Put/Delete), not records.
    let doc_meta = cx
        .doc_put(
            "main",
            sample_doc("main", "a.md", b"doc", &["space"]),
            Expect::Absent,
        )
        .unwrap();
    let rec_meta = cx
        .record_put(
            "main",
            "note",
            "n1",
            json!({ "statement": "record at rev 2" }),
            sample_envelope("main", &["space"]),
            Expect::Absent,
        )
        .unwrap();
    assert!(rec_meta.rev > doc_meta.rev);
    let pos = cx.doc_position("main", rec_meta.rev).unwrap();
    assert_eq!(cx.doc_position_of("main", &pos).unwrap(), doc_meta.rev);

    // 3. principal_tokens takes precedence over space-wide reader_tokens on with_call.
    cx.doc_put(
        "main",
        sample_doc("main", "team.md", b"team", &["group:team"]),
        Expect::Absent,
    )
    .unwrap();
    let carol = cx.with_call(CallContext {
        space: Some("main".to_owned()),
        spaces: vec!["main".to_owned()],
        actor_kind: "human".to_owned(),
        actor_id: Some("carol".to_owned()),
        interface: "cli".to_owned(),
        ..CallContext::default()
    });
    assert!(carol.doc_get("main", "docs/team").unwrap().is_some());

    // 4. Declared PersonDecision without evidence is rejected.
    let bad_declared = TestCx::builder()
        .space("main")
        .person_decision(PersonDecision {
            surface: "mcp".to_owned(),
            person: "alice".to_owned(),
            level: "declared".to_owned(),
            evidence: None,
            ..PersonDecision::default()
        })
        .build();
    bad_declared
        .record_put(
            "main",
            "note",
            "n1",
            json!({ "statement": "x" }),
            sample_envelope("main", &["space"]),
            Expect::Absent,
        )
        .unwrap();
    assert!(matches!(
        bad_declared.record_decide("main", "note", "n1", Decision::Affirm),
        Err(HostError::Invalid(_))
    ));

    // 5. Same-principal non-person caller (and local PersonDecision) cannot mutate person memory.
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
                entries: vec![MemoryWrite {
                    id: "mem-000000000000000000000002".to_owned(),
                    class: MemoryClass::Semantic,
                    scope: MemoryScope {
                        space: "main".to_owned(),
                        project: None,
                        principal: "human:alice".to_owned(),
                        agent: None,
                        session: None,
                    },
                    subject: "Rule".to_owned(),
                    text: "Person-stated memory".to_owned(),
                    tags: Vec::new(),
                    access: AccessSet::new(["principal:human:alice"]).unwrap(),
                    sensitivity: Sensitivity::Internal,
                    flags: Vec::new(),
                    valid_from: now,
                    valid_until: None,
                    expires_at: expires,
                    supersedes: Vec::new(),
                    renew: None,
                    envelope: Envelope {
                        valid_from: Some(umbel_store::memory::format_instant(now)),
                        ..sample_envelope("main", &["principal:human:alice"])
                    },
                }],
            },
        },
    )
    .unwrap();
    let agent_on_behalf = cx.with_call(CallContext {
        space: Some("main".to_owned()),
        spaces: vec!["main".to_owned()],
        actor_kind: "agent".to_owned(),
        actor_id: Some("helper".to_owned()),
        on_behalf_of: Some("human:alice".to_owned()),
        interface: "mcp".to_owned(),
        person: false,
        person_decision: Some(PersonDecision {
            surface: "cli".to_owned(),
            person: "alice".to_owned(),
            level: "local".to_owned(),
            ..PersonDecision::default()
        }),
        ..CallContext::default()
    });
    assert!(matches!(
        agent_on_behalf.memory_forget(
            "main",
            umbel_sdk::umbel_store::ForgetSelector::Ids(vec!["mem-000000000000000000000002".to_owned()])
        ),
        Err(HostError::NotGranted(msg)) if msg.starts_with("MEMORY_AUTHORITY_TOO_LOW")
    ));
    assert!(matches!(
        agent_on_behalf.memory_confirm(
            "main",
            umbel_sdk::umbel_store::memory::Confirm {
                id: "mem-000000000000000000000002".to_owned(),
                at: now + 10,
                by: "human:alice".to_owned(),
                equivalents: Vec::new(),
                content_hash: String::new(),
                trace_id: None,
                assurance: None,
            }
        ),
        Err(HostError::NotGranted(msg)) if msg.starts_with("MEMORY_CONFIRM_NOT_ALLOWED")
    ));
}
