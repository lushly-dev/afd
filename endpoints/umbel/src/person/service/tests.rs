use super::*;

#[test]
fn ids_are_26_base32_characters_and_secrets_43_base64url() {
    let id = random_id().unwrap_or_default();
    assert!(is_id(&id), "{id}");
    assert!(!is_id("ABCDEFGHIJKLMNOPQRSTUVWXYZ"));
    assert!(!is_id("return"));
    assert_eq!(random_secret().unwrap_or_default().len(), 43);
}

#[test]
fn the_ledger_admits_an_approved_decision_for_its_call_once() {
    use crate::person::{ActorRef, DecisionFor, DecisionLedger};
    use crate::shared::person::{NewDecision, NewLogin, PersonStore, SqlitePerson, Verified};
    let dir = tempfile::tempdir().unwrap_or_else(|_| panic!("a temporary directory"));
    let store = Arc::new(SqlitePerson::new(&dir.path().join("person.sqlite3"), 1_000));
    let nonces = Arc::new(crate::shared::nonces::SqliteNonces::new(
        &dir.path().join("nonces.sqlite3"),
        1_000,
    ));
    let who = DecisionFor {
        actor: ActorRef {
            kind: afd::ActorKind::Agent,
            id: Some("corp/client".into()),
            on_behalf_of: Some("corp/ada".into()),
        },
        client_id: Some("client".into()),
        issuer: Some("as".into()),
        namespace: "corp".into(),
        subject: "ada".into(),
    };
    let now = crate::shared::nonces::now_ms();
    let id = random_id().unwrap_or_default();
    let digest = "d".repeat(43);
    fn ok<T>(result: Result<T, SharedError>) -> T {
        result.unwrap_or_else(|_| panic!("the store"))
    }
    ok(store.create(
        &NewDecision {
            id: id.clone(),
            for_: who.clone(),
            command: "gate-approve".into(),
            input_digest: digest.clone(),
            properties: Map::new(),
            spaces: Vec::new(),
            chain: Vec::new(),
            trace_id: None,
            created_ms: now,
            expires_ms: now + 600_000,
            binding: None,
        },
        now,
    ));
    let ledger = Ledger {
        store: store.clone(),
        nonces,
        clock: Arc::new(afd::SYSTEM_CLOCK),
        shared_clock: None,
    };
    let mark = |id: &str| PersonMark {
        id: id.to_owned(),
        command: "gate-approve".into(),
        input_digest: digest.clone(),
        surface: Surface::Mcp,
        level: "verified".into(),
        method: "person-page".into(),
        namespace: "corp".into(),
        auth_time: String::new(),
        acr: String::new(),
        evidence: None,
        at: String::new(),
        excluded: Vec::new(),
    };
    // Pending: not admitted.
    assert!(
        ledger
            .admit(&mark(&id), &who, "gate-approve", &digest)
            .is_err()
    );
    ok(store.start_login(
        &NewLogin {
            id: "l".repeat(26),
            decision: id.clone(),
            verifier: "v".into(),
            nonce: "n".into(),
            browser_hash: "ab".repeat(32),
            created_ms: now,
            expires_ms: now + 600_000,
        },
        now,
    ));
    ok(store.take_login(&"l".repeat(26), &"ab".repeat(32), now));
    ok(store.finish_login(
        &"l".repeat(26),
        Some(&Verified {
            auth_time_ms: now,
            acr: "phr".into(),
            level: "verified".into(),
            evidence: None,
            preview_hash: format!("sha256:{}", "0".repeat(64)),
            preview_ok: true,
        }),
    ));
    ok(store.render(
        &crate::shared::person::Render {
            decision: id.clone(),
            login: "l".repeat(26),
            page: 1,
            pages: 1,
            hash: format!("sha256:{}", "0".repeat(64)),
            items: Vec::new(),
            ttl_ms: 600_000,
        },
        now,
    ));
    ok(store.decide(
        &id,
        &"l".repeat(26),
        &"ab".repeat(32),
        &crate::shared::person::Choice {
            page: 1,
            action: crate::shared::person::Action::Approve,
            checked: Vec::new(),
            hash: format!("sha256:{}", "0".repeat(64)),
            max_age_ms: i64::MAX,
        },
        now,
    ));
    // Another person, command, input, or mismatched level/evidence: not admitted, and nothing spent.
    let mut bo = who.clone();
    bo.subject = "bo".into();
    assert!(
        ledger
            .admit(&mark(&id), &bo, "gate-approve", &digest)
            .is_err()
    );
    assert!(
        ledger
            .admit(&mark(&id), &who, "gate-reject", &digest)
            .is_err()
    );
    assert!(
        ledger
            .admit(&mark(&id), &who, "gate-approve", &"e".repeat(43))
            .is_err()
    );
    let mut claimed_declared = mark(&id);
    claimed_declared.level = "declared".into();
    claimed_declared.evidence = Some(umbel_store::Evidence {
        rule: "entra-passkey".into(),
        acr_claim: "acrs".into(),
        amr: vec!["fido".into()],
    });
    assert!(
        ledger
            .admit(&claimed_declared, &who, "gate-approve", &digest)
            .is_err()
    );
    // The right call: once.
    assert!(
        ledger
            .admit(&mark(&id), &who, "gate-approve", &digest)
            .is_ok()
    );
    assert!(
        ledger
            .admit(&mark(&id), &who, "gate-approve", &digest)
            .is_err()
    );
}

