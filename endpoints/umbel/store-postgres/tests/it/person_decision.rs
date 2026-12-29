//! Shared behavior and edge-case fixture for the person decision core across both
//! `umbel-store-embedded` and `umbel-store-postgres` (#4540, D245).
//!
//! Both backends call the single pure decision core in `umbel_store::state::person`
//! (`Decision::apply_render`, `Decision::apply_choice`, `LoginProof::from_snapshot`,
//! `level_agrees`, `VerifiedLogin::is_valid`, `same_digest`). Every case runs identical
//! operations on both stores and requires identical outcomes and persisted `Decision` state.

use serde_json::Map;
use umbel_store::state::{
    DECLARED_LEVEL, DecidedPage, Decision, DecisionStatus, LOCAL_LEVEL, LOCAL_NAMESPACE,
    LoginStart, MAX_DECISION_LIFE_MS, MAX_EXCLUDED, NewDecision, NewLogin, PageAction, PageChoice,
    PersonActorRef, PersonChainEntry, PersonDecisionFor, PersonStore, RenderPage, RenderedPage,
    StateError, VERIFIED_LEVEL, VerifiedLogin,
};
use umbel_store::{ActorKind, Evidence};
use umbel_store_postgres::StateClockMode;

use crate::pair::{EmbeddedState, PgStateEnv};

const T0: i64 = 1_796_200_000_000;
const TTL: i64 = 600_000;

struct Both {
    _dir: tempfile::TempDir,
    embedded: EmbeddedState,
    pg: PgStateEnv,
}

impl Both {
    fn open() -> Self {
        let dir = tempfile::tempdir().expect("tempdir");
        let embedded = EmbeddedState::open(dir.path());
        let pg = PgStateEnv::start(StateClockMode::Caller);
        Self {
            _dir: dir,
            embedded,
            pg,
        }
    }

    fn e(&self) -> &dyn PersonStore {
        &self.embedded.person
    }

    fn p(&self) -> &dyn PersonStore {
        &*self.pg.stores.person
    }

    fn create(&self, d: &NewDecision, now_ms: i64) {
        self.e().create(d, now_ms).expect("embedded create");
        self.p().create(d, now_ms).expect("postgres create");
    }

    fn start_login(&self, login: &NewLogin, now_ms: i64) -> LoginStart {
        let e = self
            .e()
            .start_login(login, now_ms)
            .expect("embedded start_login");
        let p = self
            .p()
            .start_login(login, now_ms)
            .expect("postgres start_login");
        assert_eq!(e, p, "start_login mismatch for {}", login.id);
        e
    }

    fn take_login(&self, id: &str, browser_hash: &str, now_ms: i64) -> bool {
        let e = self
            .e()
            .take_login(id, browser_hash, now_ms)
            .expect("embedded take_login");
        let p = self
            .p()
            .take_login(id, browser_hash, now_ms)
            .expect("postgres take_login");
        assert_eq!(
            e.as_ref().map(|l| (&l.id, &l.decision, l.status)),
            p.as_ref().map(|l| (&l.id, &l.decision, l.status)),
            "take_login mismatch for {id}"
        );
        e.is_some()
    }

    fn finish_login(
        &self,
        id: &str,
        verified: Option<&VerifiedLogin>,
    ) -> Result<bool, &'static str> {
        let e = self.e().finish_login(id, verified);
        let p = self.p().finish_login(id, verified);
        match (e, p) {
            (Ok(ev), Ok(pv)) => {
                assert_eq!(ev, pv, "finish_login bool mismatch for {id}");
                Ok(ev)
            }
            (Err(ee), Err(pe)) => {
                assert_eq!(
                    error_kind(&ee),
                    error_kind(&pe),
                    "finish_login error kind mismatch for {id}: embedded={ee:?} postgres={pe:?}"
                );
                Err(error_kind(&ee))
            }
            (e, p) => panic!("finish_login mismatch for {id}: embedded={e:?} postgres={p:?}"),
        }
    }

    fn verified_login(&self, decision: &str, login: &str, browser: &str, now_ms: i64) -> bool {
        let e = self
            .e()
            .verified_login(decision, login, browser, now_ms)
            .expect("embedded verified_login");
        let p = self
            .p()
            .verified_login(decision, login, browser, now_ms)
            .expect("postgres verified_login");
        assert_eq!(
            e, p,
            "verified_login mismatch for decision={decision} login={login}"
        );
        e
    }

    fn render(&self, req: &RenderPage, now_ms: i64) -> RenderedPage {
        let e = self.e().render(req, now_ms).expect("embedded render");
        let p = self.p().render(req, now_ms).expect("postgres render");
        assert_same_rendered(&e, &p);
        self.assert_stored_match(&req.decision);
        e
    }

    fn decide(
        &self,
        decision: &str,
        login: &str,
        browser: &str,
        choice: &PageChoice,
        now_ms: i64,
    ) -> DecidedPage {
        let e = self
            .e()
            .decide(decision, login, browser, choice, now_ms)
            .expect("embedded decide");
        let p = self
            .p()
            .decide(decision, login, browser, choice, now_ms)
            .expect("postgres decide");
        assert_same_decided(&e, &p);
        if let DecidedPage::Recorded(ref d) = e {
            let stored = self.assert_stored_match(decision).expect("stored decision");
            assert_same_decision(d, &stored);
        } else {
            self.assert_stored_match(decision);
        }
        e
    }

    fn decide_local(&self, decision: &str, choice: &PageChoice, now_ms: i64) -> DecidedPage {
        let e = self
            .e()
            .decide_local(decision, choice, now_ms)
            .expect("embedded decide_local");
        let p = self
            .p()
            .decide_local(decision, choice, now_ms)
            .expect("postgres decide_local");
        assert_same_decided(&e, &p);
        if let DecidedPage::Recorded(ref d) = e {
            let stored = self.assert_stored_match(decision).expect("stored decision");
            assert_same_decision(d, &stored);
        } else {
            self.assert_stored_match(decision);
        }
        e
    }

    fn assert_stored_match(&self, id: &str) -> Option<Decision> {
        let e = self.e().decision(id).expect("embedded decision");
        let p = self.p().decision(id).expect("postgres decision");
        match (&e, &p) {
            (Some(ed), Some(pd)) => assert_same_decision(ed, pd),
            (None, None) => {}
            _ => {
                panic!("stored decision presence mismatch for {id}: embedded={e:?} postgres={p:?}")
            }
        }
        e
    }

    fn seed_verified_login(
        &self,
        decision_id: &str,
        login_id: &str,
        browser: &str,
        at_ms: i64,
        verified: &VerifiedLogin,
    ) {
        assert_eq!(
            self.start_login(&new_login(login_id, decision_id, browser, at_ms), at_ms),
            LoginStart::Started
        );
        assert!(self.take_login(login_id, browser, at_ms + 1));
        assert_eq!(self.finish_login(login_id, Some(verified)), Ok(true));
    }
}

