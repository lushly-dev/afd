//! Gmail API read-only provider and OAuth Desktop app sign-in (the
//! specification's sections 5.3, 5.4, 5.5, 5.7, 6.1, and 13).

mod oauth;

pub use oauth::{
    BackoffConfig, DEFAULT_BACKOFF_CEILING, DEFAULT_BACKOFF_INITIAL, DEFAULT_BACKOFF_MAX_TOTAL,
    GMAIL_API_HOST, GMAIL_READONLY_SCOPE, GOOGLE_AUTH_PREFIX, GOOGLE_TOKEN_URI, GmailCredential,
    GmailEndpoint, OAuthClientConfig, base64url_decode, base64url_encode, build_auth_url,
    oauth_state, parse_stored_credential, pkce_pair, refresh_access_token, run_loopback_sign_in,
};

use std::collections::{BTreeMap, HashSet};
use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use http_body_util::Full;
use hyper::body::Bytes;
use serde::Deserialize;

use crate::derive_metadata::{MetadataHeader, canonical_metadata_json, extract_header_block};
use crate::parts::Structure;
use crate::provider::{
    Changes, Connector, Fetched, FlagsSeen, Gone, Listing, Opened, PartFetched, Provider,
    ProviderError, RemoteMailbox, Returned, Role, Since,
};
use crate::store::{AccountRow, HeaderSeen};

use oauth::{
    ALL_MAIL_KEY, GMAIL_HEADER_BATCH, MAX_API_BODY, MAX_DECODED_MESSAGE_BYTES, MAX_PAGES,
    MAX_RESULTS, SKIPPED_LABELS, form_encode, is_rate_limited, percent_encode_segment, send_http,
};

/// Credentials lookup function for [`GmailConnector`].
pub type GmailCredentialLookup =
    Arc<dyn Fn(&AccountRow) -> Result<GmailCredential, ProviderError> + Send + Sync>;

/// Active Gmail API session implementing [`Provider`].
struct GmailProvider {
    endpoint: GmailEndpoint,
    backoff: BackoffConfig,
    credential: GmailCredential,
    access_token: String,
    open_label: Option<String>,
    header_only_labels: HashSet<String>,
}

/// Connects to Gmail accounts over the Gmail REST API.
pub struct GmailConnector {
    endpoint: GmailEndpoint,
    backoff: BackoffConfig,
    credentials: GmailCredentialLookup,
}

impl fmt::Debug for GmailConnector {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GmailConnector")
            .field("endpoint", &self.endpoint)
            .field("backoff", &self.backoff)
            .finish_non_exhaustive()
    }
}

impl GmailConnector {
    /// Builds a Gmail connector using `endpoint` and `credentials`.
    pub fn new(
        endpoint: GmailEndpoint,
        credentials: impl Fn(&AccountRow) -> Result<GmailCredential, ProviderError>
        + Send
        + Sync
        + 'static,
    ) -> Self {
        Self {
            endpoint,
            backoff: BackoffConfig::default(),
            credentials: Arc::new(credentials),
        }
    }

    /// Overrides the rate-limit backoff parameters (for fast tests).
    #[must_use]
    pub fn with_backoff(mut self, backoff: BackoffConfig) -> Self {
        self.backoff = backoff;
        self
    }
}

#[async_trait]
impl Connector for GmailConnector {
    async fn connect(&self, account: &AccountRow) -> Result<Box<dyn Provider>, ProviderError> {
        if account.provider != "gmail" {
            return Err(ProviderError::Refused("not a Gmail account"));
        }
        let credential = (self.credentials)(account)?;
        let access_token = refresh_access_token(&self.endpoint, &credential).await?;
        let mut provider = GmailProvider {
            endpoint: self.endpoint.clone(),
            backoff: self.backoff,
            credential,
            access_token,
            open_label: None,
            header_only_labels: HashSet::from(["SPAM".to_string(), "TRASH".to_string()]),
        };
        // Verify the token can reach Gmail's profile endpoint (read-only) and
        // belongs to the requested account address.
        let profile = provider.get_profile().await?;
        let authenticated = profile
            .email_address
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        match authenticated {
            Some(email) if email.eq_ignore_ascii_case(account.address.trim()) => {}
            _ => return Err(ProviderError::SignIn),
        }
        Ok(Box::new(provider))
    }
}

