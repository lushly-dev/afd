//! Group `state_person` (phase 6 sections 3.1 and 5.3): a decision is recorded once and read on
//! every handle; a pending decision is live until it expires; a login is started only for a live
//! pending decision, taken once and only in its browser, and expires; a hosted decision is
//! decided by its verified login, once, and a local post never decides it.

use serde_json::Map;

use super::{StateCtx, StateEnv};
use crate::conformance::{CaseResult, ensure, ensure_eq, pass};
use crate::state::{
    DecidedPage, DecisionStatus, LoginStart, NewDecision, NewLogin, PageAction, PageChoice,
    PersonActorRef, PersonChainEntry, PersonDecisionFor, RenderPage, RenderedPage, StateError,
    VerifiedLogin,
};
use crate::{ActorKind, Evidence};

pub(super) const CASES: &[(&str, super::StateCaseFn)] = &[
    ("a_decision_is_recorded_once_and_read_everywhere", recorded),
    ("a_pending_decision_lives_until_it_expires", expiry),
    ("a_login_is_taken_once_in_its_browser_and_expires", logins),
    ("a_hosted_decision_is_decided_once_by_its_login", decided),
    ("a_declared_login_records_its_level_and_evidence", declared),
];

const T0: i64 = 1_000;
const TTL: i64 = 600_000;

fn decision(id: &str, created_ms: i64) -> NewDecision {
    NewDecision {
        id: id.to_owned(),
        for_: PersonDecisionFor {
            actor: PersonActorRef {
                kind: ActorKind::Agent,
                id: Some("corp/bot".to_owned()),
                on_behalf_of: Some("corp/ada".to_owned()),
            },
            client_id: Some("cli-1".to_owned()),
            issuer: Some("issuer".to_owned()),
            namespace: "corp".to_owned(),
            subject: "ada".to_owned(),
        },
        command: "doc-delete".to_owned(),
        input_digest: "sha256:abc".to_owned(),
        properties: Map::new(),
        spaces: vec!["main".to_owned()],
        chain: vec![PersonChainEntry {
            kind: ActorKind::Service,
            id: "corp/gw".to_owned(),
        }],
        trace_id: Some("tr-1".to_owned()),
        created_ms,
        expires_ms: created_ms + TTL,
        binding: Some("mac-1".to_owned()),
    }
}

fn login(id: &str, decision: &str, created_ms: i64) -> NewLogin {
    NewLogin {
        id: id.to_owned(),
        decision: decision.to_owned(),
        verifier: format!("verifier-{id}"),
        nonce: format!("nonce-{id}"),
        browser_hash: "browser-1".to_owned(),
        created_ms,
        expires_ms: created_ms + TTL,
    }
}

fn recorded(env: &StateEnv<'_>) -> CaseResult {
    let (dir, s) = env.fresh()?;
    let p = &*s.person;
    p.create(&decision("dec-1", T0), T0).sctx("create")?;
    ensure(
        matches!(
            p.create(&decision("dec-1", T0), T0),
            Err(StateError::Conflict(_))
        ),
        "a decision id is recorded once",
    )?;
    let other = env.open(dir.path())?;
    let found = other
        .person
        .decision("dec-1")
        .sctx("decision")?
        .ok_or("another handle lost it")?;
    ensure_eq(found.status, DecisionStatus::Pending, "pending")?;
    ensure_eq(
        found.for_,
        decision("dec-1", T0).for_,
        "for whom, as recorded",
    )?;
    ensure_eq(found.chain.len(), 1, "its chain")?;
    ensure_eq(
        other
            .person
            .for_call("doc-delete", "sha256:abc")
            .sctx("for_call")?
            .len(),
        1,
        "by call",
    )?;
    ensure_eq(
        p.decision("dec-2").sctx("decision")?.map(|d| d.id),
        None,
        "an unknown id",
    )?;
    pass()
}

