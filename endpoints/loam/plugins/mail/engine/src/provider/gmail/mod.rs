//! Gmail API provider and OAuth Desktop app sign-in (the specification's
//! sections 5.3, 5.4, 5.5, 5.7, 6.1, 9.2, 9.3, 9.5 and 13): sync reads through
//! the API, the change commands of step D1 change labels with
//! `messages.batchModify`, and mail is sent with `messages.send`.

mod oauth;
mod send;

pub use oauth::{
    BackoffConfig, DEFAULT_BACKOFF_CEILING, DEFAULT_BACKOFF_INITIAL, DEFAULT_BACKOFF_MAX_TOTAL,
    GMAIL_API_HOST, GMAIL_MODIFY_SCOPE, GMAIL_READONLY_SCOPE, GOOGLE_AUTH_PREFIX, GOOGLE_TOKEN_URI,
    GmailCredential, GmailEndpoint, OAuthClientConfig, base64url_decode, base64url_encode,
    build_auth_url, oauth_state, parse_stored_credential, pkce_pair, refresh_access_token,
    run_loopback_sign_in,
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
    Changes, Connector, Copied, Fetched, FlagsSeen, Gone, Listing, NextId, Opened, OpenedToChange,
    PartFetched, Provider, ProviderError, RemoteMailbox, Returned, Role, Since,
};
use crate::store::{AccountRow, HeaderSeen};

use oauth::{
    ALL_MAIL_KEY, ApiConnection, GMAIL_HEADER_BATCH, MAX_API_BODY, MAX_DECODED_MESSAGE_BYTES,
    MAX_PAGES, MAX_RESULTS, SKIPPED_LABELS, form_encode, is_rate_limited, percent_encode_segment,
};

/// Credentials lookup function for [`GmailConnector`].
pub type GmailCredentialLookup =
    Arc<dyn Fn(&AccountRow) -> Result<GmailCredential, ProviderError> + Send + Sync>;

/// Each message's labels as last read, by id; `None` where Gmail answered
/// that the message is gone.
type LabelsRead = BTreeMap<String, Option<Vec<String>>>;

/// Active Gmail API session implementing [`Provider`].
struct GmailProvider {
    endpoint: GmailEndpoint,
    backoff: BackoffConfig,
    credential: GmailCredential,
    access_token: String,
    open_label: Option<String>,
    header_only_labels: HashSet<String>,
    /// Every label is read as headers alone, by `format=metadata`: no
    /// message is fetched whole ([`GmailConnector::reading_headers_only`]).
    headers_only: bool,
    /// The connection kept open between this session's requests.
    http: ApiConnection,
    /// The labels each message had when they were last read for a change,
    /// with the label then open: `present` and `flags_of` ask about the same
    /// ids one after the other, and read them once. A write empties it.
    labels_read: Option<(String, LabelsRead)>,
}

/// Connects to Gmail accounts over the Gmail REST API.
pub struct GmailConnector {
    endpoint: GmailEndpoint,
    backoff: BackoffConfig,
    /// How long a send may take to sign in, and then to send.
    send_limits: (Duration, Duration),
    credentials: GmailCredentialLookup,
    headers_only: bool,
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
            send_limits: (send::SESSION_LIMIT, send::SEND_LIMIT),
            credentials: Arc::new(credentials),
            headers_only: false,
        }
    }

    /// Reads every label's messages as headers alone, by `format=metadata`,
    /// so that no message is fetched whole: for a run on the owner's account
    /// that keeps no message's text (step D2's live Gmail run).
    #[must_use]
    pub fn reading_headers_only(mut self) -> Self {
        self.headers_only = true;
        self
    }

    /// Overrides the rate-limit backoff parameters (for fast tests).
    #[must_use]
    pub fn with_backoff(mut self, backoff: BackoffConfig) -> Self {
        self.backoff = backoff;
        self
    }

    /// Overrides how long a send may take to sign in, and then to send (for
    /// fast tests).
    #[must_use]
    pub fn with_send_limit(mut self, limit: Duration) -> Self {
        self.send_limits = (limit, limit);
        self
    }

    /// Signs in to `account` and checks that the sign-in is that account's.
    /// With `to_change`, a sign-in that may only read is refused before
    /// Google is asked anything.
    async fn session(
        &self,
        account: &AccountRow,
        backoff: BackoffConfig,
        to_change: bool,
    ) -> Result<GmailProvider, ProviderError> {
        if account.provider != "gmail" {
            return Err(ProviderError::Refused("not a Gmail account"));
        }
        let credential = (self.credentials)(account)?;
        if to_change && !credential.may_change() {
            return Err(ProviderError::ReadOnly);
        }
        let access_token = refresh_access_token(&self.endpoint, &credential).await?;
        let mut provider = GmailProvider {
            endpoint: self.endpoint.clone(),
            backoff,
            credential,
            access_token,
            open_label: None,
            labels_read: None,
            headers_only: self.headers_only,
            header_only_labels: HashSet::from(["SPAM".to_string(), "TRASH".to_string()]),
            http: ApiConnection::new(&self.endpoint).await?,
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
            Some(email) if email.eq_ignore_ascii_case(account.address.trim()) => Ok(provider),
            _ => Err(ProviderError::SignIn),
        }
    }
}

