//! Person decisions and their logins (phase 5 specification, sections 7.2 and 10.2; D115, D126):
//! `state/shared/person.sqlite3`, shared by every process behind one URL and by the CLI, so a
//! decision one process (or `umbel call` at a terminal) begins, any process's person page can
//! decide and any process can resume.
//!
//! **What a row holds.** A decision holds `person-decision.v1`'s fields (ids, the input digest and
//! the preview's declared properties, which manifest version 5 keeps to `journal.keep`'s ids),
//! and, beside them, what the page shows of who asked (the call's spaces and delegation chain, ids
//! only) and the trace of the call that began it, under which the decision is journaled. A login
//! holds its PKCE verifier, its `nonce`, the SHA-256 of the browser's cookie and, once the login
//! returned, its `auth_time`, its `acr` and the SHA-256 of the preview the page rendered. No row
//! holds a preview's text, a token, a code or a secret.
//!
//! **Single use.** A login is taken once when its browser returns (`started` to `returning`), so a
//! replayed `state` finds nothing; it is spent once when its person decides (`verified` to
//! `used`), in the same transaction that moves the decision from `pending`, so of two concurrent
//! decisions on one login, or two logins on one decision, exactly one is recorded.
//!
//! **Pages** (the Ideas host-review specification, sections 2 and 3). A decision's row also holds
//! each page of its preview the page rendered (its number, the SHA-256 of what it showed and the
//! ids of its items), the number of pages they said there were, and the item ids the person
//! unchecked. Ids only: an item's text is never stored. A page that renders with another number
//! of pages, or a page seen before that renders with another hash, clears them all.
//!
//! **Lifetime.** A decision waits `person.decision_ttl_s` (600 seconds by default), and each page
//! rendered moves its expiry to the render's time plus that, never more than
//! [`crate::workspace::PERSON_DECISION_TTL_MAX_S`] after it began. A login for a decision lives as
//! long as its decision, moved with it; a login for the list of pending decisions lives ten
//! minutes. Rows are purged an hour after they expire (at most 64 per write), with
//! `secure_delete` on. The file is WAL, mode 0600 in a 0700 `state/shared/`, schema `user_version`
//! 3 (version 1, without the pages, and version 2, without a decision's relay binding, are
//! migrated in place); it is opened on first use, and a lock wait past `store.lock_timeout_ms` is
//! `WORKSPACE_SHARED_TIMEOUT`.

use serde_json::{Map, Value};

use super::SharedError;
use crate::auth::ChainEntry;
#[cfg(test)]
pub(crate) use crate::person::ActorRef;
pub(crate) use crate::person::DecisionFor;

pub(crate) use super::person_embedded::SqlitePerson;

/// The store's name in errors and logs (`details.store`).
pub(crate) const STORE: &str = "person";
/// How long a row is kept after it expires (section 10.2): one hour.
#[cfg(test)]
pub(crate) use umbel_store::state::KEEP_AFTER_EXPIRY_MS;
/// The most logins to the list of pending decisions started and not yet returned at once: opening
/// the list is unauthenticated, so the rows it can make are bounded.
#[cfg(test)]
pub(crate) use umbel_store::state::MAX_LIVE_LIST_LOGINS;
/// The most logins one decision may start: opening its link is unauthenticated, so the rows one
/// decision id can make are bounded.
#[cfg(test)]
pub(crate) use umbel_store::state::MAX_LOGINS_PER_DECISION;
/// How long a login lives before its browser returns from the provider; once verified, it lives
/// as long as its decision.
pub(crate) const LOGIN_START_TTL_MS: i64 = 600_000;
/// The longest a decision lives after it began, however often its pages render.
pub(crate) const MAX_DECISION_LIFE_MS: i64 =
    crate::workspace::PERSON_DECISION_TTL_MAX_S.saturating_mul(1000) as i64;

/// One page of a decision's preview, as the page rendered it.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SeenPage {
    /// Its number, from 1.
    pub(crate) page: u32,
    /// `sha256:<hex>` of what it showed.
    pub(crate) hash: String,
    /// Its items' ids, in the order shown.
    pub(crate) items: Vec<String>,
}

