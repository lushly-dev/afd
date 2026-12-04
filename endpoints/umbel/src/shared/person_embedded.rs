//! Adapter backing the host's [`super::person::PersonStore`] with
//! [`umbel_store_embedded::state::SqlitePerson`] (`umbel_store::state::PersonStore`).

use std::path::Path;
use std::sync::Arc;

use afd::ActorKind;

use super::person::{
    Action, Choice, Decided, Decision, Login, LoginStart, LoginStatus, NewDecision, NewListLogin,
    NewLogin, PersonStore, Render, Rendered, STORE, SeenPage, Status, Verified,
};
use super::{SharedError, from_state_error};
use crate::auth::ChainEntry;
use crate::person::{ActorRef, DecisionFor};

/// Host [`PersonStore`] adapter backed by any [`umbel_store::state::PersonStore`] (embedded SQLite
/// in `single` mode; PostgreSQL `@state` in `shared` mode).
pub(crate) struct SqlitePerson {
    inner: Arc<dyn umbel_store::state::PersonStore>,
}

impl std::fmt::Debug for SqlitePerson {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SqlitePerson").finish_non_exhaustive()
    }
}

impl SqlitePerson {
    pub(crate) fn new(path: &Path, lock_timeout_ms: u64) -> Self {
        Self {
            inner: Arc::new(umbel_store_embedded::state::SqlitePerson::new(
                path,
                lock_timeout_ms,
            )),
        }
    }

    #[cfg_attr(not(feature = "store-postgres"), allow(dead_code))]
    pub(crate) fn from_store(inner: Arc<dyn umbel_store::state::PersonStore>) -> Self {
        Self { inner }
    }
}

fn to_store_actor_kind(kind: ActorKind) -> umbel_store::ActorKind {
    match kind {
        ActorKind::Human => umbel_store::ActorKind::Human,
        ActorKind::Agent => umbel_store::ActorKind::Agent,
        ActorKind::Service => umbel_store::ActorKind::Service,
        ActorKind::Script => umbel_store::ActorKind::Script,
        _ => umbel_store::ActorKind::Test,
    }
}

fn from_store_actor_kind(kind: umbel_store::ActorKind) -> ActorKind {
    match kind {
        umbel_store::ActorKind::Human => ActorKind::Human,
        umbel_store::ActorKind::Agent => ActorKind::Agent,
        umbel_store::ActorKind::Service => ActorKind::Service,
        umbel_store::ActorKind::Script => ActorKind::Script,
        umbel_store::ActorKind::Test => ActorKind::Test,
    }
}

fn to_store_for(value: &DecisionFor) -> umbel_store::state::PersonDecisionFor {
    umbel_store::state::PersonDecisionFor {
        actor: umbel_store::state::PersonActorRef {
            kind: to_store_actor_kind(value.actor.kind),
            id: value.actor.id.clone(),
            on_behalf_of: value.actor.on_behalf_of.clone(),
        },
        client_id: value.client_id.clone(),
        issuer: value.issuer.clone(),
        namespace: value.namespace.clone(),
        subject: value.subject.clone(),
    }
}

fn from_store_for(value: umbel_store::state::PersonDecisionFor) -> DecisionFor {
    DecisionFor {
        actor: ActorRef {
            kind: from_store_actor_kind(value.actor.kind),
            id: value.actor.id,
            on_behalf_of: value.actor.on_behalf_of,
        },
        client_id: value.client_id,
        issuer: value.issuer,
        namespace: value.namespace,
        subject: value.subject,
    }
}

fn from_store_decision(d: umbel_store::state::Decision) -> Decision {
    Decision {
        id: d.id,
        for_: from_store_for(d.for_),
        command: d.command,
        input_digest: d.input_digest,
        properties: d.properties,
        spaces: d.spaces,
        chain: d
            .chain
            .into_iter()
            .map(|c| ChainEntry {
                kind: from_store_actor_kind(c.kind),
                id: c.id,
            })
            .collect(),
        trace_id: d.trace_id,
        created_ms: d.created_ms,
        expires_ms: d.expires_ms,
        status: match d.status {
            umbel_store::state::DecisionStatus::Pending => Status::Pending,
            umbel_store::state::DecisionStatus::Approved => Status::Approved,
            umbel_store::state::DecisionStatus::Declined => Status::Declined,
        },
        decided_ms: d.decided_ms,
        auth_time_ms: d.auth_time_ms,
        acr: d.acr,
        level: d.level,
        evidence: d.evidence,
        preview_hash: d.preview_hash,
        pages_total: d.pages_total,
        pages: d
            .pages
            .into_iter()
            .map(|p| SeenPage {
                page: p.page,
                hash: p.hash,
                items: p.items,
            })
            .collect(),
        excluded: d.excluded,
        binding: d.binding,
    }
}

