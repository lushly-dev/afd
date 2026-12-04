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

/// The local person-page namespace (`local`).
pub const LOCAL_NAMESPACE: &str = "local";
/// Assurance level recorded for local person-page decisions (`local`).
pub const LOCAL_LEVEL: &str = "local";
/// Assurance level recorded for hosted person-page decisions proven by a declared rule (`declared`).
pub const DECLARED_LEVEL: &str = "declared";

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
            self.level.as_deref().unwrap_or("verified")
        }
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
    /// Approval exceeded `max_age_ms` since login's `auth_time`.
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

    /// Apply a hosted page post, atomically spending `login` on Approve or Decline.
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
}