fn error_kind(error: &StateError) -> &'static str {
    match error {
        StateError::Timeout { .. } => "Timeout",
        StateError::Unavailable { .. } => "Unavailable",
        StateError::Invalid(_) => "Invalid",
        StateError::Conflict(_) => "Conflict",
        StateError::Corrupt { .. } => "Corrupt",
        StateError::Failed { .. } => "Failed",
        _ => "Other",
    }
}

fn assert_same_decision(a: &Decision, b: &Decision) {
    assert_eq!(a.id, b.id, "id");
    assert_eq!(a.for_, b.for_, "for_");
    assert_eq!(a.command, b.command, "command");
    assert_eq!(a.input_digest, b.input_digest, "input_digest");
    assert_eq!(a.properties, b.properties, "properties");
    assert_eq!(a.spaces, b.spaces, "spaces");
    assert_eq!(a.chain, b.chain, "chain");
    assert_eq!(a.trace_id, b.trace_id, "trace_id");
    assert_eq!(a.created_ms, b.created_ms, "created_ms");
    assert_eq!(a.expires_ms, b.expires_ms, "expires_ms");
    assert_eq!(a.status, b.status, "status");
    assert_eq!(a.decided_ms, b.decided_ms, "decided_ms");
    assert_eq!(a.auth_time_ms, b.auth_time_ms, "auth_time_ms");
    assert_eq!(a.acr, b.acr, "acr");
    assert_eq!(a.level, b.level, "level");
    assert_eq!(a.evidence, b.evidence, "evidence");
    assert_eq!(a.preview_hash, b.preview_hash, "preview_hash");
    assert_eq!(a.pages_total, b.pages_total, "pages_total");
    assert_eq!(a.pages, b.pages, "pages");
    assert_eq!(a.excluded, b.excluded, "excluded");
    assert_eq!(a.binding, b.binding, "binding");
}

fn assert_same_rendered(a: &RenderedPage, b: &RenderedPage) {
    match (a, b) {
        (RenderedPage::Recorded(da), RenderedPage::Recorded(db)) => assert_same_decision(da, db),
        (RenderedPage::Changed, RenderedPage::Changed)
        | (RenderedPage::Duplicate, RenderedPage::Duplicate)
        | (RenderedPage::Gone, RenderedPage::Gone) => {}
        _ => panic!("render outcome mismatch: embedded={a:?} postgres={b:?}"),
    }
}

fn assert_same_decided(a: &DecidedPage, b: &DecidedPage) {
    match (a, b) {
        (DecidedPage::Recorded(da), DecidedPage::Recorded(db)) => assert_same_decision(da, db),
        (DecidedPage::Moved(pa), DecidedPage::Moved(pb)) => assert_eq!(pa, pb, "moved target"),
        (DecidedPage::Changed, DecidedPage::Changed)
        | (DecidedPage::Refused, DecidedPage::Refused)
        | (DecidedPage::Stale, DecidedPage::Stale) => {}
        _ => panic!("decide outcome mismatch: embedded={a:?} postgres={b:?}"),
    }
}

fn hosted_decision(id: &str, created_ms: i64) -> NewDecision {
    NewDecision {
        id: id.to_owned(),
        for_: PersonDecisionFor {
            actor: PersonActorRef {
                kind: ActorKind::Agent,
                id: Some("corp/bot".to_owned()),
                on_behalf_of: Some("corp/ada".to_owned()),
            },
            client_id: Some("cli-1".to_owned()),
            issuer: Some("okta".to_owned()),
            namespace: "corp".to_owned(),
            subject: "ada".to_owned(),
        },
        command: "doc-delete".to_owned(),
        input_digest: format!("sha256:in-{id}"),
        properties: Map::new(),
        spaces: vec!["main".to_owned()],
        chain: vec![PersonChainEntry {
            kind: ActorKind::Service,
            id: "corp/gw".to_owned(),
        }],
        trace_id: Some(format!("tr-{id}")),
        created_ms,
        expires_ms: created_ms + TTL,
        binding: Some("mac-1".to_owned()),
    }
}