#[test]
fn the_ledger_admits_an_approved_declared_decision_for_its_call_once() {
    use crate::person::{ActorRef, DecisionFor, DecisionLedger};
    use crate::shared::person::{NewDecision, NewLogin, PersonStore, SqlitePerson, Verified};
    let dir = tempfile::tempdir().unwrap_or_else(|_| panic!("a temporary directory"));
    let store = Arc::new(SqlitePerson::new(&dir.path().join("person.sqlite3"), 1_000));
    let nonces = Arc::new(crate::shared::nonces::SqliteNonces::new(
        &dir.path().join("nonces.sqlite3"),
        1_000,
    ));
    let who = DecisionFor {
        actor: ActorRef {
            kind: afd::ActorKind::Agent,
            id: Some("corp/client".into()),
            on_behalf_of: Some("corp/ada".into()),
        },
        client_id: Some("client".into()),
        issuer: Some("as".into()),
        namespace: "corp".into(),
        subject: "ada".into(),
    };
    let now = crate::shared::nonces::now_ms();
    let id = random_id().unwrap_or_default();
    let digest = "d".repeat(43);
    let evidence = umbel_store::Evidence {
        rule: "entra-passkey".into(),
        acr_claim: "acrs".into(),
        amr: vec!["fido".into(), "mfa".into()],
    };
    fn ok<T>(result: Result<T, SharedError>) -> T {
        result.unwrap_or_else(|_| panic!("the store"))
    }
    ok(store.create(
        &NewDecision {
            id: id.clone(),
            for_: who.clone(),
            command: "gate-approve".into(),
            input_digest: digest.clone(),
            properties: Map::new(),
            spaces: Vec::new(),
            chain: Vec::new(),
            trace_id: None,
            created_ms: now,
            expires_ms: now + 600_000,
            binding: None,
        },
        now,
    ));
    let ledger = Ledger {
        store: store.clone(),
        nonces,
        clock: Arc::new(afd::SYSTEM_CLOCK),
        shared_clock: None,
    };
    ok(store.start_login(
        &NewLogin {
            id: "l".repeat(26),
            decision: id.clone(),
            verifier: "v".into(),
            nonce: "n".into(),
            browser_hash: "ab".repeat(32),
            created_ms: now,
            expires_ms: now + 600_000,
        },
        now,
    ));
    ok(store.take_login(&"l".repeat(26), &"ab".repeat(32), now));
    ok(store.finish_login(
        &"l".repeat(26),
        Some(&Verified {
            auth_time_ms: now,
            acr: "c1".into(),
            level: "declared".into(),
            evidence: Some(evidence.clone()),
            preview_hash: format!("sha256:{}", "0".repeat(64)),
            preview_ok: true,
        }),
    ));
    ok(store.render(
        &crate::shared::person::Render {
            decision: id.clone(),
            login: "l".repeat(26),
            page: 1,
            pages: 1,
            hash: format!("sha256:{}", "0".repeat(64)),
            items: Vec::new(),
            ttl_ms: 600_000,
        },
        now,
    ));
    ok(store.decide(
        &id,
        &"l".repeat(26),
        &"ab".repeat(32),
        &crate::shared::person::Choice {
            page: 1,
            action: crate::shared::person::Action::Approve,
            checked: Vec::new(),
            hash: format!("sha256:{}", "0".repeat(64)),
            max_age_ms: i64::MAX,
        },
        now,
    ));
    let declared_mark = PersonMark {
        id: id.clone(),
        command: "gate-approve".into(),
        input_digest: digest.clone(),
        surface: Surface::Mcp,
        level: "declared".into(),
        method: "person-page".into(),
        namespace: "corp".into(),
        auth_time: String::new(),
        acr: "c1".into(),
        evidence: Some(evidence.clone()),
        at: String::new(),
        excluded: Vec::new(),
    };
    // Claiming `verified` or altered `evidence` against a stored `declared` decision is refused
    // without spending the decision.
    let mut claimed_verified = declared_mark.clone();
    claimed_verified.level = "verified".into();
    claimed_verified.evidence = None;
    assert!(
        ledger
            .admit(&claimed_verified, &who, "gate-approve", &digest)
            .is_err()
    );
    let mut altered_evidence = declared_mark.clone();
    altered_evidence.evidence = Some(umbel_store::Evidence {
        rule: "other-rule".into(),
        ..evidence
    });
    assert!(
        ledger
            .admit(&altered_evidence, &who, "gate-approve", &digest)
            .is_err()
    );
    // The matching `declared` mark is admitted once, then spent.
    assert!(
        ledger
            .admit(&declared_mark, &who, "gate-approve", &digest)
            .is_ok()
    );
    assert!(
        ledger
            .admit(&declared_mark, &who, "gate-approve", &digest)
            .is_err()
    );
}