/// Connector used under `test-doubles` when `LOAM_MAIL_TEST_ENDPOINTS` omits
/// `gmail`: refuses rather than contacting real Google servers with test
/// credentials.
#[derive(Debug, Default)]
pub struct RefusingGmailConnector;

#[async_trait]
impl Connector for RefusingGmailConnector {
    async fn connect(&self, _account: &AccountRow) -> Result<Box<dyn Provider>, ProviderError> {
        Err(ProviderError::Unavailable(
            "no `gmail` test endpoint is configured in LOAM_MAIL_TEST_ENDPOINTS",
        ))
    }
}

impl GmailProvider {
    /// Performs a read-only `GET` to `/gmail/v1/users/me/{path}` with bounded
    /// exponential rate-limit backoff (`429` / `403 rateLimitExceeded` /
    /// `userRateLimitExceeded`) and one automatic access-token refresh on
    /// `401`.
    async fn api_get(&mut self, path_and_query: &str) -> Result<(u16, Vec<u8>), ProviderError> {
        let mut refreshed = false;
        let mut delay = self.backoff.initial;
        let mut total_wait = Duration::ZERO;

        loop {
            let (status, body) = self.api_get_once(path_and_query).await?;
            if status == 401 && !refreshed {
                refreshed = true;
                self.access_token = refresh_access_token(&self.endpoint, &self.credential).await?;
                // A non-rate-limit reply (followed by a successful refresh) resets
                // the sustained-refusal bound (section 5.5).
                delay = self.backoff.initial;
                total_wait = Duration::ZERO;
                continue;
            }
            if status == 401 {
                return Err(ProviderError::SignIn);
            }
            if is_rate_limited(status, &body) {
                if total_wait >= self.backoff.max_total {
                    return Err(ProviderError::RateLimitExhausted(
                        "Gmail rate-limited every request past the backoff time bound",
                    ));
                }
                let remaining = self.backoff.max_total.saturating_sub(total_wait);
                let sleep_for = delay.min(self.backoff.ceiling).min(remaining);
                if !sleep_for.is_zero() {
                    tokio::time::sleep(sleep_for).await;
                }
                total_wait = total_wait.saturating_add(sleep_for);
                // If initial delay is zero (test config), still advance so we
                // do not spin forever when max_total is also zero.
                if sleep_for.is_zero() {
                    return Err(ProviderError::RateLimitExhausted(
                        "Gmail rate-limited every request past the backoff time bound",
                    ));
                }
                delay = delay.saturating_mul(2).min(self.backoff.ceiling);
                continue;
            }
            return Ok((status, body));
        }
    }

    async fn api_get_once(&self, path_and_query: &str) -> Result<(u16, Vec<u8>), ProviderError> {
        let target = format!("/gmail/v1/users/me/{path_and_query}");
        let (host_header, tls_host, loopback) = match &self.endpoint {
            GmailEndpoint::Google => (
                GMAIL_API_HOST.to_string(),
                Some((GMAIL_API_HOST, 443u16)),
                None,
            ),
            GmailEndpoint::Loopback(addr) => (addr.to_string(), None, Some(*addr)),
        };
        let request = hyper::Request::get(target)
            .header(hyper::header::HOST, host_header)
            .header(
                hyper::header::AUTHORIZATION,
                format!("Bearer {}", self.access_token),
            )
            .header(hyper::header::ACCEPT, "application/json")
            .header(
                hyper::header::USER_AGENT,
                format!("loam-mail/{}", env!("CARGO_PKG_VERSION")),
            )
            .header(hyper::header::CONNECTION, "close")
            .body(Full::new(Bytes::new()))
            .map_err(|_| ProviderError::Unavailable("could not construct Gmail API request"))?;
        send_http(request, tls_host, loopback, MAX_API_BODY).await
    }

    async fn get_profile(&mut self) -> Result<ProfileResponse, ProviderError> {
        let (status, body) = self.api_get("profile").await?;
        if status != 200 {
            return Err(map_api_status(status));
        }
        serde_json::from_slice(&body)
            .map_err(|_| ProviderError::Protocol("profile response could not be read"))
    }