fn local_decision(id: &str, created_ms: i64) -> NewDecision {
    NewDecision {
        id: id.to_owned(),
        for_: PersonDecisionFor {
            actor: PersonActorRef {
                kind: ActorKind::Human,
                id: None,
                on_behalf_of: None,
            },
            client_id: None,
            issuer: None,
            namespace: LOCAL_NAMESPACE.to_owned(),
            subject: "ada".to_owned(),
        },
        command: "doc-delete".to_owned(),
        input_digest: format!("sha256:local-{id}"),
        properties: Map::new(),
        spaces: vec!["main".to_owned()],
        chain: Vec::new(),
        trace_id: Some(format!("tr-{id}")),
        created_ms,
        expires_ms: created_ms + TTL,
        binding: None,
    }
}

fn new_login(id: &str, decision: &str, browser: &str, created_ms: i64) -> NewLogin {
    NewLogin {
        id: id.to_owned(),
        decision: decision.to_owned(),
        verifier: format!("v-{id}"),
        nonce: format!("n-{id}"),
        browser_hash: browser.to_owned(),
        created_ms,
        expires_ms: created_ms + TTL,
    }
}

fn verified_proof(auth_time_ms: i64, preview_hash: &str) -> VerifiedLogin {
    VerifiedLogin {
        auth_time_ms,
        acr: "mfa".to_owned(),
        level: VERIFIED_LEVEL.to_owned(),
        evidence: None,
        preview_hash: preview_hash.to_owned(),
        preview_ok: true,
    }
}

fn valid_evidence() -> Evidence {
    Evidence {
        rule: "entra-passkey".to_owned(),
        acr_claim: "acrs".to_owned(),
        amr: vec!["fido".to_owned(), "mfa".to_owned()],
    }
}

fn render_req(
    decision: &str,
    login: &str,
    page: u32,
    pages: u32,
    hash: &str,
    items: &[&str],
    ttl_ms: i64,
) -> RenderPage {
    RenderPage {
        decision: decision.to_owned(),
        login: login.to_owned(),
        page,
        pages,
        hash: hash.to_owned(),
        items: items.iter().map(|s| (*s).to_owned()).collect(),
        ttl_ms,
    }
}