#[test]
fn ledger_uses_shared_db_clock_to_reject_expired_decision_on_slow_instance() {
    use crate::person::{ActorRef, DecisionFor, DecisionLedger};
    use crate::shared::person::{NewDecision, NewLogin, PersonStore, SqlitePerson, Verified};
    let dir = tempfile::tempdir().unwrap_or_else(|_| panic!("a temporary directory"));
    let store = Arc::new(SqlitePerson::new(&dir.path().join("person.sqlite3"), 1_000));
    let nonces = Arc::new(crate::shared::nonces::SqliteNonces::new(
        &dir.path().join("nonces.sqlite3"),
        1_000,
    ));
    let who = DecisionFor {
        actor: ActorRef {
            kind: afd::ActorKind::Agent,
            id: Some("corp/client".into()),
            on_behalf_of: Some("corp/ada".into()),
        },
        client_id: Some("client".into()),
        issuer: Some("as".into()),
        namespace: "corp".into(),
        subject: "ada".into(),
    };
    let created_ms = 1_700_000_000_000_i64;
    let expires_ms = created_ms + 60_000;
    let id = random_id().unwrap_or_default();
    let digest = "d".repeat(43);
    fn ok<T>(result: Result<T, SharedError>) -> T {
        result.unwrap_or_else(|_| panic!("the store"))
    }
    ok(store.create(
        &NewDecision {
            id: id.clone(),
            for_: who.clone(),
            command: "gate-approve".into(),
            input_digest: digest.clone(),
            properties: Map::new(),
            spaces: Vec::new(),
            chain: Vec::new(),
            trace_id: None,
            created_ms,
            expires_ms,
            binding: None,
        },
        created_ms,
    ));
    ok(store.start_login(
        &NewLogin {
            id: "l".repeat(26),
            decision: id.clone(),
            verifier: "v".into(),
            nonce: "n".into(),
            browser_hash: "ab".repeat(32),
            created_ms,
            expires_ms,
        },
        created_ms,
    ));
    ok(store.take_login(&"l".repeat(26), &"ab".repeat(32), created_ms));
    ok(store.finish_login(
        &"l".repeat(26),
        Some(&Verified {
            auth_time_ms: created_ms,
            acr: "phr".into(),
            level: "verified".into(),
            evidence: None,
            preview_hash: format!("sha256:{}", "0".repeat(64)),
            preview_ok: true,
        }),
    ));
    ok(store.render(
        &crate::shared::person::Render {
            decision: id.clone(),
            login: "l".repeat(26),
            page: 1,
            pages: 1,
            hash: format!("sha256:{}", "0".repeat(64)),
            items: Vec::new(),
            ttl_ms: 60_000,
        },
        created_ms,
    ));
    ok(store.decide(
        &id,
        &"l".repeat(26),
        &"ab".repeat(32),
        &crate::shared::person::Choice {
            page: 1,
            action: crate::shared::person::Action::Approve,
            checked: Vec::new(),
            hash: format!("sha256:{}", "0".repeat(64)),
            max_age_ms: i64::MAX,
        },
        created_ms,
    ));

    // Instance clock is slow (still 30s before expiry), while the shared database clock has
    // already passed `expires_ms`: `Ledger::admit` MUST reject using the shared database clock
    // and NOT spend the decision nonce!
    let slow_instance_clock: Arc<dyn afd::Clock> = Arc::new(afd::fixed_clock(created_ms + 30_000));
    let expired_db_clock: crate::backends::state::SharedClockFn =
        Arc::new(move || Ok(expires_ms + 1_000));
    let expired_ledger = Ledger {
        store: store.clone(),
        nonces: nonces.clone(),
        clock: Arc::clone(&slow_instance_clock),
        shared_clock: Some(expired_db_clock),
    };
    let mark = PersonMark {
        id: id.clone(),
        command: "gate-approve".into(),
        input_digest: digest.clone(),
        surface: Surface::Mcp,
        level: "verified".into(),
        method: "person-page".into(),
        namespace: "corp".into(),
        auth_time: String::new(),
        acr: String::new(),
        at: String::new(),
        excluded: Vec::new(),
        evidence: None,
    };
    assert!(
        expired_ledger
            .admit(&mark, &who, "gate-approve", &digest)
            .is_err(),
        "slow instance must reject a decision expired on the shared DB clock"
    );

    // If the shared database clock fails (outage), admission MUST also fail closed.
    let failing_db_clock: crate::backends::state::SharedClockFn =
        Arc::new(|| Err(umbel_store::StoreError::Io("pg unreachable".into())));
    let failing_ledger = Ledger {
        store: store.clone(),
        nonces: nonces.clone(),
        clock: Arc::clone(&slow_instance_clock),
        shared_clock: Some(failing_db_clock),
    };
    assert!(
        failing_ledger
            .admit(&mark, &who, "gate-approve", &digest)
            .is_err(),
        "shared DB clock failure must fail closed"
    );

    // And because neither rejected call spent the nonce, a live DB clock still admits it once.
    let live_db_clock: crate::backends::state::SharedClockFn =
        Arc::new(move || Ok(created_ms + 45_000));
    let live_ledger = Ledger {
        store,
        nonces,
        clock: slow_instance_clock,
        shared_clock: Some(live_db_clock),
    };
    assert!(
        live_ledger
            .admit(&mark, &who, "gate-approve", &digest)
            .is_ok(),
        "live shared DB clock should admit the unspent decision once"
    );

    // Astra B4: In shared-clock mode, `Ledger::admit` MUST pass `decision.expires_ms` as the
    // distinct `valid_until_ms` deadline into `NonceStore::consume_before` (separate from the
    // longer `SPENT_KEEP_MS` replay retention) and reject if the spend transaction refuses!
    struct RecordingNonces {
        seen: std::sync::Mutex<Option<(i64, i64)>>,
        allow: bool,
    }
    impl crate::shared::nonces::NonceStore for RecordingNonces {
        fn consume(
            &self,
            _key: &str,
            _expires_ms: i64,
            _now_ms: i64,
        ) -> Result<bool, crate::shared::SharedError> {
            panic!("shared Ledger::admit must call consume_before, not plain consume");
        }
        fn consume_before(
            &self,
            _key: &str,
            valid_until_ms: i64,
            keep_until_ms: i64,
            _now_ms: i64,
        ) -> Result<bool, crate::shared::SharedError> {
            *self.seen.lock().unwrap() = Some((valid_until_ms, keep_until_ms));
            Ok(self.allow)
        }
    }
    let rec = Arc::new(RecordingNonces {
        seen: std::sync::Mutex::new(None),
        allow: false,
    });
    let deadline_ledger = Ledger {
        store: live_ledger.store,
        nonces: rec.clone(),
        clock: live_ledger.clock,
        shared_clock: live_ledger.shared_clock,
    };
    assert!(
        deadline_ledger
            .admit(&mark, &who, "gate-approve", &digest)
            .is_err(),
        "refused consume_before MUST reject admission"
    );
    let (valid_until, keep_until) = rec.seen.lock().unwrap().expect("consume_before invoked");
    assert_eq!(valid_until, expires_ms);
    assert!(
        keep_until > valid_until,
        "keep_until ({keep_until}) must exceed valid_until ({valid_until})"
    );
}