fn expiry(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let p = &*s.person;
    p.create(&decision("dec-1", T0), T0).sctx("create")?;
    p.create(&decision("dec-2", T0 + 10), T0 + 10)
        .sctx("create")?;
    let pending = |now: i64| -> Result<Vec<String>, String> {
        Ok(p.pending_for("corp", "ada", now)
            .sctx("pending_for")?
            .into_iter()
            .map(|d| d.id)
            .collect())
    };
    ensure_eq(
        pending(T0 + 20)?,
        vec!["dec-1".to_owned(), "dec-2".to_owned()],
        "oldest first",
    )?;
    ensure_eq(
        pending(T0 + TTL)?,
        vec!["dec-2".to_owned()],
        "the first expired",
    )?;
    ensure_eq(
        pending(T0 + 10 + TTL)?,
        Vec::<String>::new(),
        "both expired",
    )?;
    ensure_eq(
        p.pending_for("corp", "bo", T0 + 20)
            .sctx("pending_for")?
            .len(),
        0,
        "another subject has none",
    )?;
    ensure_eq(
        p.start_login(&login("log-1", "dec-1", T0 + TTL), T0 + TTL)
            .sctx("start_login")?,
        LoginStart::NoDecision,
        "no login for an expired decision",
    )?;
    ensure_eq(
        p.start_login(&login("log-2", "dec-9", T0), T0)
            .sctx("start_login")?,
        LoginStart::NoDecision,
        "nor for an unknown one",
    )?;
    pass()
}

fn logins(env: &StateEnv<'_>) -> CaseResult {
    let (dir, s) = env.fresh()?;
    let p = &*s.person;
    p.create(&decision("dec-1", T0), T0).sctx("create")?;
    ensure_eq(
        p.start_login(&login("log-1", "dec-1", T0 + 1), T0 + 1)
            .sctx("start_login")?,
        LoginStart::Started,
        "started",
    )?;
    ensure(
        p.take_login("log-1", "browser-2", T0 + 2)
            .sctx("take")?
            .is_none(),
        "another browser",
    )?;
    let other = env.open(dir.path())?;
    let taken = other
        .person
        .take_login("log-1", "browser-1", T0 + 2)
        .sctx("take")?;
    ensure_eq(
        taken.map(|l| l.verifier),
        Some("verifier-log-1".to_owned()),
        "taken in its browser, on another handle",
    )?;
    ensure(
        p.take_login("log-1", "browser-1", T0 + 3)
            .sctx("take")?
            .is_none(),
        "taken once",
    )?;
    p.start_login(&login("log-2", "dec-1", T0 + 4), T0 + 4)
        .sctx("start_login")?;
    ensure(
        p.take_login("log-2", "browser-1", T0 + 4 + TTL)
            .sctx("take")?
            .is_none(),
        "an expired login is not taken",
    )?;
    pass()
}

fn decided(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let p = &*s.person;
    p.create(&decision("dec-1", T0), T0).sctx("create")?;
    p.start_login(&login("log-1", "dec-1", T0 + 1), T0 + 1)
        .sctx("start_login")?;
    p.take_login("log-1", "browser-1", T0 + 2)
        .sctx("take")?
        .ok_or("not taken")?;
    ensure(
        !p.verified_login("dec-1", "log-1", "browser-1", T0 + 3)
            .sctx("verified")?,
        "not verified before it finishes",
    )?;
    ensure(
        p.finish_login(
            "log-1",
            Some(&VerifiedLogin {
                auth_time_ms: T0 + 2,
                acr: "mfa".to_owned(),
                level: "verified".to_owned(),
                evidence: None,
                preview_hash: "sha256:p1".to_owned(),
                preview_ok: true,
            }),
        )
        .sctx("finish")?,
        "finished",
    )?;
    ensure(
        p.verified_login("dec-1", "log-1", "browser-1", T0 + 3)
            .sctx("verified")?,
        "verified",
    )?;
    ensure(
        !p.verified_login("dec-1", "log-1", "browser-2", T0 + 3)
            .sctx("verified")?,
        "only in its browser",
    )?;
    let rendered = p
        .render(
            &RenderPage {
                decision: "dec-1".to_owned(),
                login: "log-1".to_owned(),
                page: 1,
                pages: 1,
                hash: "sha256:p1".to_owned(),
                items: vec!["i-1".to_owned(), "i-2".to_owned()],
                ttl_ms: TTL,
            },
            T0 + 4,
        )
        .sctx("render")?;
    ensure(
        matches!(rendered, RenderedPage::Recorded(_)),
        &format!("rendered: {rendered:?}"),
    )?;
    let choice = PageChoice {
        page: 1,
        action: PageAction::Approve,
        checked: vec![0],
        hash: "sha256:p1".to_owned(),
        max_age_ms: TTL,
    };
    ensure(
        matches!(
            p.decide_local("dec-1", &choice, T0 + 5)
                .sctx("decide_local")?,
            DecidedPage::Refused
        ),
        "a local post never decides a hosted decision",
    )?;
    match p
        .decide("dec-1", "log-1", "browser-1", &choice, T0 + 5)
        .sctx("decide")?
    {
        DecidedPage::Recorded(d) => {
            ensure_eq(d.status, DecisionStatus::Approved, "approved")?;
            ensure_eq(
                d.excluded,
                vec!["i-2".to_owned()],
                "the unchecked item excluded",
            )?;
        }
        other => return Err(format!("the decision was not recorded: {other:?}")),
    }
    ensure(
        !matches!(
            p.decide("dec-1", "log-1", "browser-1", &choice, T0 + 6)
                .sctx("decide again")?,
            DecidedPage::Recorded(_)
        ),
        "its login is spent: decided once",
    )?;
    ensure_eq(
        p.decision("dec-1").sctx("decision")?.map(|d| d.status),
        Some(DecisionStatus::Approved),
        "and it stays decided",
    )?;
    ensure(
        p.pending_for("corp", "ada", T0 + 7)
            .sctx("pending_for")?
            .is_empty(),
        "no longer pending",
    )?;
    pass()
}