#[test]
fn render_transitions_and_expiry_cap_match() {
    let both = Both::open();

    // Missing decision -> Gone.
    assert!(matches!(
        both.render(
            &render_req("missing", "l0", 1, 1, "sha256:h1", &["a"], TTL),
            T0
        ),
        RenderedPage::Gone
    ));

    both.create(&hosted_decision("dec-r", T0), T0);
    both.create(&hosted_decision("dec-other", T0), T0);
    both.seed_verified_login(
        "dec-r",
        "log-r",
        "br-1",
        T0 + 1,
        &verified_proof(T0 + 1, "sha256:first"),
    );
    both.seed_verified_login(
        "dec-other",
        "log-other",
        "br-1",
        T0 + 1,
        &verified_proof(T0 + 1, "sha256:other"),
    );

    // Exact expiry boundary (`now_ms == expires_ms`) -> Gone.
    assert!(matches!(
        both.render(
            &render_req("dec-r", "log-r", 1, 2, "sha256:p1", &["a"], TTL),
            T0 + TTL
        ),
        RenderedPage::Gone
    ));

    // Out-of-order render (page 2 then page 1) sorts pages and extends decision + matching login.
    let r2 = both.render(
        &render_req("dec-r", "log-r", 2, 2, "sha256:p2", &["c", "d"], TTL),
        T0 + 100_000,
    );
    let RenderedPage::Recorded(d2) = r2 else {
        panic!("expected Recorded for page 2, got {r2:?}");
    };
    assert_eq!(d2.expires_ms, T0 + 100_000 + TTL);
    assert_eq!(d2.pages_total, Some(2));
    assert_eq!(d2.pages.len(), 1);
    assert_eq!(d2.pages[0].page, 2);
    // Matching login's expiry moved past the original decision expiry.
    assert!(both.verified_login("dec-r", "log-r", "br-1", T0 + TTL + 1));

    // Extend `dec-other` without touching `log-other` so `dec-other` stays live at `T0 + TTL + 1`;
    // that way `verified_login` below genuinely checks that rendering `dec-r` with `log-other` did
    // not extend `log-other`'s own expiry.
    assert!(matches!(
        both.render(
            &render_req("dec-other", "", 1, 1, "sha256:other1", &["z"], TTL),
            T0 + 100_000,
        ),
        RenderedPage::Recorded(_)
    ));

    // Render page 1 with a shorter ttl_ms: expires_ms never shrinks, and pages sort [1, 2].
    // Passing another decision's login id does not fail and does not extend that unrelated login.
    let r1 = both.render(
        &render_req("dec-r", "log-other", 1, 2, "sha256:p1", &["a", "b"], 1_000),
        T0 + 100_001,
    );
    let RenderedPage::Recorded(d1) = r1 else {
        panic!("expected Recorded for page 1, got {r1:?}");
    };
    assert_eq!(d1.expires_ms, T0 + 100_000 + TTL);
    assert_eq!(
        d1.pages.iter().map(|s| s.page).collect::<Vec<_>>(),
        vec![1, 2]
    );
    // `dec-other` is still live at `T0 + TTL + 1`, so `false` proves `log-other` was NOT extended.
    assert!(!both.verified_login("dec-other", "log-other", "br-1", T0 + TTL + 1));

    // Re-rendering page 1 with the same hash is allowed (not a duplicate with itself).
    assert!(matches!(
        both.render(
            &render_req("dec-r", "log-r", 1, 2, "sha256:p1", &["a", "b"], TTL),
            T0 + 150_000
        ),
        RenderedPage::Recorded(_)
    ));

    // Duplicate item across pages -> Duplicate, and existing state is untouched.
    let before_dup = both.assert_stored_match("dec-r").expect("dec-r");
    assert!(matches!(
        both.render(
            &render_req("dec-r", "log-r", 1, 2, "sha256:p1", &["a", "c"], TTL),
            T0 + 160_000
        ),
        RenderedPage::Duplicate
    ));
    let after_dup = both.assert_stored_match("dec-r").expect("dec-r");
    assert_same_decision(&before_dup, &after_dup);

    // Record an exclusion via Next, then trigger Changed via page-hash drift: pages & excluded clear
    // and expires_ms is NOT extended.
    assert!(matches!(
        both.decide(
            "dec-r",
            "log-r",
            "br-1",
            &PageChoice {
                page: 1,
                action: PageAction::Next,
                checked: vec![0],
                hash: "sha256:p1".to_owned(),
                max_age_ms: TTL,
            },
            T0 + 165_000,
        ),
        DecidedPage::Moved(2)
    ));
    let exp_before_change = both.assert_stored_match("dec-r").expect("dec-r").expires_ms;
    assert!(matches!(
        both.render(
            &render_req(
                "dec-r",
                "log-r",
                1,
                2,
                "sha256:p1-changed",
                &["a", "b"],
                TTL
            ),
            T0 + 200_000
        ),
        RenderedPage::Changed
    ));
    let cleared = both.assert_stored_match("dec-r").expect("dec-r");
    assert_eq!(cleared.pages_total, None);
    assert!(cleared.pages.is_empty());
    assert!(cleared.excluded.is_empty());
    assert_eq!(cleared.expires_ms, exp_before_change);

    // Re-render page 1 of 2, then trigger Changed via pages_total drift (2 -> 3).
    assert!(matches!(
        both.render(
            &render_req("dec-r", "log-r", 1, 2, "sha256:p1v2", &["a"], TTL),
            T0 + 210_000
        ),
        RenderedPage::Recorded(_)
    ));
    assert!(matches!(
        both.render(
            &render_req("dec-r", "log-r", 2, 3, "sha256:p2v2", &["b"], TTL),
            T0 + 220_000
        ),
        RenderedPage::Changed
    ));
    let cleared_again = both.assert_stored_match("dec-r").expect("dec-r");
    assert_eq!(cleared_again.pages_total, None);
    assert!(cleared_again.pages.is_empty());

    // Expiry extension caps at `created_ms + MAX_DECISION_LIFE_MS` even with a huge ttl_ms.
    assert!(matches!(
        both.render(
            &render_req(
                "dec-r",
                "log-r",
                1,
                1,
                "sha256:cap",
                &["a"],
                MAX_DECISION_LIFE_MS
            ),
            T0 + 225_000,
        ),
        RenderedPage::Recorded(_)
    ));
    let capped = both.assert_stored_match("dec-r").expect("dec-r");
    assert_eq!(capped.expires_ms, T0 + MAX_DECISION_LIFE_MS);

    // Still live 1 ms before the cap, and rendering there stays capped at `created_ms + 24h`.
    assert!(matches!(
        both.render(
            &render_req("dec-r", "log-r", 1, 1, "sha256:cap", &["a"], TTL),
            T0 + MAX_DECISION_LIFE_MS - 1
        ),
        RenderedPage::Recorded(_)
    ));
    let still_capped = both.assert_stored_match("dec-r").expect("dec-r");
    assert_eq!(still_capped.expires_ms, T0 + MAX_DECISION_LIFE_MS);

    // At `created_ms + MAX_DECISION_LIFE_MS`, the decision is expired -> Gone.
    assert!(matches!(
        both.render(
            &render_req("dec-r", "log-r", 1, 1, "sha256:cap", &["a"], TTL),
            T0 + MAX_DECISION_LIFE_MS
        ),
        RenderedPage::Gone
    ));
}