#[test]
fn a_shown_input_is_text_of_at_most_2000_characters_with_line_ends() {
    assert!(showable(&json!("It is wrong.\nSee the runbook.\tThanks.")));
    assert!(showable(&json!("x".repeat(2000))));
    assert!(!showable(&json!("x".repeat(2001))));
    assert!(!showable(&json!("a\u{1b}[31mred")));
    assert!(!showable(&json!(["a"])));
}

#[test]
fn a_decision_keeps_ids_only() {
    assert!(keepable(&json!("p-1")));
    assert!(keepable(&json!(3)));
    assert!(keepable(&json!(["a", "b"])));
    assert!(!keepable(&json!({ "text": "x" })));
    assert!(!keepable(&json!("x".repeat(513))));
    assert!(!keepable(&json!("line\nbreak")));
    assert!(!keepable(&json!([1, 2])));
}

#[test]
fn the_shown_preview_drops_controls() {
    assert_eq!(clean("a\u{1b}[31mb\u{202e}c\nd\u{2028}e"), "a[31mbc\nde");
}

#[test]
fn a_preview_answers_one_page_by_section_2s_rules() {
    // Exactly `{ preview }`: one page of one, with no items.
    let one = preview_page_of(&json!({ "preview": "Mulch the beds" }), 1).unwrap();
    assert_eq!((one.page, one.pages, one.items.len()), (1, 1, 0));
    assert!(one.ok);
    assert!(preview_page_of(&json!({ "preview": "Mulch the beds" }), 2).is_none());
    let paged = json!({ "preview": "Review · page 2 of 3", "page": 2, "pages": 3, "items": [
        { "id": "prp-1", "text": "AFFIRM · Mulch beds before the first frost." },
        { "id": "prp-2", "text": "RETIRE · Water at noon." },
    ] });
    let two = preview_page_of(&paged, 2).unwrap();
    assert_eq!(two.items[1].0, "prp-2");
    assert_eq!(two.hash.len(), "sha256:".len() + 64);
    // Another page than asked, or any rule broken: not shown.
    assert!(preview_page_of(&paged, 1).is_none());
    for bad in [
        json!({ "preview": "x", "page": 1 }),
        json!({ "preview": "x", "page": 0, "pages": 1 }),
        json!({ "preview": "x", "page": 2, "pages": 1 }),
        json!({ "preview": "x", "page": 1, "pages": 201 }),
        json!({ "preview": "x", "extra": 1 }),
        json!({ "preview": 3 }),
        json!({ "preview": "x", "items": [{ "id": "a b", "text": "t" }] }),
        json!({ "preview": "x", "items": [{ "id": "", "text": "t" }] }),
        json!({ "preview": "x", "items": [{ "id": "a", "text": "t", "more": 1 }] }),
        json!({ "preview": "x", "items": [{ "id": "a", "text": "t" }, { "id": "a", "text": "u" }] }),
        json!({ "preview": "x", "items": [{ "id": "x".repeat(65), "text": "t" }] }),
        json!({ "preview": "x", "items": (0..101).map(|i| json!({ "id": format!("i{i}"), "text": "t" })).collect::<Vec<_>>() }),
    ] {
        assert!(preview_page_of(&bad, 1).is_none(), "{bad}");
    }
    // The page is cut nowhere: 6000 characters fit, one more does not.
    let full = json!({ "preview": "h", "items": [{ "id": "a", "text": "x".repeat(5999) }] });
    assert!(preview_page_of(&full, 1).is_some());
    let over = json!({ "preview": "hh", "items": [{ "id": "a", "text": "x".repeat(5999) }] });
    assert!(preview_page_of(&over, 1).is_none());
    assert!(preview_page_of(&json!({ "preview": "y".repeat(6001) }), 1).is_none());
}