    async fn get_profile_history_id(&mut self) -> Result<String, ProviderError> {
        let profile = self.get_profile().await?;
        Ok(profile.history_id.unwrap_or_default())
    }

    fn current_label(&self) -> Result<&str, ProviderError> {
        self.open_label
            .as_deref()
            .ok_or(ProviderError::Refused("no mailbox is open"))
    }

    fn is_open_header_only(&self) -> bool {
        self.open_label
            .as_deref()
            .is_some_and(|label| self.header_only_labels.contains(label))
    }

    async fn fetch_raw_message(
        &mut self,
        id: &str,
    ) -> Result<Option<RawMessageResponse>, ProviderError> {
        let encoded_id = percent_encode_segment(id);
        let (status, body) = self
            .api_get(&format!("messages/{encoded_id}?format=raw"))
            .await?;
        if status == 404 {
            return Ok(None);
        }
        if status != 200 {
            return Err(map_api_status(status));
        }
        let parsed: RawMessageResponse = serde_json::from_slice(&body)
            .map_err(|_| ProviderError::Protocol("raw message response could not be read"))?;
        Ok(Some(parsed))
    }

    async fn fetch_metadata_message(
        &mut self,
        id: &str,
    ) -> Result<Option<MetadataMessageResponse>, ProviderError> {
        let encoded_id = percent_encode_segment(id);
        let (status, body) = self
            .api_get(&format!("messages/{encoded_id}?format=metadata"))
            .await?;
        if status == 404 {
            return Ok(None);
        }
        if status != 200 {
            return Err(map_api_status(status));
        }
        let parsed: MetadataMessageResponse = serde_json::from_slice(&body)
            .map_err(|_| ProviderError::Protocol("metadata message response could not be read"))?;
        Ok(Some(parsed))
    }

    async fn fetch_minimal_message(
        &mut self,
        id: &str,
    ) -> Result<Option<MinimalMessageResponse>, ProviderError> {
        let encoded_id = percent_encode_segment(id);
        let (status, body) = self
            .api_get(&format!("messages/{encoded_id}?format=minimal"))
            .await?;
        if status == 404 {
            return Ok(None);
        }
        if status != 200 {
            return Err(map_api_status(status));
        }
        let parsed: MinimalMessageResponse = serde_json::from_slice(&body)
            .map_err(|_| ProviderError::Protocol("minimal message response could not be read"))?;
        Ok(Some(parsed))
    }
}

fn map_api_status(status: u16) -> ProviderError {
    match status {
        401 => ProviderError::SignIn,
        403 => ProviderError::Refused("the Gmail API refused the request"),
        429 => ProviderError::Limit("the Gmail API rate limit was reached"),
        500..=599 => ProviderError::Unavailable("the Gmail API returned a server error"),
        _ => ProviderError::Protocol("the Gmail API returned an unexpected status"),
    }
}

/// Maps Gmail `labelIds` to the engine's observation flags (`\Seen` when
/// `UNREAD` is absent, `\Flagged` when `STARRED` is present).
#[must_use]
pub fn flags_from_labels(label_ids: &[String]) -> Vec<String> {
    let mut flags = Vec::new();
    if !label_ids.iter().any(|l| l == "UNREAD") {
        flags.push("\\Seen".to_string());
    }
    if label_ids.iter().any(|l| l == "STARRED") {
        flags.push("\\Flagged".to_string());
    }
    flags
}

/// Whether `label_ids` includes any mailbox label that is NOT header-only
/// (section 5.5: a message in `SPAM`/`TRASH` that also carries a non-header-only
/// label is held whole).
fn carries_non_header_only_label(
    label_ids: &[String],
    header_only_labels: &HashSet<String>,
) -> bool {
    label_ids.iter().any(|label| {
        !header_only_labels.contains(label) && !SKIPPED_LABELS.contains(&label.as_str())
    })
}

fn role_for_gmail_label(id: &str) -> Role {
    match id {
        "INBOX" => Role::Inbox,
        "SENT" => Role::Sent,
        "TRASH" => Role::Trash,
        "SPAM" => Role::Junk,
        _ => Role::None,
    }
}