fn from_store_login_start(start: umbel_store::state::LoginStart) -> LoginStart {
    match start {
        umbel_store::state::LoginStart::Started => LoginStart::Started,
        umbel_store::state::LoginStart::NoDecision => LoginStart::NoDecision,
        umbel_store::state::LoginStart::TooMany => LoginStart::TooMany,
    }
}

fn to_store_choice(choice: &Choice) -> umbel_store::state::PageChoice {
    umbel_store::state::PageChoice {
        page: choice.page,
        action: match choice.action {
            Action::Next => umbel_store::state::PageAction::Next,
            Action::Previous => umbel_store::state::PageAction::Previous,
            Action::Approve => umbel_store::state::PageAction::Approve,
            Action::Decline => umbel_store::state::PageAction::Decline,
        },
        checked: choice.checked.clone(),
        hash: choice.hash.clone(),
        max_age_ms: choice.max_age_ms,
    }
}

fn from_store_decided(decided: umbel_store::state::DecidedPage) -> Decided {
    match decided {
        umbel_store::state::DecidedPage::Recorded(d) => {
            Decided::Recorded(Box::new(from_store_decision(*d)))
        }
        umbel_store::state::DecidedPage::Moved(n) => Decided::Moved(n),
        umbel_store::state::DecidedPage::Changed => Decided::Changed,
        umbel_store::state::DecidedPage::Refused => Decided::Refused,
        umbel_store::state::DecidedPage::Stale => Decided::Stale,
    }
}

impl PersonStore for SqlitePerson {
    fn create(&self, decision: &NewDecision, now_ms: i64) -> Result<(), SharedError> {
        let converted = umbel_store::state::NewDecision {
            id: decision.id.clone(),
            for_: to_store_for(&decision.for_),
            command: decision.command.clone(),
            input_digest: decision.input_digest.clone(),
            properties: decision.properties.clone(),
            spaces: decision.spaces.clone(),
            chain: decision
                .chain
                .iter()
                .map(|c| umbel_store::state::PersonChainEntry {
                    kind: to_store_actor_kind(c.kind),
                    id: c.id.clone(),
                })
                .collect(),
            trace_id: decision.trace_id.clone(),
            created_ms: decision.created_ms,
            expires_ms: decision.expires_ms,
            binding: decision.binding.clone(),
        };
        self.inner
            .create(&converted, now_ms)
            .map_err(|e| from_state_error(STORE, e))
    }

    fn decision(&self, id: &str) -> Result<Option<Decision>, SharedError> {
        self.inner
            .decision(id)
            .map(|opt| opt.map(from_store_decision))
            .map_err(|e| from_state_error(STORE, e))
    }

    fn start_login(&self, login: &NewLogin, now_ms: i64) -> Result<LoginStart, SharedError> {
        let converted = umbel_store::state::NewLogin {
            id: login.id.clone(),
            decision: login.decision.clone(),
            verifier: login.verifier.clone(),
            nonce: login.nonce.clone(),
            browser_hash: login.browser_hash.clone(),
            created_ms: login.created_ms,
            expires_ms: login.expires_ms,
        };
        self.inner
            .start_login(&converted, now_ms)
            .map(from_store_login_start)
            .map_err(|e| from_state_error(STORE, e))
    }

    fn take_login(
        &self,
        id: &str,
        browser_hash: &str,
        now_ms: i64,
    ) -> Result<Option<Login>, SharedError> {
        self.inner
            .take_login(id, browser_hash, now_ms)
            .map(|opt| {
                opt.map(|l| Login {
                    id: l.id,
                    decision: l.decision,
                    namespace: l.namespace,
                    verifier: l.verifier,
                    nonce: l.nonce,
                    created_ms: l.created_ms,
                    status: match l.status {
                        umbel_store::state::LoginStatus::Started => LoginStatus::Started,
                        umbel_store::state::LoginStatus::Returning => LoginStatus::Returning,
                        umbel_store::state::LoginStatus::Verified => LoginStatus::Verified,
                        umbel_store::state::LoginStatus::Used => LoginStatus::Used,
                        umbel_store::state::LoginStatus::Failed => LoginStatus::Failed,
                    },
                })
            })
            .map_err(|e| from_state_error(STORE, e))
    }

