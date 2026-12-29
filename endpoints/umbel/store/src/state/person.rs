//! Shared person-decision and login store (phase 5 sections 7.2 and 10.2; phase 6 sections 3.1
//! and 5.3).

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::envelope::ActorKind;

use super::StateResult;

/// How long a row is kept after it expires: one hour.
pub const KEEP_AFTER_EXPIRY_MS: i64 = 3_600_000;
/// Most logins one decision may start.
pub const MAX_LOGINS_PER_DECISION: i64 = 8;
/// Most item ids one decision records as excluded.
pub const MAX_EXCLUDED: usize = 2000;
/// Most live list logins at once.
pub const MAX_LIVE_LIST_LOGINS: i64 = 64;
/// How long a login lives before its browser returns from the provider.
pub const LOGIN_START_TTL_MS: i64 = 600_000;
/// Maximum lifetime of a decision after it began, however often its pages render (24h).
pub const MAX_DECISION_LIFE_MS: i64 = 86_400_000;

/// The local person-page namespace (`local`).
pub const LOCAL_NAMESPACE: &str = "local";
/// Assurance level recorded for local person-page decisions (`local`).
pub const LOCAL_LEVEL: &str = "local";
/// Assurance level recorded for hosted person-page decisions proven by verified OIDC claims
/// (`verified`).
pub const VERIFIED_LEVEL: &str = "verified";
/// Assurance level recorded for hosted person-page decisions proven by a declared rule (`declared`).
pub const DECLARED_LEVEL: &str = "declared";

/// Constant-time comparison of two equal-length digest strings.
#[must_use]
pub fn same_digest(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0u8, |diff, (x, y)| diff | (x ^ y))
            == 0
}

/// Whether a decision or login's assurance `level` and `evidence` agree: no level (a row from
/// before schema version 4) or `"verified"` carries no evidence, and `"declared"` carries valid
/// evidence.
#[must_use]
pub fn level_agrees(level: Option<&str>, evidence: Option<&crate::Evidence>) -> bool {
    match (level, evidence) {
        (None | Some(VERIFIED_LEVEL), None) => true,
        (Some(DECLARED_LEVEL), Some(evidence)) => evidence.is_valid(),
        _ => false,
    }
}

/// Actor summary bound to a person decision (`for.actor`, matching `person-decision.v2.json` and
/// AFD's actor without `label`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PersonActorRef {
    /// Actor kind (`human`, `agent`, `service`, `script`, `test`).
    pub kind: ActorKind,
    /// Actor identifier, when present.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// Delegated person acted for, when present (`onBehalfOf`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_behalf_of: Option<String>,
}

/// Who a decision is bound to (`for` in `person-decision.v2.json`).
///
/// `issuer` and `client_id` always serialize (as `null` for CLI and local decisions), matching the
/// v2 schema's required keys.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PersonDecisionFor {
    /// Effective actor of the call.
    pub actor: PersonActorRef,
    /// Client id, when hosted (`null` for CLI/local).
    pub client_id: Option<String>,
    /// Issuer alias, when hosted (`null` for CLI/local).
    pub issuer: Option<String>,
    /// Namespace alias (`"local"` for the local page).
    pub namespace: String,
    /// Subject id inside `namespace`.
    pub subject: String,
}

/// One link in a delegation chain shown on the person page (matching `ChainEntry` `{ kind, id }`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PersonChainEntry {
    /// Delegated actor kind (`agent` or `service`).
    pub kind: ActorKind,
    /// Mapped `<namespace>/<id>`.
    pub id: String,
}

/// One page of a decision's preview, as the page rendered it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SeenPage {
    /// Page number, from 1.
    pub page: u32,
    /// `sha256:<hex>` of what it showed.
    pub hash: String,
    /// Item ids in display order.
    pub items: Vec<String>,
}

/// A decision's status (`person-decision.v2.json`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DecisionStatus {
    /// Waiting for a person.
    Pending,
    /// Approved by the bound person.
    Approved,
    /// Declined by the bound person.
    Declined,
}

impl DecisionStatus {
    /// Wire spelling.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Approved => "approved",
            Self::Declined => "declined",
        }
    }

    /// Parse from wire spelling.
    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        Some(match text {
            "pending" => Self::Pending,
            "approved" => Self::Approved,
            "declined" => Self::Declined,
            _ => return None,
        })
    }
}

/// A decision to begin.
#[derive(Clone, Debug)]
pub struct NewDecision {
    /// Unique decision id.
    pub id: String,
    /// Bound person and caller.
    pub for_: PersonDecisionFor,
    /// Command name.
    pub command: String,
    /// Digest of validated command input.
    pub input_digest: String,
    /// Declared preview properties (ids only).
    pub properties: Map<String, Value>,
    /// Call spaces shown on the page.
    pub spaces: Vec<String>,
    /// Delegation chain shown on the page.
    pub chain: Vec<PersonChainEntry>,
    /// Trace id of the originating call.
    pub trace_id: Option<String>,
    /// Creation timestamp (epoch ms).
    pub created_ms: i64,
    /// Expiry timestamp (epoch ms).
    pub expires_ms: i64,
    /// Principal-binding MAC for relay-initiated decisions.
    pub binding: Option<String>,
}