#[derive(Deserialize)]
struct ProfileResponse {
    #[serde(rename = "emailAddress")]
    email_address: Option<String>,
    #[serde(rename = "historyId")]
    history_id: Option<String>,
}

#[derive(Deserialize)]
struct LabelsResponse {
    #[serde(default)]
    labels: Vec<LabelItem>,
}

#[derive(Deserialize)]
struct LabelItem {
    id: String,
    name: String,
    #[serde(rename = "type", default)]
    label_type: String,
}

#[derive(Deserialize)]
struct MessagesListResponse {
    #[serde(default)]
    messages: Vec<MessageRef>,
    #[serde(rename = "nextPageToken")]
    next_page_token: Option<String>,
}

#[derive(Deserialize)]
struct MessageRef {
    id: String,
}

#[derive(Deserialize)]
struct RawMessageResponse {
    id: String,
    #[serde(rename = "threadId")]
    thread_id: Option<String>,
    #[serde(rename = "labelIds", default)]
    label_ids: Vec<String>,
    #[serde(rename = "sizeEstimate", default)]
    size_estimate: u64,
    #[serde(rename = "internalDate")]
    internal_date: Option<String>,
    raw: Option<String>,
}

#[derive(Deserialize)]
struct MetadataMessageResponse {
    id: String,
    #[serde(rename = "threadId")]
    thread_id: Option<String>,
    #[serde(rename = "labelIds", default)]
    label_ids: Vec<String>,
    #[serde(rename = "sizeEstimate", default)]
    size_estimate: u64,
    #[serde(rename = "internalDate")]
    internal_date: Option<String>,
    payload: Option<MetadataPayload>,
}

#[derive(Deserialize)]
struct MetadataPayload {
    #[serde(default)]
    headers: Vec<MetadataHeader>,
}

#[derive(Deserialize)]
struct MinimalMessageResponse {
    id: String,
    #[serde(rename = "threadId")]
    thread_id: Option<String>,
    #[serde(rename = "labelIds", default)]
    label_ids: Vec<String>,
    #[serde(rename = "sizeEstimate", default)]
    size_estimate: u64,
    #[serde(rename = "internalDate")]
    internal_date: Option<String>,
}

#[derive(Deserialize)]
struct HistoryListResponse {
    #[serde(default)]
    history: Vec<HistoryRecord>,
    #[serde(rename = "historyId")]
    history_id: Option<String>,
    #[serde(rename = "nextPageToken")]
    next_page_token: Option<String>,
}

#[derive(Deserialize)]
struct HistoryRecord {
    #[serde(rename = "messagesAdded", default)]
    messages_added: Vec<HistoryMessageEvent>,
    #[serde(rename = "messagesDeleted", default)]
    messages_deleted: Vec<HistoryMessageEvent>,
    #[serde(rename = "labelsAdded", default)]
    labels_added: Vec<HistoryLabelEvent>,
    #[serde(rename = "labelsRemoved", default)]
    labels_removed: Vec<HistoryLabelEvent>,
}

#[derive(Deserialize)]
struct HistoryMessageEvent {
    message: HistoryMessageRef,
}

#[derive(Deserialize)]
struct HistoryLabelEvent {
    message: HistoryMessageRef,
    #[serde(rename = "labelIds", default)]
    label_ids: Vec<String>,
}

#[derive(Deserialize)]
struct HistoryMessageRef {
    id: String,
    #[serde(rename = "labelIds", default)]
    label_ids: Vec<String>,
}