    fn finish_login(&self, id: &str, verified: Option<&Verified>) -> Result<bool, SharedError> {
        let converted = verified.map(|v| umbel_store::state::VerifiedLogin {
            auth_time_ms: v.auth_time_ms,
            acr: v.acr.clone(),
            level: v.level.clone(),
            evidence: v.evidence.clone(),
            preview_hash: v.preview_hash.clone(),
            preview_ok: v.preview_ok,
        });
        self.inner
            .finish_login(id, converted.as_ref())
            .map_err(|e| from_state_error(STORE, e))
    }

    fn start_list_login(
        &self,
        login: &NewListLogin,
        now_ms: i64,
    ) -> Result<LoginStart, SharedError> {
        let converted = umbel_store::state::NewListLogin {
            id: login.id.clone(),
            namespace: login.namespace.clone(),
            verifier: login.verifier.clone(),
            nonce: login.nonce.clone(),
            browser_hash: login.browser_hash.clone(),
            created_ms: login.created_ms,
            expires_ms: login.expires_ms,
        };
        self.inner
            .start_list_login(&converted, now_ms)
            .map(from_store_login_start)
            .map_err(|e| from_state_error(STORE, e))
    }

    fn clear_pages(&self, decision: &str) -> Result<(), SharedError> {
        self.inner
            .clear_pages(decision)
            .map_err(|e| from_state_error(STORE, e))
    }

    fn verified_login(
        &self,
        decision: &str,
        login: &str,
        browser_hash: &str,
        now_ms: i64,
    ) -> Result<bool, SharedError> {
        self.inner
            .verified_login(decision, login, browser_hash, now_ms)
            .map_err(|e| from_state_error(STORE, e))
    }

    fn render(&self, render: &Render, now_ms: i64) -> Result<Rendered, SharedError> {
        let converted = umbel_store::state::RenderPage {
            decision: render.decision.clone(),
            login: render.login.clone(),
            page: render.page,
            pages: render.pages,
            hash: render.hash.clone(),
            items: render.items.clone(),
            ttl_ms: render.ttl_ms,
        };
        self.inner
            .render(&converted, now_ms)
            .map(|r| match r {
                umbel_store::state::RenderedPage::Recorded(d) => {
                    Rendered::Recorded(Box::new(from_store_decision(*d)))
                }
                umbel_store::state::RenderedPage::Changed => Rendered::Changed,
                umbel_store::state::RenderedPage::Duplicate => Rendered::Duplicate,
                umbel_store::state::RenderedPage::Gone => Rendered::Gone,
            })
            .map_err(|e| from_state_error(STORE, e))
    }

    fn decide(
        &self,
        decision: &str,
        login: &str,
        browser_hash: &str,
        choice: &Choice,
        now_ms: i64,
    ) -> Result<Decided, SharedError> {
        self.inner
            .decide(
                decision,
                login,
                browser_hash,
                &to_store_choice(choice),
                now_ms,
            )
            .map(from_store_decided)
            .map_err(|e| from_state_error(STORE, e))
    }

    fn decide_local(
        &self,
        decision: &str,
        choice: &Choice,
        now_ms: i64,
    ) -> Result<Decided, SharedError> {
        self.inner
            .decide_local(decision, &to_store_choice(choice), now_ms)
            .map(from_store_decided)
            .map_err(|e| from_state_error(STORE, e))
    }

    fn for_call(&self, command: &str, input_digest: &str) -> Result<Vec<Decision>, SharedError> {
        self.inner
            .for_call(command, input_digest)
            .map(|rows| rows.into_iter().map(from_store_decision).collect())
            .map_err(|e| from_state_error(STORE, e))
    }

    fn pending_for(
        &self,
        namespace: &str,
        subject: &str,
        now_ms: i64,
    ) -> Result<Vec<Decision>, SharedError> {
        self.inner
            .pending_for(namespace, subject, now_ms)
            .map(|rows| rows.into_iter().map(from_store_decision).collect())
            .map_err(|e| from_state_error(STORE, e))
    }
}