#[tokio::test]
async fn person_service_spend_enforces_decision_deadline_via_consume_before() {
    // Astra B2: `PersonService::spend` for an approved decision MUST pass `decision.expires_ms`
    // into `NonceStore::consume_before` using `shared_clock` (not host wall clock or plain
    // `consume`) so an approval expiring during the spend wait is refused atomically.
    struct DeadlineNonces {
        seen: std::sync::Mutex<Option<(String, i64, i64, i64)>>,
        allow: bool,
    }
    impl crate::shared::nonces::NonceStore for DeadlineNonces {
        fn consume(
            &self,
            _key: &str,
            _expires_ms: i64,
            _now_ms: i64,
        ) -> Result<bool, crate::shared::SharedError> {
            panic!("approved PersonService::spend must call consume_before, not plain consume");
        }
        fn consume_before(
            &self,
            key: &str,
            valid_until_ms: i64,
            keep_until_ms: i64,
            now_ms: i64,
        ) -> Result<bool, crate::shared::SharedError> {
            *self.seen.lock().unwrap() =
                Some((key.to_owned(), valid_until_ms, keep_until_ms, now_ms));
            Ok(self.allow && valid_until_ms > now_ms)
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let workspace =
        Arc::new(crate::workspace::Workspace::init(dir.path(), Some("spend-test")).unwrap());
    let db_now = Arc::new(std::sync::atomic::AtomicI64::new(1_800_000_000_000));
    let db_now_c = Arc::clone(&db_now);
    let shared_clock: crate::backends::state::SharedClockFn =
        Arc::new(move || Ok(db_now_c.load(std::sync::atomic::Ordering::SeqCst)));

    let rec = Arc::new(DeadlineNonces {
        seen: std::sync::Mutex::new(None),
        allow: true,
    });
    let projector = Arc::new(crate::events::Projector::new(Arc::clone(&workspace)));
    let registry = Arc::new(afd::CommandRegistry::new());
    let service = PersonService {
        workspace: Arc::clone(&workspace),
        registry: Arc::downgrade(&registry),
        store: Arc::new(crate::shared::person::SqlitePerson::new(
            &dir.path().join("state/shared/person.sqlite3"),
            1_000,
        )),
        nonces: rec.clone(),
        limits: Arc::new(std::sync::Mutex::new(None)),
        providers: BTreeMap::new(),
        commands: BTreeMap::new(),
        mcp: HashSet::new(),
        clock: Arc::new(afd::fixed_clock(1_700_000_000_000)),
        shared_clock: Some(shared_clock),
        projector,
        person_key: workspace.person_key().unwrap(),
        relay_key: workspace.relay_key().unwrap(),
        page_url: String::new(),
        public_origin: None,
        local: false,
    };

    // Decision expired at `db_now - 1`: `spend` MUST refuse (return `Ok(false)`), even though host
    // clock (`1_700_000_000_000`) is years earlier.
    let expired_deadline = 1_799_999_999_999_i64;
    assert!(
        !service
            .spend("dec-exp", Some(expired_deadline))
            .await
            .unwrap(),
        "approved spend past decision.expires_ms on shared_clock MUST return false"
    );
    let (key, valid_until, keep_until, seen_now) = rec
        .seen
        .lock()
        .unwrap()
        .clone()
        .expect("consume_before called");
    assert_eq!(key, "person:dec-exp");
    assert_eq!(valid_until, expired_deadline);
    assert_eq!(seen_now, 1_800_000_000_000);
    assert!(keep_until > seen_now);

    // Live decision (`db_now + 60_000`): `spend` succeeds once.
    assert!(
        service
            .spend("dec-live", Some(1_800_000_060_000))
            .await
            .unwrap()
    );
}