#[async_trait]
impl Provider for GmailProvider {
    async fn mailboxes(&mut self) -> Result<Vec<RemoteMailbox>, ProviderError> {
        let (status, body) = self.api_get("labels").await?;
        if status != 200 {
            return Err(map_api_status(status));
        }
        let parsed: LabelsResponse = serde_json::from_slice(&body)
            .map_err(|_| ProviderError::Protocol("labels response could not be read"))?;
        let mut mailboxes = Vec::new();
        for label in parsed.labels {
            if SKIPPED_LABELS.contains(&label.id.as_str()) {
                continue;
            }
            let is_known_system = matches!(
                label.id.as_str(),
                "INBOX"
                    | "SENT"
                    | "TRASH"
                    | "SPAM"
                    | "CATEGORY_PERSONAL"
                    | "CATEGORY_SOCIAL"
                    | "CATEGORY_PROMOTIONS"
                    | "CATEGORY_UPDATES"
                    | "CATEGORY_FORUMS"
            );
            if label.label_type == "user" || is_known_system {
                let role = role_for_gmail_label(&label.id);
                mailboxes.push(RemoteMailbox {
                    key: label.id,
                    name: label.name,
                    role,
                });
            }
        }
        // Synthetic account-wide "All Mail" mailbox covering archived messages
        // that carry no category or user label while keeping SPAM/TRASH
        // header-only (section 5.5).
        mailboxes.push(RemoteMailbox {
            key: ALL_MAIL_KEY.to_string(),
            name: "All Mail".to_string(),
            role: Role::All,
        });
        Ok(mailboxes)
    }

    async fn open(&mut self, mailbox: &str) -> Result<Opened, ProviderError> {
        self.open_label = Some(mailbox.to_string());
        Ok(Opened {
            validity: "1".to_string(),
        })
    }

    async fn list(&mut self) -> Result<Listing, ProviderError> {
        let label = self.current_label()?.to_string();
        let is_all = label == ALL_MAIL_KEY;
        // Capture historyId BEFORE listing so changes arriving during listing
        // are still seen on the next incremental pass.
        let cursor = self.get_profile_history_id().await?;
        let mut ids = Vec::new();
        let mut seen = HashSet::new();
        let mut seen_tokens = HashSet::new();
        let mut page_token: Option<String> = None;
        for _ in 0..MAX_PAGES {
            let mut params = vec![("maxResults", "500")];
            if is_all {
                // Account-wide non-spam/non-trash mail: omit `labelIds` and keep
                // `includeSpamTrash=false` so SPAM and TRASH stay header-only.
                params.push(("includeSpamTrash", "false"));
            } else {
                params.push(("labelIds", label.as_str()));
                params.push(("includeSpamTrash", "true"));
            }
            let token_owned;
            if let Some(token) = &page_token {
                token_owned = token.clone();
                params.push(("pageToken", token_owned.as_str()));
            }
            let query = form_encode(&params);
            let (status, body) = self.api_get(&format!("messages?{query}")).await?;
            if status != 200 {
                return Err(map_api_status(status));
            }
            let page: MessagesListResponse = serde_json::from_slice(&body)
                .map_err(|_| ProviderError::Protocol("messages.list response could not be read"))?;
            for item in page.messages {
                if seen.insert(item.id.clone()) {
                    ids.push(item.id);
                }
            }
            match page.next_page_token.filter(|t| !t.is_empty()) {
                Some(next) => {
                    if !seen_tokens.insert(next.clone()) {
                        return Err(ProviderError::Protocol(
                            "gmail messages.list pagination token repeated",
                        ));
                    }
                    page_token = Some(next);
                }
                None => {
                    page_token = None;
                    break;
                }
            }
        }
        if page_token.is_some() {
            return Err(ProviderError::Protocol(
                "gmail messages.list pagination exceeded page limit",
            ));
        }
        Ok(Listing { ids, cursor })
    }