/// A decision's status (`person-decision.v1`): a pending decision past `expires` is expired.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Status {
    Pending,
    Approved,
    Declined,
}

#[cfg(test)]
impl Status {
    fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Approved => "approved",
            Self::Declined => "declined",
        }
    }
}

/// A decision to begin.
#[derive(Clone, Debug)]
pub(crate) struct NewDecision {
    pub(crate) id: String,
    pub(crate) for_: DecisionFor,
    pub(crate) command: String,
    pub(crate) input_digest: String,
    /// Only the preview's declared properties (2.3's rule keeps them to ids).
    pub(crate) properties: Map<String, Value>,
    /// The call's spaces, shown on the page.
    pub(crate) spaces: Vec<String>,
    /// The call's delegation chain, shown on the page.
    pub(crate) chain: Vec<ChainEntry>,
    /// The trace of the call that began it; the decision is journaled under it.
    pub(crate) trace_id: Option<String>,
    pub(crate) created_ms: i64,
    pub(crate) expires_ms: i64,
    /// The MAC of the call's principal binding, for a decision the relay began
    /// ([`crate::person::relay`]): what the pending list matches a call against, since no state
    /// travels there. `Some("local:http")` for a mode-`none` HTTP local-page decision (#4672),
    /// and `None` for a decision begun at the CLI or over stdio on the local page.
    pub(crate) binding: Option<String>,
}

/// A stored decision.
#[derive(Clone, Debug)]
pub(crate) struct Decision {
    pub(crate) id: String,
    pub(crate) for_: DecisionFor,
    pub(crate) command: String,
    pub(crate) input_digest: String,
    pub(crate) properties: Map<String, Value>,
    pub(crate) spaces: Vec<String>,
    pub(crate) chain: Vec<ChainEntry>,
    pub(crate) trace_id: Option<String>,
    pub(crate) created_ms: i64,
    pub(crate) expires_ms: i64,
    pub(crate) status: Status,
    pub(crate) decided_ms: Option<i64>,
    pub(crate) auth_time_ms: Option<i64>,
    pub(crate) acr: Option<String>,
    /// `"verified"` or `"declared"` on a decided hosted decision; `None` while pending, on the
    /// local page, or on rows migrated from schema version 3.
    pub(crate) level: Option<String>,
    /// How a declared assurance rule proved the person; `Some` only when `level` is `"declared"`.
    pub(crate) evidence: Option<umbel_store::Evidence>,
    pub(crate) preview_hash: Option<String>,
    /// The number of pages the rendered pages said there were; `None` before the first.
    pub(crate) pages_total: Option<u32>,
    /// The pages rendered, by number.
    pub(crate) pages: Vec<SeenPage>,
    /// The item ids the person unchecked.
    pub(crate) excluded: Vec<String>,
    /// [`NewDecision::binding`]; never part of the record's shape.
    pub(crate) binding: Option<String>,
}

impl Decision {
    /// Whether it may still be decided or used at `now_ms`.
    pub(crate) fn live(&self, now_ms: i64) -> bool {
        now_ms < self.expires_ms
    }

    /// Whether every page from 1 to the number of pages was rendered, each with that number.
    pub(crate) fn every_page_seen(&self) -> bool {
        self.pages_total.is_some_and(|total| {
            (1..=total).all(|number| self.pages.iter().any(|seen| seen.page == number))
        })
    }

    /// The page `number` as it was rendered.
    pub(crate) fn seen(&self, number: u32) -> Option<&SeenPage> {
        self.pages.iter().find(|seen| seen.page == number)
    }

    /// Whether it is a decision of the local page (the Ideas host-review specification, section
    /// 6; A1): for the local person, whom no issuer or client binds, and decided, if at all, with
    /// no login's `auth_time`.
    pub(crate) fn is_local(&self) -> bool {
        self.for_.namespace == crate::person::LOCAL_NAMESPACE
            && self.for_.issuer.is_none()
            && self.for_.client_id.is_none()
            && self.auth_time_ms.is_none()
            && self.acr.is_none()
            && self.level.is_none()
            && self.evidence.is_none()
    }