fn declared(env: &StateEnv<'_>) -> CaseResult {
    let (dir, s) = env.fresh()?;
    let p = &*s.person;
    let evidence = Evidence {
        rule: "entra-passkey".to_owned(),
        acr_claim: "acrs".to_owned(),
        amr: vec!["fido".to_owned(), "mfa".to_owned()],
    };
    let proof = |level: &str, evidence: Option<Evidence>| VerifiedLogin {
        auth_time_ms: T0 + 2,
        acr: "c1".to_owned(),
        level: level.to_owned(),
        evidence,
        preview_hash: "sha256:p1".to_owned(),
        preview_ok: true,
    };
    p.create(&decision("dec-d", T0), T0).sctx("create")?;
    p.start_login(&login("log-d", "dec-d", T0 + 1), T0 + 1)
        .sctx("start_login")?;
    p.take_login("log-d", "browser-1", T0 + 2)
        .sctx("take")?
        .ok_or("not taken")?;
    // A proof whose level and evidence disagree is refused, in both directions.
    ensure(
        p.finish_login("log-d", Some(&proof("declared", None)))
            .is_err(),
        "a declared proof without evidence is refused",
    )?;
    ensure(
        p.finish_login("log-d", Some(&proof("verified", Some(evidence.clone()))))
            .is_err(),
        "a verified proof with evidence is refused",
    )?;
    ensure(
        p.finish_login("log-d", Some(&proof("declared", Some(evidence.clone()))))
            .sctx("finish")?,
        "finished",
    )?;
    p.render(
        &RenderPage {
            decision: "dec-d".to_owned(),
            login: "log-d".to_owned(),
            page: 1,
            pages: 1,
            hash: "sha256:p1".to_owned(),
            items: vec!["i-1".to_owned()],
            ttl_ms: TTL,
        },
        T0 + 3,
    )
    .sctx("render")?;
    let choice = PageChoice {
        page: 1,
        action: PageAction::Approve,
        checked: vec![0],
        hash: "sha256:p1".to_owned(),
        max_age_ms: TTL,
    };
    match p
        .decide("dec-d", "log-d", "browser-1", &choice, T0 + 4)
        .sctx("decide")?
    {
        DecidedPage::Recorded(d) => {
            ensure_eq(d.level(), "declared", "the decision records `declared`")?;
            ensure_eq(d.evidence, Some(evidence.clone()), "with its evidence")?;
        }
        other => return Err(format!("the decision was not recorded: {other:?}")),
    }
    // Every handle reads the same level and evidence back.
    let again = env.open(dir.path())?;
    let read = again
        .person
        .decision("dec-d")
        .sctx("decision")?
        .ok_or("the decision is gone")?;
    ensure_eq(read.level(), "declared", "read back as `declared`")?;
    ensure_eq(read.evidence, Some(evidence), "read back with its evidence")?;
    pass()
}