    async fn changes(&mut self, cursor: &str) -> Result<Since, ProviderError> {
        let label = self.current_label()?.to_string();
        let is_all = label == ALL_MAIL_KEY;
        if cursor.is_empty() {
            return Ok(Since::TooOld);
        }
        let mut latest_history_id = cursor.to_string();
        let mut page_token: Option<String> = None;
        let mut seen_tokens = HashSet::new();

        #[derive(Clone, Copy, PartialEq, Eq)]
        enum Net {
            Added,
            Removed,
            FlagChanged,
        }
        let mut net: BTreeMap<String, (Net, Option<Vec<String>>)> = BTreeMap::new();
        let mut order: Vec<String> = Vec::new();
        let has_spam_or_trash =
            |labels: &[String]| labels.iter().any(|l| l == "SPAM" || l == "TRASH");

        for _ in 0..MAX_PAGES {
            let max_str = MAX_RESULTS.to_string();
            let mut params = vec![("startHistoryId", cursor), ("maxResults", max_str.as_str())];
            if !is_all {
                params.push(("labelId", label.as_str()));
            }
            let token_owned;
            if let Some(token) = &page_token {
                token_owned = token.clone();
                params.push(("pageToken", token_owned.as_str()));
            }
            let query = form_encode(&params);
            let (status, body) = self.api_get(&format!("history?{query}")).await?;
            if status == 404 {
                return Ok(Since::TooOld);
            }
            if status != 200 {
                return Err(map_api_status(status));
            }
            let page: HistoryListResponse = serde_json::from_slice(&body)
                .map_err(|_| ProviderError::Protocol("history.list response could not be read"))?;
            if let Some(hid) = page.history_id.filter(|h| !h.is_empty()) {
                latest_history_id = hid;
            }
            for record in page.history {
                for ev in record.messages_added {
                    if is_all && has_spam_or_trash(&ev.message.label_ids) {
                        continue;
                    }
                    let id = ev.message.id;
                    if !net.contains_key(&id) {
                        order.push(id.clone());
                    }
                    net.insert(id, (Net::Added, Some(ev.message.label_ids)));
                }
                for ev in record.labels_added {
                    let id = ev.message.id;
                    if is_all {
                        if !net.contains_key(&id) {
                            order.push(id.clone());
                        }
                        if has_spam_or_trash(&ev.label_ids) {
                            net.insert(id, (Net::Removed, None));
                        } else if !has_spam_or_trash(&ev.message.label_ids) {
                            let prev = net.get(&id).map(|(state, _)| *state);
                            let state = match prev {
                                Some(Net::Added) => Net::Added,
                                Some(Net::Removed) => Net::Removed,
                                _ => Net::FlagChanged,
                            };
                            net.insert(id, (state, Some(ev.message.label_ids)));
                        }
                        continue;
                    }
                    if !net.contains_key(&id) {
                        order.push(id.clone());
                    }
                    if ev.label_ids.iter().any(|l| l == &label) {
                        net.insert(id, (Net::Added, Some(ev.message.label_ids)));
                    } else {
                        let prev = net.get(&id).map(|(state, _)| *state);
                        let state = match prev {
                            Some(Net::Added) => Net::Added,
                            Some(Net::Removed) => Net::Removed,
                            _ => Net::FlagChanged,
                        };
                        net.insert(id, (state, Some(ev.message.label_ids)));
                    }
                }
                for ev in record.labels_removed {
                    let id = ev.message.id;
                    if is_all {
                        if !net.contains_key(&id) {
                            order.push(id.clone());
                        }
                        if has_spam_or_trash(&ev.label_ids)
                            && !has_spam_or_trash(&ev.message.label_ids)
                        {
                            net.insert(id, (Net::Added, Some(ev.message.label_ids)));
                        } else {
                            let prev = net.get(&id).map(|(state, _)| *state);
                            let state = match prev {
                                Some(Net::Added) => Net::Added,
                                Some(Net::Removed) => Net::Removed,
                                _ => Net::FlagChanged,
                            };
                            net.insert(id, (state, Some(ev.message.label_ids)));
                        }
                        continue;
                    }
                    if !net.contains_key(&id) {
                        order.push(id.clone());
                    }
                    if ev.label_ids.iter().any(|l| l == &label) {
                        net.insert(id, (Net::Removed, None));
                    } else {
                        let prev = net.get(&id).map(|(state, _)| *state);
                        let state = match prev {
                            Some(Net::Added) => Net::Added,
                            Some(Net::Removed) => Net::Removed,
                            _ => Net::FlagChanged,
                        };
                        net.insert(id, (state, Some(ev.message.label_ids)));
                    }
                }
                for ev in record.messages_deleted {
                    let id = ev.message.id;
                    if !net.contains_key(&id) {
                        order.push(id.clone());
                    }
                    net.insert(id, (Net::Removed, None));
                }
            }
            match page.next_page_token.filter(|t| !t.is_empty()) {
                Some(next) => {
                    if !seen_tokens.insert(next.clone()) {
                        return Err(ProviderError::Protocol(
                            "gmail history.list pagination token repeated",
                        ));
                    }
                    page_token = Some(next);
                }
                None => {
                    page_token = None;
                    break;
                }
            }
        }
        if page_token.is_some() {
            return Err(ProviderError::Protocol(
                "gmail history.list pagination exceeded page limit",
            ));
        }

        let mut added = Vec::new();
        let mut removed = Vec::new();
        let mut flags = Vec::new();
        // Newest-first for added messages (history is chronological, so reverse).
        for id in order.into_iter().rev() {
            if let Some((state, labels)) = net.get(&id) {
                match state {
                    Net::Added => {
                        // Also carry final flags so an already-shown message that
                        // cycled out of and back into the label with flag changes
                        // still updates its flags (`Store::record_flags` ignores
                        // brand-new IDs not yet shown).
                        if let Some(labels) = labels {
                            flags.push(FlagsSeen {
                                provider_id: id.clone(),
                                flags: flags_from_labels(labels),
                            });
                        }
                        added.push(id);
                    }
                    Net::Removed => removed.push(id),
                    Net::FlagChanged => {
                        if let Some(labels) = labels {
                            flags.push(FlagsSeen {
                                provider_id: id,
                                flags: flags_from_labels(labels),
                            });
                        }
                    }
                }
            }
        }

        Ok(Since::Changes(Changes {
            added,
            gone: Gone::Named(removed),
            flags,
            cursor: latest_history_id,
            held: None,
        }))
    }