/// A stored decision.
#[derive(Clone, Debug)]
pub struct Decision {
    /// Decision id.
    pub id: String,
    /// Bound person and caller.
    pub for_: PersonDecisionFor,
    /// Command name.
    pub command: String,
    /// Digest of validated command input.
    pub input_digest: String,
    /// Declared preview properties.
    pub properties: Map<String, Value>,
    /// Call spaces.
    pub spaces: Vec<String>,
    /// Delegation chain.
    pub chain: Vec<PersonChainEntry>,
    /// Originating trace id.
    pub trace_id: Option<String>,
    /// Creation timestamp (epoch ms).
    pub created_ms: i64,
    /// Expiry timestamp (epoch ms).
    pub expires_ms: i64,
    /// Current status.
    pub status: DecisionStatus,
    /// Decision timestamp (epoch ms), when decided.
    pub decided_ms: Option<i64>,
    /// Identity provider `auth_time` (epoch ms), when hosted.
    pub auth_time_ms: Option<i64>,
    /// Authentication context class reference, when hosted.
    pub acr: Option<String>,
    /// Recorded hosted assurance level (`"verified"` or `"declared"`), when decided on a hosted
    /// page; `None` while pending, on the local page, or on rows migrated from schema version 3.
    pub level: Option<String>,
    /// How a declared assurance rule proved the person; `Some` only when `level` is `"declared"`.
    pub evidence: Option<crate::Evidence>,
    /// Preview hash shown to the person, when decided.
    pub preview_hash: Option<String>,
    /// Total pages reported by rendered preview pages.
    pub pages_total: Option<u32>,
    /// Rendered pages.
    pub pages: Vec<SeenPage>,
    /// Item ids unchecked by the person.
    pub excluded: Vec<String>,
    /// Principal-binding MAC for relay-initiated decisions.
    pub binding: Option<String>,
}

impl Decision {
    /// Whether it may still be decided or used at `now_ms`.
    #[must_use]
    pub fn live(&self, now_ms: i64) -> bool {
        now_ms < self.expires_ms
    }

    /// Whether every page from 1 to `pages_total` has been rendered.
    #[must_use]
    pub fn every_page_seen(&self) -> bool {
        self.pages_total.is_some_and(|total| {
            (1..=total).all(|number| self.pages.iter().any(|seen| seen.page == number))
        })
    }

    /// The rendered page with number `number`, if any.
    #[must_use]
    pub fn seen(&self, number: u32) -> Option<&SeenPage> {
        self.pages.iter().find(|seen| seen.page == number)
    }

    /// Whether this decision belongs to the local person page (no issuer, client or login).
    #[must_use]
    pub fn is_local(&self) -> bool {
        self.for_.namespace == LOCAL_NAMESPACE
            && self.for_.issuer.is_none()
            && self.for_.client_id.is_none()
            && self.auth_time_ms.is_none()
            && self.acr.is_none()
            && self.level.is_none()
            && self.evidence.is_none()
    }

    /// Assurance level recorded for this decision (`"local"`, `"verified"`, or `"declared"`).
    #[must_use]
    pub fn level(&self) -> &str {
        if self.is_local() {
            LOCAL_LEVEL
        } else {
            self.level.as_deref().unwrap_or(VERIFIED_LEVEL)
        }
    }

    /// Apply a rendered preview page to this decision in memory and report what the store must
    /// persist.
    ///
    /// - [`RenderTransition::Recorded`]: `pages`, `pages_total`, and `expires_ms` were updated;
    ///   persist the decision and extend any matching login's `expires_ms` to at least
    ///   `self.expires_ms`.
    /// - [`RenderTransition::Changed`]: `pages_total`, `pages`, and `excluded` were cleared;
    ///   persist the cleared state before returning [`RenderedPage::Changed`].
    /// - [`RenderTransition::Duplicate`] and [`RenderTransition::Gone`]: `self` is unchanged; do
    ///   not write.
    #[must_use]
    pub fn apply_render(&mut self, render: &RenderPage, now_ms: i64) -> RenderTransition {
        if self.status != DecisionStatus::Pending || !self.live(now_ms) {
            return RenderTransition::Gone;
        }
        let changed = self.pages_total.is_some_and(|total| total != render.pages)
            || self
                .seen(render.page)
                .is_some_and(|seen| !same_digest(&seen.hash, &render.hash));
        if changed {
            self.pages_total = None;
            self.pages.clear();
            self.excluded.clear();
            return RenderTransition::Changed;
        }
        let elsewhere = self
            .pages
            .iter()
            .filter(|seen| seen.page != render.page)
            .any(|seen| seen.items.iter().any(|id| render.items.contains(id)));
        if elsewhere {
            return RenderTransition::Duplicate;
        }
        self.pages.retain(|seen| seen.page != render.page);
        self.pages.push(SeenPage {
            page: render.page,
            hash: render.hash.clone(),
            items: render.items.clone(),
        });
        self.pages.sort_by_key(|seen| seen.page);
        self.pages_total = Some(render.pages);
        let cap = self.created_ms.saturating_add(MAX_DECISION_LIFE_MS);
        self.expires_ms = self
            .expires_ms
            .max(now_ms.saturating_add(render.ttl_ms).min(cap));
        RenderTransition::Recorded
    }