#[test]
fn page_navigation_and_excluded_items_match() {
    let both = Both::open();

    both.create(&hosted_decision("dec-nav", T0), T0);
    both.seed_verified_login(
        "dec-nav",
        "log-nav",
        "br-1",
        T0 + 1,
        &verified_proof(T0 + 1, "sha256:n1"),
    );

    assert!(matches!(
        both.render(
            &render_req(
                "dec-nav",
                "log-nav",
                1,
                3,
                "sha256:n1",
                &["a", "b", "c"],
                TTL
            ),
            T0 + 2
        ),
        RenderedPage::Recorded(_)
    ));
    assert!(matches!(
        both.render(
            &render_req("dec-nav", "log-nav", 2, 3, "sha256:n2", &["d", "e"], TTL),
            T0 + 3
        ),
        RenderedPage::Recorded(_)
    ));
    assert!(matches!(
        both.render(
            &render_req("dec-nav", "log-nav", 3, 3, "sha256:n3", &["f"], TTL),
            T0 + 4
        ),
        RenderedPage::Recorded(_)
    ));

    // Previous on page 1 -> Changed.
    assert!(matches!(
        both.decide(
            "dec-nav",
            "log-nav",
            "br-1",
            &PageChoice {
                page: 1,
                action: PageAction::Previous,
                checked: vec![0, 1, 2],
                hash: "sha256:n1".to_owned(),
                max_age_ms: TTL,
            },
            T0 + 5,
        ),
        DecidedPage::Changed
    ));

    // Next on last page -> Changed.
    assert!(matches!(
        both.decide(
            "dec-nav",
            "log-nav",
            "br-1",
            &PageChoice {
                page: 3,
                action: PageAction::Next,
                checked: vec![0],
                hash: "sha256:n3".to_owned(),
                max_age_ms: TTL,
            },
            T0 + 6,
        ),
        DecidedPage::Changed
    ));

    // Wrong page hash -> Changed.
    assert!(matches!(
        both.decide(
            "dec-nav",
            "log-nav",
            "br-1",
            &PageChoice {
                page: 1,
                action: PageAction::Next,
                checked: vec![0],
                hash: "sha256:wrong".to_owned(),
                max_age_ms: TTL,
            },
            T0 + 7,
        ),
        DecidedPage::Changed
    ));

    // Duplicate checked index -> Changed.
    assert!(matches!(
        both.decide(
            "dec-nav",
            "log-nav",
            "br-1",
            &PageChoice {
                page: 1,
                action: PageAction::Next,
                checked: vec![0, 0],
                hash: "sha256:n1".to_owned(),
                max_age_ms: TTL,
            },
            T0 + 8,
        ),
        DecidedPage::Changed
    ));

    // Out-of-bounds checked index -> Changed.
    assert!(matches!(
        both.decide(
            "dec-nav",
            "log-nav",
            "br-1",
            &PageChoice {
                page: 1,
                action: PageAction::Next,
                checked: vec![3],
                hash: "sha256:n1".to_owned(),
                max_age_ms: TTL,
            },
            T0 + 9,
        ),
        DecidedPage::Changed
    ));

    // Next from 1 -> 2 excludes ["b", "c"] and keeps login verified.
    assert!(matches!(
        both.decide(
            "dec-nav",
            "log-nav",
            "br-1",
            &PageChoice {
                page: 1,
                action: PageAction::Next,
                checked: vec![0],
                hash: "sha256:n1".to_owned(),
                max_age_ms: TTL,
            },
            T0 + 10,
        ),
        DecidedPage::Moved(2)
    ));
    assert_eq!(
        both.assert_stored_match("dec-nav")
            .expect("dec-nav")
            .excluded,
        vec!["b", "c"]
    );
    assert!(both.verified_login("dec-nav", "log-nav", "br-1", T0 + 11));

    // Previous from 2 -> 1 adds "d" from page 2.
    assert!(matches!(
        both.decide(
            "dec-nav",
            "log-nav",
            "br-1",
            &PageChoice {
                page: 2,
                action: PageAction::Previous,
                checked: vec![1],
                hash: "sha256:n2".to_owned(),
                max_age_ms: TTL,
            },
            T0 + 12,
        ),
        DecidedPage::Moved(1)
    ));
    assert_eq!(
        both.assert_stored_match("dec-nav")
            .expect("dec-nav")
            .excluded,
        vec!["b", "c", "d"]
    );

    // Re-visiting page 1 and checking "a" and "b" removes "b", leaving ["d", "c"].
    assert!(matches!(
        both.decide(
            "dec-nav",
            "log-nav",
            "br-1",
            &PageChoice {
                page: 1,
                action: PageAction::Next,
                checked: vec![0, 1],
                hash: "sha256:n1".to_owned(),
                max_age_ms: TTL,
            },
            T0 + 13,
        ),
        DecidedPage::Moved(2)
    ));
    assert_eq!(
        both.assert_stored_match("dec-nav")
            .expect("dec-nav")
            .excluded,
        vec!["d", "c"]
    );

    // MAX_EXCLUDED boundary: 2001 excluded items -> Changed; 2000 excluded items -> Recorded.
    both.create(&local_decision("dec-max", T0), T0);
    let many_items: Vec<String> = (0..=MAX_EXCLUDED).map(|i| format!("item-{i}")).collect();
    assert!(matches!(
        both.render(
            &RenderPage {
                decision: "dec-max".to_owned(),
                login: String::new(),
                page: 1,
                pages: 1,
                hash: "sha256:many".to_owned(),
                items: many_items,
                ttl_ms: TTL,
            },
            T0 + 1,
        ),
        RenderedPage::Recorded(_)
    ));
    // Unchecking all 2001 items exceeds MAX_EXCLUDED -> Changed.
    assert!(matches!(
        both.decide_local(
            "dec-max",
            &PageChoice {
                page: 1,
                action: PageAction::Approve,
                checked: Vec::new(),
                hash: "sha256:many".to_owned(),
                max_age_ms: 0,
            },
            T0 + 2,
        ),
        DecidedPage::Changed
    ));
    // Checking 1 item leaves exactly MAX_EXCLUDED (2000) excluded items -> Recorded.
    let approved = both.decide_local(
        "dec-max",
        &PageChoice {
            page: 1,
            action: PageAction::Approve,
            checked: vec![0],
            hash: "sha256:many".to_owned(),
            max_age_ms: 0,
        },
        T0 + 3,
    );
    let DecidedPage::Recorded(d) = approved else {
        panic!("expected Recorded at MAX_EXCLUDED boundary, got {approved:?}");
    };
    assert_eq!(d.status, DecisionStatus::Approved);
    assert_eq!(d.excluded.len(), MAX_EXCLUDED);
}