    async fn flags(&mut self) -> Result<Vec<FlagsSeen>, ProviderError> {
        Ok(Vec::new())
    }

    async fn flags_for(
        &mut self,
        shown: &HashSet<String>,
    ) -> Result<Vec<FlagsSeen>, ProviderError> {
        let mut out = Vec::with_capacity(shown.len());
        let mut ids: Vec<&String> = shown.iter().collect();
        ids.sort();
        for id in ids {
            if let Some(msg) = self.fetch_minimal_message(id).await? {
                out.push(FlagsSeen {
                    provider_id: msg.id,
                    flags: flags_from_labels(&msg.label_ids),
                });
            }
        }
        Ok(out)
    }

    fn supports_parts(&self) -> bool {
        false
    }

    fn header_batch_size(&self, default: usize) -> usize {
        default.min(GMAIL_HEADER_BATCH)
    }

    async fn headers(&mut self, ids: &[String]) -> Result<Vec<HeaderSeen>, ProviderError> {
        self.headers_with_held(ids, &HashSet::new()).await
    }

    async fn headers_with_held(
        &mut self,
        ids: &[String],
        already_held: &HashSet<String>,
    ) -> Result<Vec<HeaderSeen>, ProviderError> {
        let open_label = self.current_label()?.to_string();
        let header_only = self.is_open_header_only();
        let belongs = |label_ids: &[String]| -> bool {
            if open_label == ALL_MAIL_KEY {
                !label_ids.iter().any(|l| l == "SPAM" || l == "TRASH")
            } else {
                label_ids.iter().any(|l| l == &open_label)
            }
        };
        let mut out = Vec::with_capacity(ids.len());
        for id in ids {
            if already_held.contains(id) {
                let Some(min_msg) = self.fetch_minimal_message(id).await? else {
                    continue;
                };
                if !belongs(&min_msg.label_ids) {
                    continue;
                }
                let internal_date = min_msg
                    .internal_date
                    .as_deref()
                    .and_then(|s| s.parse::<i64>().ok());
                out.push(HeaderSeen {
                    provider_id: min_msg.id,
                    provider_thread: min_msg.thread_id,
                    reported_size: min_msg.size_estimate,
                    internal_date,
                    flags: flags_from_labels(&min_msg.label_ids),
                    header_block: Vec::new(),
                    metadata_only: true,
                    whole: None,
                });
                continue;
            }
            if header_only {
                let Some(meta) = self.fetch_metadata_message(id).await? else {
                    continue;
                };
                if !belongs(&meta.label_ids) {
                    continue;
                }
                // Section 5.5: a message in SPAM/TRASH that also carries a
                // non-header-only label is held whole.
                if carries_non_header_only_label(&meta.label_ids, &self.header_only_labels) {
                    if let Some(raw_msg) = self.fetch_raw_message(id).await?
                        && belongs(&raw_msg.label_ids)
                    {
                        out.push(raw_to_header_seen(raw_msg)?);
                    }
                    continue;
                }
                let headers = meta.payload.map(|p| p.headers).unwrap_or_default();
                let meta_json = canonical_metadata_json(&headers);
                let internal_date = meta
                    .internal_date
                    .as_deref()
                    .and_then(|s| s.parse::<i64>().ok());
                out.push(HeaderSeen {
                    provider_id: meta.id,
                    provider_thread: meta.thread_id,
                    reported_size: meta.size_estimate,
                    internal_date,
                    flags: flags_from_labels(&meta.label_ids),
                    header_block: meta_json,
                    metadata_only: true,
                    whole: None,
                });
            } else {
                let Some(raw_msg) = self.fetch_raw_message(id).await? else {
                    continue;
                };
                if !belongs(&raw_msg.label_ids) {
                    continue;
                }
                out.push(raw_to_header_seen(raw_msg)?);
            }
        }
        Ok(out)
    }