    /// Apply a hosted (`proof.is_some()`) or local (`proof.is_none()`) page action to this
    /// decision in memory and report what the store must persist.
    ///
    /// - [`DecisionTransition::Moved`] or [`DecisionTransition::Stale`]: persist only
    ///   `excluded` without spending any login.
    /// - [`DecisionTransition::Recorded`]: `status`, `decided_ms`, `auth_time_ms`, `acr`,
    ///   `level`, `evidence`, `preview_hash`, and `excluded` were updated; persist the decision
    ///   and atomically spend any hosted login (`Verified` -> `Used`).
    /// - [`DecisionTransition::Changed`] or [`DecisionTransition::Refused`]: leave `self`
    ///   unchanged and do not write.
    #[must_use]
    pub fn apply_choice(
        &mut self,
        proof: Option<&LoginProof>,
        choice: &PageChoice,
        now_ms: i64,
    ) -> DecisionTransition {
        if self.status != DecisionStatus::Pending || !self.live(now_ms) {
            return DecisionTransition::Refused;
        }
        if self.is_local() != proof.is_none() {
            return DecisionTransition::Refused;
        }
        let total = self.pages_total.unwrap_or(0);
        let current = self
            .seen(choice.page)
            .is_some_and(|seen| same_digest(&seen.hash, &choice.hash));
        if choice.action != PageAction::Decline && !current {
            return DecisionTransition::Changed;
        }
        let (status, excluded, preview_hash) = match choice.action {
            PageAction::Next | PageAction::Previous => {
                let target = if choice.action == PageAction::Next {
                    choice.page.checked_add(1)
                } else {
                    choice.page.checked_sub(1)
                };
                let Some(target) = target.filter(|t| (1..=total).contains(t)) else {
                    return DecisionTransition::Changed;
                };
                let Some(excluded) = self.excluded_after(choice.page, &choice.checked) else {
                    return DecisionTransition::Changed;
                };
                self.excluded = excluded;
                return DecisionTransition::Moved(target);
            }
            PageAction::Approve => {
                let Some(excluded) = self.excluded_after(choice.page, &choice.checked) else {
                    return DecisionTransition::Changed;
                };
                if let Some(proof) = proof
                    && now_ms.saturating_sub(proof.auth_time_ms) > choice.max_age_ms
                {
                    self.excluded = excluded;
                    return DecisionTransition::Stale;
                }
                if !self.every_page_seen() {
                    return DecisionTransition::Changed;
                }
                let Some(seen) = self.seen(choice.page) else {
                    return DecisionTransition::Changed;
                };
                (DecisionStatus::Approved, excluded, seen.hash.clone())
            }
            PageAction::Decline => {
                let first = proof.map_or_else(|| choice.hash.clone(), |p| p.preview_hash.clone());
                let hash = self
                    .seen(choice.page)
                    .map_or(first, |seen| seen.hash.clone());
                (DecisionStatus::Declined, self.excluded.clone(), hash)
            }
        };

        self.status = status;
        self.decided_ms = Some(now_ms);
        match proof {
            Some(proof) => {
                self.auth_time_ms = Some(proof.auth_time_ms);
                self.acr = Some(proof.acr.clone());
                self.level = Some(proof.level.clone());
                self.evidence = proof.evidence.clone();
            }
            None => {
                self.auth_time_ms = None;
                self.acr = None;
                self.level = None;
                self.evidence = None;
            }
        }
        self.preview_hash = Some(preview_hash);
        self.excluded = excluded;
        DecisionTransition::Recorded
    }

    fn excluded_after(&self, number: u32, checked_pos: &[usize]) -> Option<Vec<String>> {
        let seen = self.seen(number)?;
        let mut kept = vec![false; seen.items.len()];
        for &position in checked_pos {
            let slot = kept.get_mut(position)?;
            if *slot {
                return None;
            }
            *slot = true;
        }
        let mut excluded: Vec<String> = self
            .excluded
            .iter()
            .filter(|id| !seen.items.contains(id))
            .cloned()
            .collect();
        excluded.extend(
            seen.items
                .iter()
                .zip(kept)
                .filter(|(_, kept)| !kept)
                .map(|(id, _)| id.clone()),
        );
        (excluded.len() <= MAX_EXCLUDED).then_some(excluded)
    }
}

/// A login started for one decision.
#[derive(Clone, Debug)]
pub struct NewLogin {
    /// Login id.
    pub id: String,
    /// Decision id.
    pub decision: String,
    /// Server-side PKCE verifier.
    pub verifier: String,
    /// Server-side OIDC nonce.
    pub nonce: String,
    /// SHA-256 hex of browser cookie.
    pub browser_hash: String,
    /// Creation timestamp (epoch ms).
    pub created_ms: i64,
    /// Expiry timestamp (epoch ms).
    pub expires_ms: i64,
}

/// A login started for the pending-decisions list.
#[derive(Clone, Debug)]
pub struct NewListLogin {
    /// Login id.
    pub id: String,
    /// Namespace alias.
    pub namespace: String,
    /// Server-side PKCE verifier.
    pub verifier: String,
    /// Server-side OIDC nonce.
    pub nonce: String,
    /// SHA-256 hex of browser cookie.
    pub browser_hash: String,
    /// Creation timestamp (epoch ms).
    pub created_ms: i64,
    /// Expiry timestamp (epoch ms).
    pub expires_ms: i64,
}

/// Lifecycle state of a browser login.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum LoginStatus {
    /// Sent to identity provider.
    Started,
    /// Browser returned once; currently verifying.
    Returning,
    /// Verified; eligible to decide.
    Verified,
    /// Consumed by a decision.
    Used,
    /// Refused on return.
    Failed,
}

impl LoginStatus {
    /// Wire spelling.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Started => "started",
            Self::Returning => "returning",
            Self::Verified => "verified",
            Self::Used => "used",
            Self::Failed => "failed",
        }
    }

    /// Parse from wire spelling.
    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        Some(match text {
            "started" => Self::Started,
            "returning" => Self::Returning,
            "verified" => Self::Verified,
            "used" => Self::Used,
            "failed" => Self::Failed,
            _ => return None,
        })
    }
}

