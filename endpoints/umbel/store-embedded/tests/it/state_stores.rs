//! Integration tests for the embedded `umbel_store::state` implementations the host uses.

use serde_json::{Map, json};
use tempfile::tempdir;
use umbel_store::ActorKind;
use umbel_store::state::{
    Admission, DecidedPage, DecisionStatus, LimitStore, LoginStart, NewDecision, NewListLogin,
    NewLogin, NonceStore, PageAction, PageChoice, PersonActorRef, PersonChainEntry,
    PersonDecisionFor, PersonStore, Readable, RenderPage, RenderedPage, StateError, UsageQuery,
    UsageStore, VerifiedLogin,
};
use umbel_store_embedded::state::{SqliteLimits, SqliteNonces, SqlitePerson, SqliteUsage};

#[test]
fn nonces_single_use_and_expiry() {
    let dir = tempdir().unwrap();
    let nonces = SqliteNonces::new(&dir.path().join("nonces.sqlite3"), 1_000);

    assert!(nonces.consume("afd:n-1", 10_000, 1_000).unwrap());
    assert!(!nonces.consume("afd:n-1", 10_000, 2_000).unwrap());
    assert!(!nonces.consume("", 10_000, 2_000).unwrap());
    assert!(nonces.consume("afd:n-2", 10_000, 11_000).unwrap());
}

#[test]
fn limits_sliding_window_batch_and_bytes() {
    let dir = tempdir().unwrap();
    let limits = SqliteLimits::open(&dir.path().join("limits.sqlite3"), 1_000).unwrap();

    assert_eq!(limits.hit("k1", 2, 1_000, 100).unwrap(), Admission::Allowed);
    assert_eq!(limits.hit("k1", 2, 1_000, 200).unwrap(), Admission::Allowed);
    assert!(matches!(
        limits.hit("k1", 2, 1_000, 300).unwrap(),
        Admission::Refused {
            retry_after_ms: 800
        }
    ));

    let batch = limits.hit_all(&[("k2", 100), ("k2", 150), ("k2", 200)], 2, 1_000);
    assert_eq!(batch.len(), 3);
    assert_eq!(batch[0].as_ref().unwrap(), &Admission::Allowed);
    assert_eq!(batch[1].as_ref().unwrap(), &Admission::Allowed);
    assert!(matches!(batch[2], Ok(Admission::Refused { .. })));

    assert_eq!(
        limits.bytes_admit("b1", 100, 1_000, 500).unwrap(),
        Admission::Allowed
    );
    limits.bytes_add("b1", 100, 1_000, 500).unwrap();
    assert!(matches!(
        limits.bytes_admit("b1", 100, 1_000, 600).unwrap(),
        Admission::Refused { .. }
    ));
}