    /// The human-readable client label shown on `/d/<id>` when no OAuth `client_id` is present.
    #[cfg_attr(not(feature = "auth"), allow(dead_code))]
    pub(crate) fn client_label(&self) -> &str {
        self.for_
            .client_id
            .as_deref()
            .unwrap_or(if !self.is_local() {
                "the umbel command at a terminal"
            } else if self.binding.as_deref() == Some(crate::person::LOCAL_HTTP_BINDING) {
                "an agent over HTTP (mode none)"
            } else {
                "an agent over stdio on this machine"
            })
    }

    /// The level a decided decision records: `local` on the local page, else `declared` or
    /// `verified`.
    pub(crate) fn level(&self) -> &str {
        if self.is_local() {
            crate::person::LOCAL_LEVEL
        } else {
            self.level.as_deref().unwrap_or("verified")
        }
    }

    /// The decision as `person-decision.v2.json` gives it: the fields of section 7.2, the pages
    /// rendered and the items pulled out (the Ideas host-review specification, section 3), and
    /// `evidence` on a decided `declared` decision only (the auth profiles specification, section
    /// 6.3), never the page's own columns.
    #[cfg(test)]
    pub(crate) fn to_v2(&self) -> Value {
        use crate::person::iso;
        let decided = self.status != Status::Pending;
        let mut value = serde_json::json!({
            "version": crate::versions::PERSON_VERSION,
            "id": self.id,
            "for": self.for_,
            "command": self.command,
            "inputDigest": self.input_digest,
            "properties": self.properties,
            "createdAt": iso(self.created_ms),
            "expires": iso(self.expires_ms),
            "status": self.status.as_str(),
            "decidedAt": self.decided_ms.filter(|_| decided).map(iso),
            "level": decided.then(|| self.level()),
            "authTime": self.auth_time_ms.filter(|_| decided).map(iso),
            "acr": self.acr.as_ref().filter(|_| decided),
            "previewHash": self.preview_hash.as_ref().filter(|_| decided),
            "pages": self.pages,
            "excluded": self.excluded,
        });
        if decided
            && self.level() == crate::person::DECLARED_LEVEL
            && let Some(evidence) = &self.evidence
            && let Some(map) = value.as_object_mut()
            && let Ok(encoded) = serde_json::to_value(evidence)
        {
            map.insert("evidence".to_owned(), encoded);
        }
        value
    }
}

/// A login to start, on the page's `GET <path>/d/<id>`.
#[derive(Clone, Debug)]
pub(crate) struct NewLogin {
    pub(crate) id: String,
    pub(crate) decision: String,
    /// The PKCE verifier, kept server-side.
    pub(crate) verifier: String,
    /// The `nonce`, kept server-side.
    pub(crate) nonce: String,
    /// The SHA-256 of the browser's cookie value, hex.
    pub(crate) browser_hash: String,
    pub(crate) created_ms: i64,
    pub(crate) expires_ms: i64,
}

/// A login for the list of a person's pending decisions (section 5 of the Ideas host-review
/// specification): no decision, the namespace whose login it is.
#[derive(Clone, Debug)]
pub(crate) struct NewListLogin {
    pub(crate) id: String,
    pub(crate) namespace: String,
    pub(crate) verifier: String,
    pub(crate) nonce: String,
    pub(crate) browser_hash: String,
    pub(crate) created_ms: i64,
    pub(crate) expires_ms: i64,
}

/// Where a login is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LoginStatus {
    /// Sent to the identity provider.
    Started,
    /// Its browser returned once; being checked.
    Returning,
    /// Checked: the person may decide on the page it rendered.
    Verified,
    /// Its person decided.
    Used,
    /// Refused on its return.
    Failed,
}

/// A stored login.
#[derive(Clone)]
pub(crate) struct Login {
    pub(crate) id: String,
    /// Its decision; empty for a login to the list of pending decisions.
    pub(crate) decision: String,
    /// The namespace of a login to the list; `None` for a decision's.
    pub(crate) namespace: Option<String>,
    pub(crate) verifier: String,
    pub(crate) nonce: String,
    pub(crate) created_ms: i64,
    pub(crate) status: LoginStatus,
}

impl std::fmt::Debug for Login {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Login")
            .field("status", &self.status)
            .finish_non_exhaustive()
    }
}