/// A stored login returned by [`PersonStore::take_login`].
#[derive(Clone)]
pub struct Login {
    /// Login id.
    pub id: String,
    /// Associated decision id, or empty for a list login.
    pub decision: String,
    /// Namespace for a list login; `None` for a decision login.
    pub namespace: Option<String>,
    /// Server-side PKCE verifier.
    pub verifier: String,
    /// Server-side OIDC nonce.
    pub nonce: String,
    /// Creation timestamp (epoch ms).
    pub created_ms: i64,
    /// Current status.
    pub status: LoginStatus,
}

impl std::fmt::Debug for Login {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Login")
            .field("status", &self.status)
            .finish_non_exhaustive()
    }
}

/// Verified login claims recorded by [`PersonStore::finish_login`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedLogin {
    /// Provider `auth_time` (epoch ms).
    pub auth_time_ms: i64,
    /// Provider `acr` (or matched `acrs` value for a declared rule).
    pub acr: String,
    /// Hosted assurance level (`"verified"` or `"declared"`).
    pub level: String,
    /// How a declared rule proved the person; `Some` only when `level == "declared"`.
    pub evidence: Option<crate::Evidence>,
    /// `sha256:<hex>` of the rendered first page.
    pub preview_hash: String,
    /// Whether the first page rendered cleanly.
    pub preview_ok: bool,
}

impl VerifiedLogin {
    /// Whether `level` and `evidence` agree (`"verified"` with no evidence, or `"declared"` with
    /// valid evidence).
    #[must_use]
    pub fn is_valid(&self) -> bool {
        level_agrees(Some(self.level.as_str()), self.evidence.as_ref())
    }
}

/// Borrowed view of a stored login row checked by [`LoginProof::from_snapshot`].
#[derive(Clone, Copy, Debug)]
pub struct LoginSnapshot<'a> {
    /// Decision id bound to the login (`""` for list logins).
    pub decision: &'a str,
    /// Stored SHA-256 hex of the browser cookie.
    pub browser_hash: &'a str,
    /// Expiry timestamp (epoch ms).
    pub expires_ms: i64,
    /// Parsed login status, or `None` if the stored status string was unknown.
    pub status: Option<LoginStatus>,
    /// Provider `auth_time` (epoch ms), once verified.
    pub auth_time_ms: Option<i64>,
    /// Provider `acr`, once verified.
    pub acr: Option<&'a str>,
    /// First-page preview hash, once verified.
    pub preview_hash: Option<&'a str>,
    /// Recorded assurance level, or `None` on pre-U3 rows (treated as `"verified"`).
    pub level: Option<&'a str>,
    /// Recorded declared-assurance evidence.
    pub evidence: Option<&'a crate::Evidence>,
}

/// Verified login proof accepted for deciding a hosted person decision.
///
/// Fields are private so [`LoginProof::from_snapshot`] is the sole constructor outside this module,
/// guaranteeing that any proof passed to [`Decision::apply_choice`] already satisfies
/// [`level_agrees`] and carries a normalized `level`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LoginProof {
    auth_time_ms: i64,
    acr: String,
    preview_hash: String,
    level: String,
    evidence: Option<crate::Evidence>,
}

impl LoginProof {
    /// Check whether `login` is a live, verified login for `decision` in `browser_hash` at
    /// `now_ms`, and return its normalized proof if so.
    ///
    /// A row with no recorded `level` (from before schema version 4) normalizes to `"verified"`
    /// when it carries no evidence.
    #[must_use]
    pub fn from_snapshot(
        login: LoginSnapshot<'_>,
        decision: &str,
        browser_hash: &str,
        now_ms: i64,
    ) -> Option<Self> {
        let (Some(auth_time_ms), Some(acr), Some(preview_hash)) =
            (login.auth_time_ms, login.acr, login.preview_hash)
        else {
            return None;
        };
        let usable = !decision.is_empty()
            && login.decision == decision
            && same_digest(login.browser_hash, browser_hash)
            && now_ms < login.expires_ms
            && login.status == Some(LoginStatus::Verified)
            && level_agrees(login.level, login.evidence);
        usable.then(|| Self {
            auth_time_ms,
            acr: acr.to_owned(),
            preview_hash: preview_hash.to_owned(),
            level: login.level.unwrap_or(VERIFIED_LEVEL).to_owned(),
            evidence: login.evidence.cloned(),
        })
    }
}

/// Pure state transition produced by [`Decision::apply_render`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RenderTransition {
    /// Decision was updated with the rendered page and extended expiry; persist it and extend the
    /// matching login's expiry to at least `decision.expires_ms`.
    Recorded,
    /// Page count or previously rendered hash changed; `decision`'s pages and exclusions were
    /// cleared and must be persisted before returning [`RenderedPage::Changed`].
    Changed,
    /// An item id on this page already appears on another rendered page; nothing changed.
    Duplicate,
    /// Decision is no longer pending and live at `now_ms`; nothing changed.
    Gone,
}

/// Pure state transition produced by [`Decision::apply_choice`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DecisionTransition {
    /// Decision moved to `Approved` or `Declined` and its fields were updated in place; persist
    /// the decision and atomically spend any hosted login (`Verified` -> `Used`).
    Recorded,
    /// Moved to another page number and `decision.excluded` was updated in place; persist
    /// `decision.excluded` without spending any login.
    Moved(u32),
    /// Posted page no longer matches rendered state, target page is out of range, checked indices
    /// are invalid, or not all pages were seen; `decision` is unchanged.
    Changed,
    /// Decision is not pending/live or local/hosted mode mismatches `proof`; `decision` is
    /// unchanged.
    Refused,
    /// Hosted `Approve` exceeded `choice.max_age_ms` since `proof.auth_time_ms`. Persist
    /// `decision.excluded` without recording approval or spending the login.
    Stale,
}