    async fn messages(&mut self, ids: &[String]) -> Result<Vec<Fetched>, ProviderError> {
        let mut out = Vec::with_capacity(ids.len());
        for id in ids {
            let Some(raw_msg) = self.fetch_raw_message(id).await? else {
                continue;
            };
            let Some(encoded) = raw_msg.raw else {
                continue;
            };
            let bytes = base64url_decode(&encoded).ok_or(ProviderError::Protocol(
                "invalid base64url in Gmail raw message",
            ))?;
            if bytes.len() > MAX_DECODED_MESSAGE_BYTES {
                return Err(ProviderError::Protocol(
                    "Gmail raw message exceeds maximum decoded size",
                ));
            }
            out.push(Fetched {
                provider_id: raw_msg.id,
                bytes,
            });
        }
        Ok(out)
    }

    async fn structure(&mut self, _id: &str) -> Result<Option<Structure>, ProviderError> {
        Err(ProviderError::Refused(
            "Gmail fetches messages whole rather than in MIME parts",
        ))
    }

    async fn parts(
        &mut self,
        _id: &str,
        _places: &[String],
    ) -> Result<Vec<PartFetched>, ProviderError> {
        Err(ProviderError::Refused(
            "Gmail fetches messages whole rather than in MIME parts",
        ))
    }

    async fn returned(&mut self) -> Result<Returned, ProviderError> {
        let listing = self.list().await?;
        let held = u64::try_from(listing.ids.len()).unwrap_or(u64::MAX);
        Ok(Returned {
            ids: listing.ids,
            held_when_opened: held,
        })
    }

    async fn close(&mut self) {}
}

fn raw_to_header_seen(raw_msg: RawMessageResponse) -> Result<HeaderSeen, ProviderError> {
    let encoded = raw_msg.raw.ok_or(ProviderError::Protocol(
        "Gmail raw message missing `raw` field",
    ))?;
    let bytes = base64url_decode(&encoded).ok_or(ProviderError::Protocol(
        "invalid base64url in Gmail raw message",
    ))?;
    if bytes.len() > MAX_DECODED_MESSAGE_BYTES {
        return Err(ProviderError::Protocol(
            "Gmail raw message exceeds maximum decoded size",
        ));
    }
    let header_block = extract_header_block(&bytes).to_vec();
    let reported_size = if raw_msg.size_estimate > 0 {
        raw_msg.size_estimate
    } else {
        u64::try_from(bytes.len()).unwrap_or(u64::MAX)
    };
    let internal_date = raw_msg
        .internal_date
        .as_deref()
        .and_then(|s| s.parse::<i64>().ok());
    Ok(HeaderSeen {
        provider_id: raw_msg.id,
        provider_thread: raw_msg.thread_id,
        reported_size,
        internal_date,
        flags: flags_from_labels(&raw_msg.label_ids),
        header_block,
        metadata_only: false,
        whole: Some(bytes),
    })
}