#[test]
fn person_store_hosted_and_local_lifecycle() {
    let dir = tempdir().unwrap();
    let store = SqlitePerson::new(&dir.path().join("person.sqlite3"), 1_000);

    let hosted = NewDecision {
        id: "dec-1".into(),
        for_: PersonDecisionFor {
            actor: PersonActorRef {
                kind: ActorKind::Agent,
                id: Some("corp/bot".into()),
                on_behalf_of: Some("corp/ada".into()),
            },
            client_id: Some("cli-1".into()),
            issuer: Some("okta".into()),
            namespace: "corp".into(),
            subject: "ada".into(),
        },
        command: "doc-delete".into(),
        input_digest: "sha256:abc".into(),
        properties: Map::new(),
        spaces: vec!["main".into()],
        chain: vec![PersonChainEntry {
            kind: ActorKind::Service,
            id: "corp/gw".into(),
        }],
        trace_id: Some("tr-1".into()),
        created_ms: 1_000,
        expires_ms: 601_000,
        binding: Some("mac-1".into()),
    };
    store.create(&hosted, 1_000).unwrap();
    assert!(matches!(
        store.create(&hosted, 1_000),
        Err(StateError::Conflict(_))
    ));

    let fetched = store.decision("dec-1").unwrap().unwrap();
    assert_eq!(fetched.for_.actor.on_behalf_of.as_deref(), Some("corp/ada"));
    assert_eq!(store.pending_for("corp", "ada", 2_000).unwrap().len(), 1);
    assert_eq!(store.for_call("doc-delete", "sha256:abc").unwrap().len(), 1);

    let login = NewLogin {
        id: "log-1".into(),
        decision: "dec-1".into(),
        verifier: "pkce-v".into(),
        nonce: "nonce-1".into(),
        browser_hash: "deadbeef".into(),
        created_ms: 2_000,
        expires_ms: 602_000,
    };
    assert_eq!(
        store.start_login(&login, 2_000).unwrap(),
        LoginStart::Started
    );
    assert!(
        store
            .take_login("log-1", "wronghash", 2_500)
            .unwrap()
            .is_none()
    );
    let taken = store
        .take_login("log-1", "deadbeef", 2_500)
        .unwrap()
        .unwrap();
    assert_eq!(taken.verifier, "pkce-v");
    assert!(
        store
            .take_login("log-1", "deadbeef", 2_600)
            .unwrap()
            .is_none()
    );

    assert!(
        store
            .finish_login(
                "log-1",
                Some(&VerifiedLogin {
                    auth_time_ms: 2_400,
                    acr: "mfa".into(),
                    preview_hash: "sha256:p1".into(),
                    preview_ok: true,
                })
            )
            .unwrap()
    );
    assert!(
        store
            .verified_login("dec-1", "log-1", "deadbeef", 3_000)
            .unwrap()
    );

    let rendered = store
        .render(
            &RenderPage {
                decision: "dec-1".into(),
                login: "log-1".into(),
                page: 1,
                pages: 1,
                hash: "sha256:p1".into(),
                items: vec!["i-1".into(), "i-2".into()],
                ttl_ms: 600_000,
            },
            3_000,
        )
        .unwrap();
    assert!(matches!(rendered, RenderedPage::Recorded(_)));

    // Local decide refuses hosted decision.
    let choice = PageChoice {
        page: 1,
        action: PageAction::Approve,
        checked: vec![0],
        hash: "sha256:p1".into(),
        max_age_ms: 600_000,
    };
    assert!(matches!(
        store.decide_local("dec-1", &choice, 3_500).unwrap(),
        DecidedPage::Refused
    ));

    // Hosted decide approves and excludes unchecked item "i-2".
    let decided = store
        .decide("dec-1", "log-1", "deadbeef", &choice, 3_500)
        .unwrap();
    match decided {
        DecidedPage::Recorded(d) => {
            assert_eq!(d.status, DecisionStatus::Approved);
            assert_eq!(d.excluded, vec!["i-2"]);
        }
        other => panic!("expected Recorded, got {other:?}"),
    }

    // List login starts cleanly.
    assert_eq!(
        store
            .start_list_login(
                &NewListLogin {
                    id: "list-1".into(),
                    namespace: "corp".into(),
                    verifier: "v".into(),
                    nonce: "n".into(),
                    browser_hash: "abcd".into(),
                    created_ms: 4_000,
                    expires_ms: 604_000,
                },
                4_000
            )
            .unwrap(),
        LoginStart::Started
    );
}

#[test]
fn usage_store_lazy_read_append_list_creation_and_purge() {
    let dir = tempdir().unwrap();
    let state = dir.path().join("state");
    std::fs::create_dir_all(&state).unwrap();
    let usage = SqliteUsage::new(&state.join("usage/usage.sqlite3"), 1_000);

    let all_q = UsageQuery {
        readable: Readable::All,
        principal: None,
        since_ms: None,
        until_ms: None,
        before: None,
        limit: 10,
        keep_from_ms: 0,
    };
    assert!(usage.list(&all_q).unwrap().rows.is_empty());
    assert!(!state.join("usage").exists());

    let t0 = "2026-11-29T10:00:00.000Z";
    let t0_ms = 1_795_946_400_000;
    let rec = json!({
        "id": "u-1",
        "at": t0,
        "principal": "human:ada",
        "actor": "human:ada",
        "method": "tools/call",
        "task": "task-1",
        "command": "sources-sync",
        "space": "main"
    });
    usage.append(&[rec], 2, t0_ms, 0).unwrap();
    assert_eq!(usage.list(&all_q).unwrap().rows.len(), 1);
    assert_eq!(usage.dropped(0).unwrap(), 2);
    assert_eq!(
        usage.creation("task-1", "human:ada", "human:ada").unwrap(),
        Some((Some("sources-sync".into()), Some("main".into())))
    );
    assert_eq!(usage.purge(t0_ms + 120_000).unwrap(), 2);
}