/// A rendered preview page to record against a decision.
#[derive(Clone, Debug)]
pub struct RenderPage {
    /// Decision id.
    pub decision: String,
    /// Login id (empty for local page).
    pub login: String,
    /// Page number (from 1).
    pub page: u32,
    /// Total pages.
    pub pages: u32,
    /// `sha256:<hex>` of the rendered page.
    pub hash: String,
    /// Item ids displayed on this page.
    pub items: Vec<String>,
    /// Decision TTL extension in ms.
    pub ttl_ms: i64,
}

/// Outcome of [`PersonStore::render`].
#[derive(Clone, Debug)]
pub enum RenderedPage {
    /// Recorded: the updated decision.
    Recorded(Box<Decision>),
    /// Page count or previously rendered page hash changed; pages and choices cleared.
    Changed,
    /// Duplicate item id across pages.
    Duplicate,
    /// Decision is no longer pending and live.
    Gone,
}

/// Form action posted from a decision page.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum PageAction {
    /// Advance to next page.
    Next,
    /// Return to previous page.
    Previous,
    /// Approve the decision.
    Approve,
    /// Decline the decision.
    Decline,
}

impl PageAction {
    /// Parse from form action name.
    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        Some(match text {
            "next" => Self::Next,
            "previous" => Self::Previous,
            "approve" => Self::Approve,
            "decline" => Self::Decline,
            _ => return None,
        })
    }
}

/// What the person posted from a preview page.
#[derive(Clone, Debug)]
pub struct PageChoice {
    /// Page number posted from.
    pub page: u32,
    /// Action requested.
    pub action: PageAction,
    /// Zero-based indices of checked items on `page`.
    pub checked: Vec<usize>,
    /// `sha256:<hex>` of the page bound to the CSRF token.
    pub hash: String,
    /// Maximum age since `auth_time` allowed for approval (ms).
    pub max_age_ms: i64,
}

/// Outcome of [`PersonStore::start_login`] or [`PersonStore::start_list_login`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LoginStart {
    /// Login recorded.
    Started,
    /// No pending live decision with that id.
    NoDecision,
    /// Maximum concurrent/per-decision logins reached.
    TooMany,
}

/// Outcome of [`PersonStore::decide`] or [`PersonStore::decide_local`].
#[derive(Clone, Debug)]
pub enum DecidedPage {
    /// Approved or declined.
    Recorded(Box<Decision>),
    /// Moved to another page number.
    Moved(u32),
    /// Posted page no longer matches rendered state, or not all pages seen.
    Changed,
    /// Login/browser/decision mismatch, expired or already decided.
    Refused,
    /// Approval exceeded `max_age_ms` since login's `auth_time`. The page's choices were
    /// saved and the decision is still pending.
    Stale,
}

/// Shared person-decision and login store (phase 5 section 10.2; phase 6 section 3.1).
pub trait PersonStore: Send + Sync {
    /// Record a new pending decision.
    ///
    /// # Errors
    /// [`super::StateError`]; callers fail closed.
    fn create(&self, decision: &NewDecision, now_ms: i64) -> StateResult<()>;

    /// Look up decision `id`.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn decision(&self, id: &str) -> StateResult<Option<Decision>>;

    /// Start a browser login for a pending, live decision.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn start_login(&self, login: &NewLogin, now_ms: i64) -> StateResult<LoginStart>;

    /// Atomically move a `started`, live login matching `browser_hash` to `returning` and return
    /// it.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn take_login(&self, id: &str, browser_hash: &str, now_ms: i64) -> StateResult<Option<Login>>;

    /// Finish a `returning` login as `verified` or `failed`.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn finish_login(&self, id: &str, verified: Option<&VerifiedLogin>) -> StateResult<bool>;

    /// Start a login for the pending-decisions list.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn start_list_login(&self, login: &NewListLogin, now_ms: i64) -> StateResult<LoginStart>;

    /// Clear recorded pages and unchecked choices for `decision`.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn clear_pages(&self, decision: &str) -> StateResult<()>;