/// What a verified login carries to its decision.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Verified {
    pub(crate) auth_time_ms: i64,
    pub(crate) acr: String,
    /// `"verified"` or `"declared"`.
    pub(crate) level: String,
    /// How a declared rule proved the person; `Some` only when `level == "declared"`.
    pub(crate) evidence: Option<umbel_store::Evidence>,
    /// `sha256:<hex>` of the first page the login rendered.
    pub(crate) preview_hash: String,
    /// Whether that page could be shown. Approve is gated on the decision's pages, not on this.
    pub(crate) preview_ok: bool,
}

/// A page the page rendered, to record against its decision.
#[derive(Clone, Debug)]
pub(crate) struct Render {
    pub(crate) decision: String,
    /// The login that rendered it, whose expiry moves with the decision's.
    pub(crate) login: String,
    pub(crate) page: u32,
    pub(crate) pages: u32,
    /// `sha256:<hex>` of what it showed.
    pub(crate) hash: String,
    pub(crate) items: Vec<String>,
    /// `person.decision_ttl_s`, in milliseconds.
    pub(crate) ttl_ms: i64,
}

/// What recording a render found.
#[derive(Clone, Debug)]
pub(crate) enum Rendered {
    /// Recorded: the decision as it now stands.
    Recorded(Box<Decision>),
    /// The page said another number of pages, or a page seen before showed something else: the
    /// pages and the choices were cleared, and the person starts again from page 1.
    Changed,
    /// An item id of the page is another page's: the page cannot be shown.
    Duplicate,
    /// The decision is no longer pending and live.
    Gone,
}

/// What the person posted from a page: its number, the action, and the zero-based positions of
/// the items left checked.
#[derive(Clone, Debug)]
pub(crate) struct Choice {
    pub(crate) page: u32,
    pub(crate) action: Action,
    pub(crate) checked: Vec<usize>,
    /// `sha256:<hex>` of the page the form was on, which its CSRF token binds: a move or an
    /// approval is recorded only while it is still the page recorded under that number.
    pub(crate) hash: String,
    /// The longest an approval may come after its login's `auth_time` (`person.decision_ttl_s`).
    pub(crate) max_age_ms: i64,
}

/// A form's action.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Action {
    Next,
    Previous,
    Approve,
    Decline,
}

impl Action {
    pub(crate) fn parse(text: &str) -> Option<Self> {
        Some(match text {
            "next" => Self::Next,
            "previous" => Self::Previous,
            "approve" => Self::Approve,
            "decline" => Self::Decline,
            _ => return None,
        })
    }
}

/// What starting a login found.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LoginStart {
    Started,
    /// No pending, unexpired decision has that id.
    NoDecision,
    /// The decision has started [`umbel_store::state::MAX_LOGINS_PER_DECISION`] logins.
    TooMany,
}

/// What a posted page found.
#[derive(Clone, Debug)]
pub(crate) enum Decided {
    /// Recorded: the decision as it now stands, approved or declined.
    Recorded(Box<Decision>),
    /// `next` or `previous`: the page's choices were kept; show the page with this number.
    Moved(u32),
    /// Nothing was recorded: the page posted from is not the one rendered (a position past its
    /// items, a page not rendered, a move past the first or last page), or an approval came
    /// before every page was rendered.
    Changed,
    /// Nothing was recorded: the login is not a verified login of this decision in this browser,
    /// has expired or was used, or the decision is no longer pending and live.
    Refused,
    /// Approval came more than `person.decision_ttl_s` after the login's `auth_time`. The page's
    /// choices were saved, the decision stays pending and the login remains unspent.
    Stale,
}

/// The person store (section 10.2). A networked backend for several machines implements the same
/// trait (phase 6).
pub(crate) trait PersonStore: Send + Sync {
    /// Record a new pending decision.
    ///
    /// # Errors
    /// A [`SharedError`]; the caller fails closed.
    fn create(&self, decision: &NewDecision, now_ms: i64) -> Result<(), SharedError>;

    /// The decision with `id`, if it is still stored.
    ///
    /// # Errors
    /// A [`SharedError`].
    fn decision(&self, id: &str) -> Result<Option<Decision>, SharedError>;