#[test]
fn decide_hosted_local_stale_and_decline_match() {
    let both = Both::open();

    // 1. Hosted decision: guard order (!current before Stale; Stale before !every_page_seen) and
    //    exact max_age_ms boundary. Also seed a second verified login to test deciding an already-
    //    decided hosted decision with a live, unspent proof.
    both.create(&hosted_decision("dec-h", T0), T0);
    both.seed_verified_login(
        "dec-h",
        "log-h",
        "br-1",
        T0 + 10,
        &verified_proof(T0 + 10, "sha256:h-first"),
    );
    both.seed_verified_login(
        "dec-h",
        "log-h2",
        "br-1",
        T0 + 12,
        &verified_proof(T0 + 12, "sha256:h-first"),
    );
    assert!(matches!(
        both.render(
            &render_req("dec-h", "log-h", 1, 2, "sha256:h1", &["x", "omit"], TTL),
            T0 + 15
        ),
        RenderedPage::Recorded(_)
    ));

    // Hosted decision refused on local path.
    assert!(matches!(
        both.decide_local(
            "dec-h",
            &PageChoice {
                page: 1,
                action: PageAction::Decline,
                checked: Vec::new(),
                hash: "sha256:h1".to_owned(),
                max_age_ms: TTL,
            },
            T0 + 16,
        ),
        DecidedPage::Refused
    ));

    // Wrong hash + stale auth_time -> Changed (!current checked before Stale).
    assert!(matches!(
        both.decide(
            "dec-h",
            "log-h",
            "br-1",
            &PageChoice {
                page: 1,
                action: PageAction::Approve,
                checked: vec![0],
                hash: "sha256:bad".to_owned(),
                max_age_ms: 5,
            },
            T0 + 100,
        ),
        DecidedPage::Changed
    ));

    // Matching hash + stale auth_time + missing page 2 -> Stale (Stale checked before every_page_seen).
    assert!(matches!(
        both.decide(
            "dec-h",
            "log-h",
            "br-1",
            &PageChoice {
                page: 1,
                action: PageAction::Approve,
                checked: vec![0],
                hash: "sha256:h1".to_owned(),
                max_age_ms: 89, // (T0 + 100) - (T0 + 10) = 90 > 89
            },
            T0 + 100,
        ),
        DecidedPage::Stale
    ));
    let pending = both.assert_stored_match("dec-h").expect("dec-h");
    assert_eq!(pending.status, DecisionStatus::Pending);
    assert_eq!(pending.excluded, vec!["omit"]);
    // Login was NOT spent by Stale.
    assert!(both.verified_login("dec-h", "log-h", "br-1", T0 + 100));

    // Fresh auth_time + missing page 2 -> Changed.
    assert!(matches!(
        both.decide(
            "dec-h",
            "log-h",
            "br-1",
            &PageChoice {
                page: 1,
                action: PageAction::Approve,
                checked: vec![0],
                hash: "sha256:h1".to_owned(),
                max_age_ms: 90,
            },
            T0 + 100,
        ),
        DecidedPage::Changed
    ));

    // Render page 2, then Approve at exact max_age_ms boundary (`now - auth_time == max_age_ms`).
    assert!(matches!(
        both.render(
            &render_req("dec-h", "log-h", 2, 2, "sha256:h2", &["y"], TTL),
            T0 + 100
        ),
        RenderedPage::Recorded(_)
    ));
    let approved = both.decide(
        "dec-h",
        "log-h",
        "br-1",
        &PageChoice {
            page: 2,
            action: PageAction::Approve,
            checked: Vec::new(),
            hash: "sha256:h2".to_owned(),
            max_age_ms: 90, // (T0 + 100) - (T0 + 10) == 90
        },
        T0 + 100,
    );
    let DecidedPage::Recorded(d) = approved else {
        panic!("expected Approved at exact max_age_ms boundary, got {approved:?}");
    };
    assert_eq!(d.status, DecisionStatus::Approved);
    assert_eq!(d.decided_ms, Some(T0 + 100));
    assert_eq!(d.auth_time_ms, Some(T0 + 10));
    assert_eq!(d.acr.as_deref(), Some("mfa"));
    assert_eq!(d.level.as_deref(), Some(VERIFIED_LEVEL));
    assert_eq!(d.level(), VERIFIED_LEVEL);
    assert_eq!(d.evidence, None);
    assert_eq!(d.preview_hash.as_deref(), Some("sha256:h2"));
    assert_eq!(d.excluded, vec!["omit", "y"]);
    // A second live, verified login cannot re-decide an already-approved hosted decision.
    let approved_snapshot = both.assert_stored_match("dec-h").expect("dec-h");
    assert!(matches!(
        both.decide(
            "dec-h",
            "log-h2",
            "br-1",
            &PageChoice {
                page: 2,
                action: PageAction::Decline,
                checked: Vec::new(),
                hash: "sha256:h2".to_owned(),
                max_age_ms: TTL,
            },
            T0 + 101,
        ),
        DecidedPage::Refused
    ));
    assert_same_decision(
        &approved_snapshot,
        &both.assert_stored_match("dec-h").expect("dec-h"),
    );
    // Subsequent render on decided decision -> Gone.
    assert!(matches!(
        both.render(
            &render_req("dec-h", "log-h", 1, 2, "sha256:h1", &["x"], TTL),
            T0 + 101
        ),
        RenderedPage::Gone
    ));

    // 2. Hosted Decline without any rendered page, even with stale auth_time -> falls back to
    //    login's preview_hash.
    both.create(&hosted_decision("dec-d1", T0), T0);
    both.seed_verified_login(
        "dec-d1",
        "log-d1",
        "br-1",
        T0 + 1,
        &verified_proof(T0 + 1, "sha256:login-preview"),
    );
    let declined_unrendered = both.decide(
        "dec-d1",
        "log-d1",
        "br-1",
        &PageChoice {
            page: 1,
            action: PageAction::Decline,
            checked: Vec::new(),
            hash: "sha256:ignored-choice-hash".to_owned(),
            max_age_ms: 1, // stale, ignored on Decline
        },
        T0 + 500,
    );
    let DecidedPage::Recorded(d) = declined_unrendered else {
        panic!("expected Declined without rendered page, got {declined_unrendered:?}");
    };
    assert_eq!(d.status, DecisionStatus::Declined);
    assert_eq!(d.preview_hash.as_deref(), Some("sha256:login-preview"));
    assert!(d.excluded.is_empty());

    // 3. Hosted Decline on a rendered page with mismatched choice.hash -> uses seen.hash and
    //    preserves prior excluded list without recomputing from choice.checked.
    both.create(&hosted_decision("dec-d2", T0), T0);
    both.seed_verified_login(
        "dec-d2",
        "log-d2",
        "br-1",
        T0 + 1,
        &verified_proof(T0 + 1, "sha256:login-first"),
    );
    assert!(matches!(
        both.render(
            &render_req("dec-d2", "log-d2", 1, 2, "sha256:seen1", &["a", "b"], TTL),
            T0 + 2
        ),
        RenderedPage::Recorded(_)
    ));
    assert!(matches!(
        both.decide(
            "dec-d2",
            "log-d2",
            "br-1",
            &PageChoice {
                page: 1,
                action: PageAction::Next,
                checked: vec![0],
                hash: "sha256:seen1".to_owned(),
                max_age_ms: TTL,
            },
            T0 + 3,
        ),
        DecidedPage::Moved(2)
    ));
    let declined_rendered = both.decide(
        "dec-d2",
        "log-d2",
        "br-1",
        &PageChoice {
            page: 1,
            action: PageAction::Decline,
            checked: vec![0, 1], // ignored on Decline
            hash: "sha256:mismatched".to_owned(),
            max_age_ms: 0,
        },
        T0 + 10,
    );
    let DecidedPage::Recorded(d) = declined_rendered else {
        panic!("expected Declined on rendered page, got {declined_rendered:?}");
    };
    assert_eq!(d.status, DecisionStatus::Declined);
    assert_eq!(d.preview_hash.as_deref(), Some("sha256:seen1"));
    assert_eq!(d.excluded, vec!["b"]);

    // 4. Local decision: refused on hosted `decide` (even with a verified login for it!), and
    //    local Decline without a rendered page records `choice.hash`.
    both.create(&local_decision("dec-loc", T0), T0);
    both.seed_verified_login(
        "dec-loc",
        "log-loc",
        "br-1",
        T0 + 1,
        &verified_proof(T0 + 1, "sha256:loc-login"),
    );
    assert!(matches!(
        both.decide(
            "dec-loc",
            "log-loc",
            "br-1",
            &PageChoice {
                page: 1,
                action: PageAction::Decline,
                checked: Vec::new(),
                hash: "sha256:loc-choice".to_owned(),
                max_age_ms: TTL,
            },
            T0 + 2,
        ),
        DecidedPage::Refused
    ));
    let local_declined = both.decide_local(
        "dec-loc",
        &PageChoice {
            page: 1,
            action: PageAction::Decline,
            checked: Vec::new(),
            hash: "sha256:loc-choice".to_owned(),
            max_age_ms: 0,
        },
        T0 + 3,
    );
    let DecidedPage::Recorded(d) = local_declined else {
        panic!("expected local Declined, got {local_declined:?}");
    };
    assert_eq!(d.status, DecisionStatus::Declined);
    assert_eq!(d.preview_hash.as_deref(), Some("sha256:loc-choice"));
    assert_eq!(d.auth_time_ms, None);
    assert_eq!(d.acr, None);
    assert_eq!(d.level, None);
    assert_eq!(d.evidence, None);
    assert_eq!(d.level(), LOCAL_LEVEL);

    // 5. Local decision already decided -> second decide_local is Refused with state unchanged.
    let decided_local_snapshot = both.assert_stored_match("dec-loc").expect("dec-loc");
    assert!(matches!(
        both.decide_local(
            "dec-loc",
            &PageChoice {
                page: 1,
                action: PageAction::Approve,
                checked: Vec::new(),
                hash: "sha256:loc-choice".to_owned(),
                max_age_ms: 0,
            },
            T0 + 4,
        ),
        DecidedPage::Refused
    ));
    assert_same_decision(
        &decided_local_snapshot,
        &both.assert_stored_match("dec-loc").expect("dec-loc"),
    );

    // 6. Expired local decision at exact expiry boundary (`now_ms == expires_ms`) -> Refused with
    //    state unchanged (reaches `apply_choice`'s `!live(now_ms)` guard without login masking).
    both.create(&local_decision("dec-loc-exp", T0), T0);
    assert!(matches!(
        both.render(
            &render_req("dec-loc-exp", "", 1, 1, "sha256:exp1", &["a"], TTL),
            T0,
        ),
        RenderedPage::Recorded(_)
    ));
    let pending_exp_snapshot = both
        .assert_stored_match("dec-loc-exp")
        .expect("dec-loc-exp");
    assert!(matches!(
        both.decide_local(
            "dec-loc-exp",
            &PageChoice {
                page: 1,
                action: PageAction::Approve,
                checked: vec![0],
                hash: "sha256:exp1".to_owned(),
                max_age_ms: 0,
            },
            T0 + TTL,
        ),
        DecidedPage::Refused
    ));
    assert_same_decision(
        &pending_exp_snapshot,
        &both
            .assert_stored_match("dec-loc-exp")
            .expect("dec-loc-exp"),
    );
}