    /// Whether `login` is a verified, live login of `decision` in `browser_hash`.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn verified_login(
        &self,
        decision: &str,
        login: &str,
        browser_hash: &str,
        now_ms: i64,
    ) -> StateResult<bool>;

    /// Record a rendered preview page and extend expiry up to the maximum lifetime.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn render(&self, render: &RenderPage, now_ms: i64) -> StateResult<RenderedPage>;

    /// Apply a hosted page post, atomically spending `login` only on a recorded decision.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn decide(
        &self,
        decision: &str,
        login: &str,
        browser_hash: &str,
        choice: &PageChoice,
        now_ms: i64,
    ) -> StateResult<DecidedPage>;

    /// Apply a local page post (no login, local decisions only).
    ///
    /// # Errors
    /// [`super::StateError`].
    fn decide_local(
        &self,
        decision: &str,
        choice: &PageChoice,
        now_ms: i64,
    ) -> StateResult<DecidedPage>;

    /// Decisions for `(command, input_digest)`, newest first.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn for_call(&self, command: &str, input_digest: &str) -> StateResult<Vec<Decision>>;

    /// Pending, live decisions for `(namespace, subject)`, oldest first.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn pending_for(
        &self,
        namespace: &str,
        subject: &str,
        now_ms: i64,
    ) -> StateResult<Vec<Decision>>;
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn person_wire_types_round_trip_delegated_and_local_decisions() {
        let delegated_json = json!({
            "actor": {
                "kind": "agent",
                "id": "corp/bot-1",
                "onBehalfOf": "corp/ada"
            },
            "clientId": "cli-9",
            "issuer": "okta",
            "namespace": "corp",
            "subject": "ada"
        });
        let delegated: PersonDecisionFor =
            serde_json::from_value(delegated_json.clone()).expect("parse delegated");
        assert_eq!(delegated.actor.on_behalf_of.as_deref(), Some("corp/ada"));
        assert_eq!(serde_json::to_value(&delegated).unwrap(), delegated_json);

        let local_json = json!({
            "actor": { "kind": "human" },
            "clientId": null,
            "issuer": null,
            "namespace": "local",
            "subject": "ada"
        });
        let local: PersonDecisionFor =
            serde_json::from_value(local_json.clone()).expect("parse local");
        assert_eq!(local.actor.id, None);
        assert_eq!(local.issuer, None);
        assert_eq!(local.client_id, None);
        let reserialized = serde_json::to_value(&local).unwrap();
        assert_eq!(reserialized, local_json);
        assert!(reserialized.get("issuer").is_some_and(Value::is_null));
        assert!(reserialized.get("clientId").is_some_and(Value::is_null));

        let chain_json = json!({ "kind": "service", "id": "corp/gateway" });
        let chain: PersonChainEntry =
            serde_json::from_value(chain_json.clone()).expect("parse chain");
        assert_eq!(chain.kind, ActorKind::Service);
        assert_eq!(serde_json::to_value(&chain).unwrap(), chain_json);
    }

    fn evidence(rule: &str) -> crate::Evidence {
        crate::Evidence {
            rule: rule.to_owned(),
            acr_claim: "acrs".to_owned(),
            amr: vec!["fido".to_owned()],
        }
    }

    fn sample_decision(local: bool) -> Decision {
        Decision {
            id: "dec-1".to_owned(),
            for_: PersonDecisionFor {
                actor: PersonActorRef {
                    kind: if local {
                        ActorKind::Human
                    } else {
                        ActorKind::Agent
                    },
                    id: (!local).then(|| "corp/bot".to_owned()),
                    on_behalf_of: (!local).then(|| "corp/ada".to_owned()),
                },
                client_id: (!local).then(|| "cli-1".to_owned()),
                issuer: (!local).then(|| "okta".to_owned()),
                namespace: if local {
                    LOCAL_NAMESPACE.to_owned()
                } else {
                    "corp".to_owned()
                },
                subject: "ada".to_owned(),
            },
            command: "doc-delete".to_owned(),
            input_digest: "sha256:in".to_owned(),
            properties: Map::new(),
            spaces: vec!["main".to_owned()],
            chain: Vec::new(),
            trace_id: Some("tr-1".to_owned()),
            created_ms: 1_000,
            expires_ms: 601_000,
            status: DecisionStatus::Pending,
            decided_ms: None,
            auth_time_ms: None,
            acr: None,
            level: None,
            evidence: None,
            preview_hash: None,
            pages_total: None,
            pages: Vec::new(),
            excluded: Vec::new(),
            binding: None,
        }
    }

    fn sample_proof(auth_time_ms: i64, level: &str, ev: Option<crate::Evidence>) -> LoginProof {
        LoginProof {
            auth_time_ms,
            acr: "mfa".to_owned(),
            preview_hash: "sha256:login-first".to_owned(),
            level: level.to_owned(),
            evidence: ev,
        }
    }

    #[test]
    fn same_digest_and_level_agrees_hold_their_invariants() {
        assert!(same_digest("", ""));
        assert!(same_digest("sha256:abc", "sha256:abc"));
        assert!(!same_digest("sha256:abc", "sha256:abd"));
        assert!(!same_digest("sha256:abc", "sha256:ab"));

        let valid = evidence("entra-passkey");
        let empty = evidence("");
        assert!(level_agrees(None, None));
        assert!(level_agrees(Some(VERIFIED_LEVEL), None));
        assert!(level_agrees(Some(DECLARED_LEVEL), Some(&valid)));
        assert!(!level_agrees(None, Some(&valid)));
        assert!(!level_agrees(Some(VERIFIED_LEVEL), Some(&valid)));
        assert!(!level_agrees(Some(DECLARED_LEVEL), None));
        assert!(!level_agrees(Some(DECLARED_LEVEL), Some(&empty)));
        assert!(!level_agrees(Some("trusted"), None));
        assert!(!level_agrees(Some(""), None));

        let v_ok = VerifiedLogin {
            auth_time_ms: 1_000,
            acr: "mfa".to_owned(),
            level: VERIFIED_LEVEL.to_owned(),
            evidence: None,
            preview_hash: "sha256:h".to_owned(),
            preview_ok: true,
        };
        assert!(v_ok.is_valid());
        let v_bad = VerifiedLogin {
            level: DECLARED_LEVEL.to_owned(),
            ..v_ok
        };
        assert!(!v_bad.is_valid());
    }

    #[test]
    fn login_proof_checks_binding_expiry_status_and_normalizes_legacy_level() {
        let ev = evidence("entra-passkey");
        let base = LoginSnapshot {
            decision: "dec-1",
            browser_hash: "br-1",
            expires_ms: 5_000,
            status: Some(LoginStatus::Verified),
            auth_time_ms: Some(1_100),
            acr: Some("mfa"),
            preview_hash: Some("sha256:p1"),
            level: None,
            evidence: None,
        };

        // Pre-U3 row (`level: None`, `evidence: None`) normalizes to `verified`.
        let legacy = LoginProof::from_snapshot(base, "dec-1", "br-1", 4_999).expect("usable");
        assert_eq!(legacy.level, VERIFIED_LEVEL);
        assert_eq!(legacy.evidence, None);

        // Declared row carries its evidence.
        let declared = LoginProof::from_snapshot(
            LoginSnapshot {
                level: Some(DECLARED_LEVEL),
                evidence: Some(&ev),
                ..base
            },
            "dec-1",
            "br-1",
            4_999,
        )
        .expect("declared usable");
        assert_eq!(declared.level, DECLARED_LEVEL);
        assert_eq!(declared.evidence, Some(ev.clone()));

        // Refusals: empty decision, wrong decision, wrong browser, expired, wrong status,
        // missing claim, and level/evidence disagreement.
        assert!(LoginProof::from_snapshot(base, "", "br-1", 2_000).is_none());
        assert!(LoginProof::from_snapshot(base, "dec-2", "br-1", 2_000).is_none());
        assert!(LoginProof::from_snapshot(base, "dec-1", "br-2", 2_000).is_none());
        assert!(LoginProof::from_snapshot(base, "dec-1", "br-1", 5_000).is_none());
        assert!(
            LoginProof::from_snapshot(
                LoginSnapshot {
                    status: Some(LoginStatus::Used),
                    ..base
                },
                "dec-1",
                "br-1",
                2_000,
            )
            .is_none()
        );
        assert!(
            LoginProof::from_snapshot(
                LoginSnapshot {
                    preview_hash: None,
                    ..base
                },
                "dec-1",
                "br-1",
                2_000,
            )
            .is_none()
        );
        assert!(
            LoginProof::from_snapshot(
                LoginSnapshot {
                    level: Some(VERIFIED_LEVEL),
                    evidence: Some(&ev),
                    ..base
                },
                "dec-1",
                "br-1",
                2_000,
            )
            .is_none()
        );
    }

    #[test]
    fn apply_render_handles_sort_cap_duplicate_and_change_clearing() {
        let mut d = sample_decision(false);
        let mk = |page, pages, hash: &str, items: &[&str], ttl_ms| RenderPage {
            decision: "dec-1".to_owned(),
            login: "log-1".to_owned(),
            page,
            pages,
            hash: hash.to_owned(),
            items: items.iter().map(|s| (*s).to_owned()).collect(),
            ttl_ms,
        };

        // Expired -> Gone.
        assert_eq!(
            d.apply_render(&mk(1, 2, "sha256:p1", &["a"], 600_000), 601_000),
            RenderTransition::Gone
        );

        // Render page 2 then page 1 -> sorted and expires extended (never shrunk, capped at 24h).
        assert_eq!(
            d.apply_render(&mk(2, 2, "sha256:p2", &["c"], 600_000), 100_000),
            RenderTransition::Recorded
        );
        assert_eq!(d.expires_ms, 700_000);
        assert_eq!(
            d.apply_render(&mk(1, 2, "sha256:p1", &["a", "b"], 1_000), 100_001),
            RenderTransition::Recorded
        );
        assert_eq!(d.expires_ms, 700_000);
        assert_eq!(
            d.pages.iter().map(|p| p.page).collect::<Vec<_>>(),
            vec![1, 2]
        );

        // Duplicate item across pages -> Duplicate, leaves decision intact.
        let before = d.pages.clone();
        assert_eq!(
            d.apply_render(&mk(1, 2, "sha256:p1", &["a", "c"], 600_000), 100_002),
            RenderTransition::Duplicate
        );
        assert_eq!(d.pages, before);

        // Hash drift clears pages, pages_total, and excluded without extending expiry.
        d.excluded = vec!["b".to_owned()];
        assert_eq!(
            d.apply_render(&mk(1, 2, "sha256:p1-new", &["a"], 600_000), 200_000),
            RenderTransition::Changed
        );
        assert_eq!(d.pages_total, None);
        assert!(d.pages.is_empty());
        assert!(d.excluded.is_empty());
        assert_eq!(d.expires_ms, 700_000);

        // Expiry cap at `created_ms + MAX_DECISION_LIFE_MS`.
        assert_eq!(
            d.apply_render(
                &mk(1, 1, "sha256:cap", &["a"], MAX_DECISION_LIFE_MS),
                200_001
            ),
            RenderTransition::Recorded
        );
        assert_eq!(d.expires_ms, 1_000 + MAX_DECISION_LIFE_MS);
    }

    #[test]
    fn apply_choice_enforces_mode_guard_order_navigation_and_decline() {
        let mut d = sample_decision(false);
        let proof = sample_proof(1_100, VERIFIED_LEVEL, None);
        let render = |d: &mut Decision, page, pages, hash: &str, items: &[&str]| {
            assert_eq!(
                d.apply_render(
                    &RenderPage {
                        decision: d.id.clone(),
                        login: "log-1".to_owned(),
                        page,
                        pages,
                        hash: hash.to_owned(),
                        items: items.iter().map(|s| (*s).to_owned()).collect(),
                        ttl_ms: 600_000,
                    },
                    1_200,
                ),
                RenderTransition::Recorded
            );
        };
        render(&mut d, 1, 2, "sha256:p1", &["a", "b"]);

        // Hosted decision refused without proof.
        assert_eq!(
            d.apply_choice(
                None,
                &PageChoice {
                    page: 1,
                    action: PageAction::Decline,
                    checked: Vec::new(),
                    hash: "sha256:p1".to_owned(),
                    max_age_ms: 600_000,
                },
                1_300,
            ),
            DecisionTransition::Refused
        );

        // `!current` beats `Stale`; `Stale` beats `!every_page_seen`.
        assert_eq!(
            d.apply_choice(
                Some(&proof),
                &PageChoice {
                    page: 1,
                    action: PageAction::Approve,
                    checked: vec![0],
                    hash: "sha256:wrong".to_owned(),
                    max_age_ms: 1,
                },
                2_000,
            ),
            DecisionTransition::Changed
        );
        assert!(d.excluded.is_empty());
        let mut approval = PageChoice {
            page: 1,
            action: PageAction::Approve,
            checked: vec![1],
            hash: "sha256:p1".to_owned(),
            max_age_ms: 899,
        };
        assert_eq!(
            d.apply_choice(Some(&proof), &approval, 2_000),
            DecisionTransition::Stale
        );
        assert_eq!(d.excluded, vec!["a"]);

        // Invalid positions cannot overwrite a saved choice, even on an old sign-in.
        approval.checked = vec![2];
        assert_eq!(
            d.apply_choice(Some(&proof), &approval, 2_000),
            DecisionTransition::Changed
        );
        assert_eq!(d.excluded, vec!["a"]);
        assert_eq!(
            d.apply_choice(
                Some(&proof),
                &PageChoice {
                    page: 1,
                    action: PageAction::Approve,
                    checked: vec![0],
                    hash: "sha256:p1".to_owned(),
                    max_age_ms: 900,
                },
                2_000,
            ),
            DecisionTransition::Changed
        );
        assert_eq!(d.excluded, vec!["a"]);

        // Next moves 1 -> 2 and records excluded item "b".
        assert_eq!(
            d.apply_choice(
                Some(&proof),
                &PageChoice {
                    page: 1,
                    action: PageAction::Next,
                    checked: vec![0],
                    hash: "sha256:p1".to_owned(),
                    max_age_ms: 600_000,
                },
                2_000,
            ),
            DecisionTransition::Moved(2)
        );
        assert_eq!(d.excluded, vec!["b"]);

        // Render page 2 and approve at exact max_age_ms boundary.
        render(&mut d, 2, 2, "sha256:p2", &["c"]);
        assert_eq!(
            d.apply_choice(
                Some(&proof),
                &PageChoice {
                    page: 2,
                    action: PageAction::Approve,
                    checked: vec![0],
                    hash: "sha256:p2".to_owned(),
                    max_age_ms: 900,
                },
                2_000,
            ),
            DecisionTransition::Recorded
        );
        assert_eq!(d.status, DecisionStatus::Approved);
        assert_eq!(d.decided_ms, Some(2_000));
        assert_eq!(d.preview_hash.as_deref(), Some("sha256:p2"));
        assert_eq!(d.excluded, vec!["b"]);
        assert_eq!(d.level.as_deref(), Some(VERIFIED_LEVEL));

        // Already-decided hosted decision refuses a second choice even with a valid proof.
        assert_eq!(
            d.apply_choice(
                Some(&proof),
                &PageChoice {
                    page: 2,
                    action: PageAction::Decline,
                    checked: Vec::new(),
                    hash: "sha256:p2".to_owned(),
                    max_age_ms: 900,
                },
                2_001,
            ),
            DecisionTransition::Refused
        );
        assert_eq!(d.status, DecisionStatus::Approved);

        // Local decision refuses proof, refuses at exact expiry boundary, declines once, and
        // refuses any subsequent choice after being decided.
        let mut local = sample_decision(true);
        assert_eq!(
            local.apply_choice(
                Some(&proof),
                &PageChoice {
                    page: 1,
                    action: PageAction::Decline,
                    checked: Vec::new(),
                    hash: "sha256:local".to_owned(),
                    max_age_ms: 0,
                },
                2_000,
            ),
            DecisionTransition::Refused
        );
        assert_eq!(
            local.apply_choice(
                None,
                &PageChoice {
                    page: 1,
                    action: PageAction::Decline,
                    checked: Vec::new(),
                    hash: "sha256:local".to_owned(),
                    max_age_ms: 0,
                },
                local.expires_ms,
            ),
            DecisionTransition::Refused
        );
        assert_eq!(local.status, DecisionStatus::Pending);
        assert_eq!(
            local.apply_choice(
                None,
                &PageChoice {
                    page: 1,
                    action: PageAction::Decline,
                    checked: Vec::new(),
                    hash: "sha256:local".to_owned(),
                    max_age_ms: 0,
                },
                2_000,
            ),
            DecisionTransition::Recorded
        );
        assert_eq!(local.status, DecisionStatus::Declined);
        assert_eq!(local.preview_hash.as_deref(), Some("sha256:local"));
        assert_eq!(local.level, None);
        assert_eq!(local.level(), LOCAL_LEVEL);
        assert_eq!(
            local.apply_choice(
                None,
                &PageChoice {
                    page: 1,
                    action: PageAction::Approve,
                    checked: Vec::new(),
                    hash: "sha256:local".to_owned(),
                    max_age_ms: 0,
                },
                2_001,
            ),
            DecisionTransition::Refused
        );
        assert_eq!(local.status, DecisionStatus::Declined);
    }
}