#[async_trait]
impl Connector for GmailConnector {
    async fn connect(&self, account: &AccountRow) -> Result<Box<dyn Provider>, ProviderError> {
        Ok(Box::new(self.session(account, self.backoff, false).await?))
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
        self.api_request(path_and_query, None).await
    }

    /// A `GET`, or a `POST` of the JSON `body`, with the backoff and refresh
    /// of [`Self::api_get`]. A request Gmail refused, for the rate or the
    /// access token, did nothing and is asked again. One whose answer was
    /// lost is asked again only when twice is the same as once
    /// ([`Self::api_request_once`]).
    async fn api_request(
        &mut self,
        path_and_query: &str,
        body: Option<&[u8]>,
    ) -> Result<(u16, Vec<u8>), ProviderError> {
        let mut refreshed = false;
        let mut delay = self.backoff.initial;
        let mut total_wait = Duration::ZERO;

        loop {
            let (status, answer) = self.api_request_once(path_and_query, body).await?;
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
            if is_rate_limited(status, &answer) {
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
            return Ok((status, answer));
        }
    }

    async fn api_request_once(
        &mut self,
        path_and_query: &str,
        body: Option<&[u8]>,
    ) -> Result<(u16, Vec<u8>), ProviderError> {
        let target = format!("/gmail/v1/users/me/{path_and_query}");
        let (host_header, tls_host, loopback) = match &self.endpoint {
            GmailEndpoint::Google => (
                GMAIL_API_HOST.to_string(),
                Some((GMAIL_API_HOST, 443u16)),
                None,
            ),
            GmailEndpoint::Loopback(addr) => (addr.to_string(), None, Some(*addr)),
        };
        let access_token = &self.access_token;
        let make = || {
            let builder = match body {
                Some(_) => hyper::Request::post(target.as_str())
                    .header(hyper::header::CONTENT_TYPE, "application/json"),
                None => hyper::Request::get(target.as_str()),
            };
            builder
                .header(hyper::header::HOST, host_header.as_str())
                .header(
                    hyper::header::AUTHORIZATION,
                    format!("Bearer {access_token}"),
                )
                .header(hyper::header::ACCEPT, "application/json")
                .header(
                    hyper::header::USER_AGENT,
                    format!("loam-mail/{}", env!("CARGO_PKG_VERSION")),
                )
                .body(Full::new(Bytes::copy_from_slice(body.unwrap_or_default())))
                .map_err(|_| ProviderError::Unavailable("could not construct Gmail API request"))
        };
        // Sent again after a kept connection fails only when sending it twice
        // is the same as once: a `GET`, or `messages.batchModify`, which sets
        // labels. `messages.send` is sent once.
        let may_repeat = body.is_none() || path_and_query.starts_with("messages/batchModify");
        self.http
            .send(make, may_repeat, tls_host, loopback, MAX_API_BODY)
            .await
    }

    async fn get_profile(&mut self) -> Result<ProfileResponse, ProviderError> {
        let (status, body) = self.api_get("profile").await?;
        if over_daily_limit(status, &body) {
            return Err(DAILY_LIMIT);
        }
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

    /// Fills in the labels Gmail left out of history messages, read with
    /// `format=minimal` once each per pass (`read`): the labels a message
    /// has now, which is what the last of its events would say. A message
    /// Gmail no longer has is `None` in `read`: it is gone, not a message
    /// with no labels, whose flags would read as read and unstarred.
    async fn fill_history_labels(
        &mut self,
        history: &mut [HistoryRecord],
        read: &mut BTreeMap<String, Option<Vec<String>>>,
    ) -> Result<(), ProviderError> {
        for record in history.iter_mut() {
            let refs = record
                .messages_added
                .iter_mut()
                .map(|ev| &mut ev.message)
                .chain(record.labels_added.iter_mut().map(|ev| &mut ev.message))
                .chain(record.labels_removed.iter_mut().map(|ev| &mut ev.message));
            for message in refs {
                if message.label_ids.is_some() {
                    continue;
                }
                if !read.contains_key(&message.id) {
                    let labels = self
                        .fetch_minimal_message(&message.id)
                        .await?
                        .map(|msg| msg.label_ids);
                    read.insert(message.id.clone(), labels);
                }
                message.label_ids =
                    Some(read.get(&message.id).cloned().flatten().unwrap_or_default());
            }
        }
        Ok(())
    }

    /// The labels of each of `ids` that Gmail returns and that the open
    /// mailbox holds now, by id. All Mail holds every message not in spam or
    /// trash.
    async fn labels_in_open(
        &mut self,
        ids: &[String],
    ) -> Result<BTreeMap<String, Vec<String>>, ProviderError> {
        let label = self.current_label()?.to_string();
        let mut read = match self.labels_read.take() {
            Some((open, read)) if open == label => read,
            _ => BTreeMap::new(),
        };
        for id in ids {
            if read.contains_key(id) {
                continue;
            }
            // `None` when Gmail no longer has it; a message with no label
            // at all is still in All Mail.
            let labels = self
                .fetch_minimal_message(id)
                .await?
                .map(|msg| msg.label_ids);
            read.insert(id.clone(), labels);
        }
        let held = ids
            .iter()
            .filter_map(|id| match read.get(id) {
                Some(Some(labels)) if holds(&label, labels) => Some((id.clone(), labels.clone())),
                _ => None,
            })
            .collect();
        self.labels_read = Some((label, read));
        Ok(held)
    }

    /// Which of `ids` carry the label `to` after a change: a message Gmail
    /// no longer has, or one another client moved in between, is left out,
    /// and the engine finds it missing rather than changed.
    async fn confirmed(&mut self, ids: &[String], to: &str) -> Result<Copied, ProviderError> {
        let mut went = Vec::new();
        for id in ids {
            if let Some(msg) = self.fetch_minimal_message(id).await?
                && holds(to, &msg.label_ids)
            {
                went.push((id.clone(), id.clone()));
            }
        }
        Ok(Copied {
            validity: "1".to_string(),
            ids: went,
        })
    }

    /// Adds `add` to and removes `remove` from every message `ids` names, at
    /// most 1 000 a request, as `messages.batchModify` takes. Asked again,
    /// it changes nothing more, so a request whose answer was lost is safe
    /// to ask again.
    async fn batch_modify(
        &mut self,
        ids: &[String],
        add: &[&str],
        remove: &[&str],
    ) -> Result<(), ProviderError> {
        self.labels_read = None;
        if ids.is_empty() || (add.is_empty() && remove.is_empty()) {
            return Ok(());
        }
        if !self.credential.may_change() {
            return Err(ProviderError::ReadOnly);
        }
        for chunk in ids.chunks(BATCH_MODIFY_MOST) {
            let body = serde_json::json!({
                "ids": chunk,
                "addLabelIds": add,
                "removeLabelIds": remove,
            })
            .to_string();
            let (status, answer) = self
                .api_request("messages/batchModify", Some(body.as_bytes()))
                .await?;
            if status == 403 && lacks_scope(&answer) {
                return Err(ProviderError::ReadOnly);
            }
            if !matches!(status, 200 | 204) {
                return Err(map_api_status(status));
            }
        }
        Ok(())
    }
}

/// Labels only Gmail sets: a request may not add or remove them.
const FIXED_LABELS: &[&str] = &["SENT", "DRAFT"];

/// The most ids one `messages.batchModify` takes, by Google's documentation.
const BATCH_MODIFY_MOST: usize = 1_000;

/// Whether a message with `label_ids` is in the mailbox `label`: All Mail
/// holds every message not in spam or trash, and a category its messages
/// not in spam or trash. The sync, a change's check of what is there and its
/// confirmation all ask this one question.
fn holds(label: &str, label_ids: &[String]) -> bool {
    let spam_or_trash = label_ids.iter().any(|l| l == "SPAM" || l == "TRASH");
    if label == ALL_MAIL_KEY {
        !spam_or_trash
    } else {
        label_ids.iter().any(|l| l == label) && !(is_category(label) && spam_or_trash)
    }
}

/// The label a flag is, and whether setting the flag adds it: `\Seen` is
/// the absence of `UNREAD`, `\Flagged` is `STARRED`.
fn label_of_flag(flag: &str) -> Option<(&'static str, bool)> {
    match flag {
        "\\Seen" => Some(("UNREAD", false)),
        "\\Flagged" => Some(("STARRED", true)),
        _ => None,
    }
}

/// Whether a `403` says the access token lacks the scope the request needs:
/// Google's `insufficientPermissions`, or `ACCESS_TOKEN_SCOPE_INSUFFICIENT`.
/// A grant taken back to read-only answers so.
fn lacks_scope(answer: &[u8]) -> bool {
    names(answer, "insufficientPermissions") || names(answer, "ACCESS_TOKEN_SCOPE_INSUFFICIENT")
}

/// Whether Google refused a request for a limit of the day's, which waiting a
/// little does not end.
fn over_daily_limit(status: u16, answer: &[u8]) -> bool {
    status == 403 && names(answer, "dailyLimitExceeded")
}

const DAILY_LIMIT: ProviderError = ProviderError::Limit("the Gmail API's daily limit was reached");

/// Whether Gmail's `answer` names `reason`.
fn names(answer: &[u8], reason: &str) -> bool {
    std::str::from_utf8(answer).is_ok_and(|text| text.contains(reason))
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
///
/// A category does not count: Gmail sorts mail into its categories itself,
/// and keeps a message's category when the message goes to spam or the
/// trash, so counting it held every spam message of step B7's account whole.
fn carries_non_header_only_label(
    label_ids: &[String],
    header_only_labels: &HashSet<String>,
) -> bool {
    label_ids.iter().any(|label| {
        !header_only_labels.contains(label)
            && !SKIPPED_LABELS.contains(&label.as_str())
            && !is_category(label)
    })
}

/// Whether `label` is one of Gmail's categories (`CATEGORY_UPDATES` and the
/// others).
fn is_category(label: &str) -> bool {
    label.starts_with("CATEGORY_")
}

/// Whether the mailbox for `label` leaves out what is in spam or the trash,
/// as Gmail's own views of all mail and of a category do (section 5.5).
fn leaves_out_spam_and_trash(label: &str) -> bool {
    label == ALL_MAIL_KEY || is_category(label)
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
    /// The message's labels after the event. Gmail often leaves them out
    /// (a history message may carry only its id and thread): they are then
    /// read before the event is used ([`GmailProvider::fill_history_labels`]).
    #[serde(rename = "labelIds")]
    label_ids: Option<Vec<String>>,
}

impl HistoryMessageRef {
    fn labels(&self) -> &[String] {
        self.label_ids.as_deref().unwrap_or_default()
    }

    fn take_labels(&mut self) -> Vec<String> {
        self.label_ids.take().unwrap_or_default()
    }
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
                // A category leaves spam and the trash out, as Gmail shows it.
                let spam_and_trash = if is_category(&label) { "false" } else { "true" };
                params.push(("includeSpamTrash", spam_and_trash));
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
        // The labels read for history messages that came without them.
        let mut read_labels: BTreeMap<String, Option<Vec<String>>> = BTreeMap::new();
        // For a category: whether the message is in it after a change that
        // touched the category, spam or the trash; `None` for any other
        // change. The category holds a message that carries it and is
        // neither spam nor in the trash.
        let in_category = |changed: &[String], labels: &[String]| -> Option<bool> {
            let touched = changed.iter().any(|l| l == &label) || has_spam_or_trash(changed);
            (is_category(&label) && touched).then(|| holds(&label, labels))
        };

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
            let mut page: HistoryListResponse = serde_json::from_slice(&body)
                .map_err(|_| ProviderError::Protocol("history.list response could not be read"))?;
            self.fill_history_labels(&mut page.history, &mut read_labels)
                .await?;
            if let Some(hid) = page.history_id.filter(|h| !h.is_empty()) {
                latest_history_id = hid;
            }
            for record in page.history {
                for mut ev in record.messages_added {
                    if leaves_out_spam_and_trash(&label) && has_spam_or_trash(ev.message.labels()) {
                        continue;
                    }
                    let labels = ev.message.take_labels();
                    let id = ev.message.id;
                    if !net.contains_key(&id) {
                        order.push(id.clone());
                    }
                    net.insert(id, (Net::Added, Some(labels)));
                }
                for mut ev in record.labels_added {
                    let labels = ev.message.take_labels();
                    let id = ev.message.id;
                    if let Some(member) = in_category(&ev.label_ids, &labels) {
                        if !net.contains_key(&id) {
                            order.push(id.clone());
                        }
                        if member {
                            net.insert(id, (Net::Added, Some(labels)));
                        } else {
                            net.insert(id, (Net::Removed, None));
                        }
                        continue;
                    }
                    if is_all {
                        if !net.contains_key(&id) {
                            order.push(id.clone());
                        }
                        if has_spam_or_trash(&ev.label_ids) {
                            net.insert(id, (Net::Removed, None));
                        } else if !has_spam_or_trash(&labels) {
                            let prev = net.get(&id).map(|(state, _)| *state);
                            let state = match prev {
                                Some(Net::Added) => Net::Added,
                                Some(Net::Removed) => Net::Removed,
                                _ => Net::FlagChanged,
                            };
                            net.insert(id, (state, Some(labels)));
                        }
                        continue;
                    }
                    if !net.contains_key(&id) {
                        order.push(id.clone());
                    }
                    if ev.label_ids.iter().any(|l| l == &label) {
                        net.insert(id, (Net::Added, Some(labels)));
                    } else {
                        let prev = net.get(&id).map(|(state, _)| *state);
                        let state = match prev {
                            Some(Net::Added) => Net::Added,
                            Some(Net::Removed) => Net::Removed,
                            _ => Net::FlagChanged,
                        };
                        net.insert(id, (state, Some(labels)));
                    }
                }
                for mut ev in record.labels_removed {
                    let labels = ev.message.take_labels();
                    let id = ev.message.id;
                    if let Some(member) = in_category(&ev.label_ids, &labels) {
                        if !net.contains_key(&id) {
                            order.push(id.clone());
                        }
                        if member {
                            net.insert(id, (Net::Added, Some(labels)));
                        } else {
                            net.insert(id, (Net::Removed, None));
                        }
                        continue;
                    }
                    if is_all {
                        if !net.contains_key(&id) {
                            order.push(id.clone());
                        }
                        if has_spam_or_trash(&labels) {
                            // Still in spam or trash, so not in All Mail
                            // whatever label left (a trash takes the inbox
                            // label off after adding `TRASH`).
                            net.insert(id, (Net::Removed, None));
                        } else if has_spam_or_trash(&ev.label_ids) {
                            net.insert(id, (Net::Added, Some(labels)));
                        } else {
                            let prev = net.get(&id).map(|(state, _)| *state);
                            let state = match prev {
                                Some(Net::Added) => Net::Added,
                                Some(Net::Removed) => Net::Removed,
                                _ => Net::FlagChanged,
                            };
                            net.insert(id, (state, Some(labels)));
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
                        net.insert(id, (state, Some(labels)));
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
            // Gmail answered `404` for its labels: gone since the history
            // named it, whatever the history said last.
            if matches!(read_labels.get(&id), Some(None)) {
                removed.push(id);
                continue;
            }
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
        let header_only = self.headers_only || self.is_open_header_only();
        let belongs = |label_ids: &[String]| holds(&open_label, label_ids);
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
                if !self.headers_only
                    && carries_non_header_only_label(&meta.label_ids, &self.header_only_labels)
                {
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
        if self.headers_only {
            // Nothing whole: sync takes nothing returned as "not now".
            return Ok(Vec::new());
        }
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

    async fn open_to_change(&mut self, mailbox: &str) -> Result<OpenedToChange, ProviderError> {
        self.open_label = Some(mailbox.to_string());
        Ok(OpenedToChange {
            validity: "1".to_string(),
        })
    }

    /// Gmail has no next id: a message keeps its one id in every label, so
    /// a change whose answer was lost is found by that id
    /// ([`Provider::keeps_ids`]).
    async fn next_id(&mut self, _mailbox: &str) -> Result<NextId, ProviderError> {
        Ok(NextId {
            validity: "1".to_string(),
            next: "0".to_string(),
        })
    }

    fn keeps_ids(&self) -> bool {
        true
    }

    async fn labels_of(
        &mut self,
        ids: &[String],
    ) -> Result<Vec<(String, Vec<String>)>, ProviderError> {
        let mut out = Vec::with_capacity(ids.len());
        for id in ids {
            if let Some(message) = self.fetch_minimal_message(id).await? {
                let mut labels = message.label_ids;
                labels.sort();
                out.push((id.clone(), labels));
            }
        }
        Ok(out)
    }

    async fn present(&mut self, ids: &[String]) -> Result<Vec<String>, ProviderError> {
        Ok(self.labels_in_open(ids).await?.into_keys().collect())
    }

    async fn flags_of(&mut self, ids: &[String]) -> Result<Vec<FlagsSeen>, ProviderError> {
        Ok(self
            .labels_in_open(ids)
            .await?
            .into_iter()
            .map(|(provider_id, labels)| FlagsSeen {
                provider_id,
                flags: flags_from_labels(&labels),
            })
            .collect())
    }

    /// A copy adds the label `to`. Into trash or spam it is refused: Gmail
    /// takes a message out of the inbox when it adds `TRASH`, so the copy
    /// would be a move its undo could not take back. Into All Mail it is
    /// refused too: All Mail is no label, and a message in trash or spam
    /// would have to move out to be in it.
    async fn copy(&mut self, ids: &[String], to: &str) -> Result<Copied, ProviderError> {
        if matches!(to, "TRASH" | "SPAM" | ALL_MAIL_KEY) {
            return Err(ProviderError::Refused(
                "Gmail cannot copy mail into trash, spam or All Mail",
            ));
        }
        if !FIXED_LABELS.contains(&to) {
            self.batch_modify(ids, &[to], &[]).await?;
        }
        self.confirmed(ids, to).await
    }

    fn moves(&self) -> bool {
        true
    }

    /// A move adds the label `to` and removes the open one in one request,
    /// then reads which messages carry `to`. All Mail is no label: a move
    /// into it only removes (an archive), and one out of it only adds.
    /// `SENT` and `DRAFT` are Gmail's to set, and are never added or
    /// removed: a sent message moved to the trash stays sent.
    async fn move_to(&mut self, ids: &[String], to: &str) -> Result<Copied, ProviderError> {
        let from = self.current_label()?.to_string();
        if from != to {
            let changeable = |label: &&str| *label != ALL_MAIL_KEY && !FIXED_LABELS.contains(label);
            let add: Vec<&str> = [to].into_iter().filter(changeable).collect();
            let remove: Vec<&str> = [from.as_str()].into_iter().filter(changeable).collect();
            self.batch_modify(ids, &add, &remove).await?;
        }
        self.confirmed(ids, to).await
    }

    /// `\Seen` and `\Flagged` are labels. Gmail has no delete flag: a copy
    /// is removed by taking its label off in one step ([`Provider::remove`]),
    /// so setting or clearing `\Deleted` changes nothing.
    async fn set_flags(
        &mut self,
        ids: &[String],
        flags: &[&str],
        on: bool,
    ) -> Result<(), ProviderError> {
        let mut add = Vec::new();
        let mut remove = Vec::new();
        for flag in flags {
            if *flag == "\\Deleted" {
                continue;
            }
            let Some((label, adds)) = label_of_flag(flag) else {
                return Err(ProviderError::Refused("Gmail has no such flag"));
            };
            if adds == on {
                add.push(label);
            } else {
                remove.push(label);
            }
        }
        self.batch_modify(ids, &add, &remove).await
    }

    /// Takes the open label off the messages `ids` names. A message keeps its
    /// other labels and stays in All Mail, so this never removes the last of
    /// a message. All Mail is no label, and nothing is taken off it.
    async fn remove(&mut self, ids: &[String]) -> Result<(), ProviderError> {
        let label = self.current_label()?.to_string();
        if label == ALL_MAIL_KEY || FIXED_LABELS.contains(&label.as_str()) {
            return Ok(());
        }
        self.batch_modify(ids, &[], &[label.as_str()]).await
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