#[test]
fn login_proof_and_level_evidence_match() {
    let both = Both::open();
    both.create(&hosted_decision("dec-p", T0), T0);
    both.create(&hosted_decision("dec-q", T0), T0);

    // Every invalid (level, evidence) pair is refused as StateError::Failed on both backends.
    let invalid_ev = Evidence {
        rule: String::new(),
        acr_claim: "acrs".to_owned(),
        amr: vec!["fido".to_owned()],
    };
    let bad_proofs = [
        VerifiedLogin {
            level: DECLARED_LEVEL.to_owned(),
            evidence: None,
            ..verified_proof(T0 + 2, "sha256:p1")
        },
        VerifiedLogin {
            level: DECLARED_LEVEL.to_owned(),
            evidence: Some(invalid_ev),
            ..verified_proof(T0 + 2, "sha256:p1")
        },
        VerifiedLogin {
            level: VERIFIED_LEVEL.to_owned(),
            evidence: Some(valid_evidence()),
            ..verified_proof(T0 + 2, "sha256:p1")
        },
        VerifiedLogin {
            level: "trusted".to_owned(),
            evidence: None,
            ..verified_proof(T0 + 2, "sha256:p1")
        },
        VerifiedLogin {
            level: String::new(),
            evidence: None,
            ..verified_proof(T0 + 2, "sha256:p1")
        },
    ];
    for bad in &bad_proofs {
        assert_eq!(both.finish_login("no-such-login", Some(bad)), Err("Failed"));
    }

    // Start, take, and finish a declared login; test all unusable proof conditions.
    let declared = VerifiedLogin {
        auth_time_ms: T0 + 2,
        acr: "c1".to_owned(),
        level: DECLARED_LEVEL.to_owned(),
        evidence: Some(valid_evidence()),
        preview_hash: "sha256:dp1".to_owned(),
        preview_ok: true,
    };
    assert_eq!(
        both.start_login(&new_login("log-p", "dec-p", "br-ok", T0 + 1), T0 + 1),
        LoginStart::Started
    );
    // Started login is not yet verified.
    assert!(!both.verified_login("dec-p", "log-p", "br-ok", T0 + 1));
    assert!(both.take_login("log-p", "br-ok", T0 + 2));
    // Returning login is not yet verified.
    assert!(!both.verified_login("dec-p", "log-p", "br-ok", T0 + 2));
    assert_eq!(both.finish_login("log-p", Some(&declared)), Ok(true));
    // Finishing an already-verified login returns Ok(false).
    assert_eq!(both.finish_login("log-p", Some(&declared)), Ok(false));

    // Usable proof checks: wrong browser, wrong decision, empty decision, exact expiry boundary.
    assert!(both.verified_login("dec-p", "log-p", "br-ok", T0 + 3));
    assert!(!both.verified_login("dec-p", "log-p", "br-bad", T0 + 3));
    assert!(!both.verified_login("dec-q", "log-p", "br-ok", T0 + 3));
    assert!(!both.verified_login("", "log-p", "br-ok", T0 + 3));
    assert!(!both.verified_login("dec-p", "log-p", "br-ok", T0 + TTL));

    assert!(matches!(
        both.render(
            &render_req("dec-p", "log-p", 1, 1, "sha256:dp1", &["i1"], TTL),
            T0 + 3
        ),
        RenderedPage::Recorded(_)
    ));
    let approve = PageChoice {
        page: 1,
        action: PageAction::Approve,
        checked: vec![0],
        hash: "sha256:dp1".to_owned(),
        max_age_ms: TTL,
    };
    // Wrong browser, wrong decision, and expired login all refuse.
    assert!(matches!(
        both.decide("dec-p", "log-p", "br-bad", &approve, T0 + 4),
        DecidedPage::Refused
    ));
    assert!(matches!(
        both.decide("dec-q", "log-p", "br-ok", &approve, T0 + 4),
        DecidedPage::Refused
    ));
    assert!(matches!(
        both.decide("dec-p", "log-p", "br-ok", &approve, T0 + 3 + TTL),
        DecidedPage::Refused
    ));

    // Failed login cannot decide.
    assert_eq!(
        both.start_login(&new_login("log-fail", "dec-p", "br-ok", T0 + 4), T0 + 4),
        LoginStart::Started
    );
    assert!(both.take_login("log-fail", "br-ok", T0 + 4));
    assert_eq!(both.finish_login("log-fail", None), Ok(true));
    assert!(!both.verified_login("dec-p", "log-fail", "br-ok", T0 + 4));
    assert!(matches!(
        both.decide("dec-p", "log-fail", "br-ok", &approve, T0 + 4),
        DecidedPage::Refused
    ));

    // Valid declared approval records level + evidence and spends the login.
    let recorded = both.decide("dec-p", "log-p", "br-ok", &approve, T0 + 5);
    let DecidedPage::Recorded(d) = recorded else {
        panic!("expected Recorded for declared approve, got {recorded:?}");
    };
    assert_eq!(d.status, DecisionStatus::Approved);
    assert_eq!(d.level.as_deref(), Some(DECLARED_LEVEL));
    assert_eq!(d.level(), DECLARED_LEVEL);
    assert_eq!(d.evidence, Some(valid_evidence()));
    // Login is now Used -> not verified, and second decide refuses.
    assert!(!both.verified_login("dec-p", "log-p", "br-ok", T0 + 6));
    assert!(matches!(
        both.decide("dec-p", "log-p", "br-ok", &approve, T0 + 6),
        DecidedPage::Refused
    ));
}