    /// Start `login` for its decision, when that decision is pending and live at `now_ms` and has
    /// started fewer than [`umbel_store::state::MAX_LOGINS_PER_DECISION`] logins.
    ///
    /// # Errors
    /// A [`SharedError`].
    fn start_login(&self, login: &NewLogin, now_ms: i64) -> Result<LoginStart, SharedError>;

    /// Take the login `id` once, on its browser's return, when the browser's cookie hashes to
    /// `browser_hash`: a `started`, live login becomes `returning` and is returned; anything else
    /// is `None`, and a login presented without its cookie is left as it was, so whoever holds a
    /// leaked `state` cannot spend the person's login.
    ///
    /// # Errors
    /// A [`SharedError`].
    fn take_login(
        &self,
        id: &str,
        browser_hash: &str,
        now_ms: i64,
    ) -> Result<Option<Login>, SharedError>;

    /// Finish a `returning` login: `verified` with what it proved, or `failed`.
    ///
    /// # Errors
    /// A [`SharedError`].
    fn finish_login(&self, id: &str, verified: Option<&Verified>) -> Result<bool, SharedError>;

    /// Start a login for the list of pending decisions.
    ///
    /// # Errors
    /// A [`SharedError`].
    fn start_list_login(
        &self,
        login: &NewListLogin,
        now_ms: i64,
    ) -> Result<LoginStart, SharedError>;

    /// Clear the pages and the choices recorded for `decision`: a page recorded before could not
    /// be shown again.
    ///
    /// # Errors
    /// A [`SharedError`].
    fn clear_pages(&self, decision: &str) -> Result<(), SharedError>;

    /// Whether `login` is a verified, live login of `decision` in the browser whose cookie hashes
    /// to `browser_hash`, with the decision pending and live.
    ///
    /// # Errors
    /// A [`SharedError`].
    fn verified_login(
        &self,
        decision: &str,
        login: &str,
        browser_hash: &str,
        now_ms: i64,
    ) -> Result<bool, SharedError>;

    /// Record a page rendered for a pending, live decision, and move its expiry and its login's.
    ///
    /// # Errors
    /// A [`SharedError`].
    fn render(&self, render: &Render, now_ms: i64) -> Result<Rendered, SharedError>;

    /// What the person posted from a page, through the verified login `login` of `decision`,
    /// from the browser whose cookie hashes to `browser_hash`. A move or a stale approval saves
    /// the page's choices. Only a recorded approval or decline atomically spends the login.
    /// The checked positions map to the ids of the page as it was rendered.
    ///
    /// # Errors
    /// A [`SharedError`].
    fn decide(
        &self,
        decision: &str,
        login: &str,
        browser_hash: &str,
        choice: &Choice,
        now_ms: i64,
    ) -> Result<Decided, SharedError>;

    /// What the person posted from a page of the local page (the Ideas host-review
    /// specification, section 6.3), which has no login: as [`Self::decide`], for a decision that
    /// [`Decision::is_local`] only, recording no `auth_time` or `acr`. A decision of the hosted
    /// page is refused here, whatever is posted, and a local decision through [`Self::decide`].
    ///
    /// # Errors
    /// A [`SharedError`].
    fn decide_local(
        &self,
        decision: &str,
        choice: &Choice,
        now_ms: i64,
    ) -> Result<Decided, SharedError>;

    /// Every stored decision for `command` with `input_digest`, newest first: what the plugin
    /// gate's local arm looks through for the call it is asked about (section 6.2).
    ///
    /// # Errors
    /// A [`SharedError`].
    fn for_call(&self, command: &str, input_digest: &str) -> Result<Vec<Decision>, SharedError>;

    /// The pending, live decisions for the person `subject` of `namespace`, oldest first.
    ///
    /// # Errors
    /// A [`SharedError`].
    fn pending_for(
        &self,
        namespace: &str,
        subject: &str,
        now_ms: i64,
    ) -> Result<Vec<Decision>, SharedError>;
}

/// Whether two hex digests are equal, in time independent of where they differ.
pub(crate) fn same_digest(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0u8, |difference, (x, y)| difference | (x ^ y))
            == 0
}

#[cfg(test)]
mod tests;
