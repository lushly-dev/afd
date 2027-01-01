//! A scripted Gmail REST API + OAuth 2.0 token server on loopback (the
//! specification's sections 5.5 and 14).
//!
//! Supports:
//! - OAuth 2.0 token endpoint (`POST /oauth2/token`) with PKCE S256
//!   verification, refresh token exchange, and scripted error injection
//!   (`invalid_grant`, `invalid_client`, `unauthorized_client`, `429`, `5xx`,
//!   malformed JSON, HTML proxy errors).
//! - Gmail API (`GET /gmail/v1/users/me/...`): `profile`, `labels`, paginated
//!   `messages` listing (newest-first, `labelIds`, `includeSpamTrash`),
//!   `messages/{id}` (`raw`, `metadata`, `minimal`), and paginated `history`
//!   listing with history expiry (`404 NOT_FOUND`).
//! - `POST /gmail/v1/users/me/messages/batchModify` (step D1's change
//!   commands), with Gmail's rule, seen by step B0's write probe, that adding
//!   `TRASH` takes `INBOX` off, a refusal of `SENT` and `DRAFT`, which Gmail
//!   sets itself, and answers that can be lost after the change is made.
//! - `POST /gmail/v1/users/me/messages/send`: the message filed under `SENT`,
//!   in the thread it names when its subject matches, and in the inbox when
//!   it is addressed to the account, as step B0's write probe saw.
//! - Fault injection: `429`, `403 rateLimitExceeded` / `userRateLimitExceeded`,
//!   sustained rate-limit refusals, `401` expired access token mid-pass,
//!   unreturned messages (`404` on `messages.get`), and multi-label / custom
//!   metadata header scenarios.

#![allow(dead_code, missing_docs, clippy::expect_used, clippy::unwrap_used)]

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::serve::ListenerExt;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::net::TcpListener;

#[cfg(feature = "test-doubles")]
use crate::derive_metadata::{MetadataHeader, extract_header_block};
#[cfg(feature = "test-doubles")]
use crate::provider::gmail::{
    GMAIL_MODIFY_SCOPE, GMAIL_READONLY_SCOPE, base64url_decode, base64url_encode,
};
#[cfg(not(feature = "test-doubles"))]
use loam_mail::derive_metadata::{MetadataHeader, extract_header_block};
#[cfg(not(feature = "test-doubles"))]
use loam_mail::provider::gmail::{
    GMAIL_MODIFY_SCOPE, GMAIL_READONLY_SCOPE, base64url_decode, base64url_encode,
};

pub const CLIENT_ID: &str = "test-gmail-client-id.apps.googleusercontent.com";
pub const CLIENT_SECRET: &str = "test-gmail-client-secret";
pub const REFRESH_TOKEN: &str = "1//test-gmail-refresh-token";
pub const USER_EMAIL: &str = "owner@gmail.com";

/// One HTTP request recorded by the scripted Gmail server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordedRequest {
    pub method: String,
    pub path: String,
    pub query: String,
}

/// Scripted fault for `POST /oauth2/token`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TokenFault {
    InvalidGrant,
    InvalidClient,
    UnauthorizedClient,
    RateLimit429,
    ServerError(u16),
    MalformedJson,
    HtmlErrorPage(u16),
    WrongScope(String),
    NoRefreshToken,
}

/// Scripted fault for `GET /gmail/v1/users/me/...`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApiFault {
    RateLimit429,
    RateLimit403(&'static str),
    Unauthorized401,
    ServerError(u16),
    MalformedJson,
}

/// A label in the scripted Gmail account.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GmailLabel {
    pub id: String,
    pub name: String,
    pub label_type: String,
}

/// A message in the scripted Gmail account.
#[derive(Debug, Clone)]
pub struct GmailMessage {
    pub id: String,
    pub thread_id: String,
    pub label_ids: Vec<String>,
    pub internal_date_ms: i64,
    pub raw: Vec<u8>,
    pub size_estimate: u64,
    /// Optional explicit metadata headers (if `None`, parsed from `raw`).
    pub metadata_headers: Option<Vec<MetadataHeader>>,
    /// Sequence number for newest-first ordering.
    pub order: u64,
}

/// One history event recorded when the scripted account mutates.
#[derive(Debug, Clone)]
pub enum HistoryEvent {
    MessageAdded {
        message_id: String,
        thread_id: String,
        label_ids: Vec<String>,
    },
    MessageDeleted {
        message_id: String,
        thread_id: String,
        removed_from: Vec<String>,
    },
    LabelsAdded {
        message_id: String,
        thread_id: String,
        added: Vec<String>,
        current_labels: Vec<String>,
    },
    LabelsRemoved {
        message_id: String,
        thread_id: String,
        removed: Vec<String>,
        current_labels: Vec<String>,
    },
}

/// One history record at a monotonic `history_id`.
#[derive(Debug, Clone)]
pub struct HistoryEntry {
    pub history_id: u64,
    pub event: HistoryEvent,
}

/// Registered OAuth authorization code for PKCE testing.
#[derive(Clone)]
pub struct PendingAuthCode {
    pub code: String,
    pub code_challenge: String,
    pub redirect_uri: String,
    pub scope: String,
    pub refresh_token: String,
}

impl std::fmt::Debug for PendingAuthCode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PendingAuthCode")
            .field("code", &"<redacted>")
            .field("code_challenge", &"<redacted>")
            .field("redirect_uri", &self.redirect_uri)
            .field("scope", &self.scope)
            .field("refresh_token", &"<redacted>")
            .finish()
    }
}

/// Scripted fault for one `messages.send`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SendFault {
    /// Refused with this status and reason: nothing is sent.
    Refused(u16, &'static str),
    /// Sent, and answered with this status, as if the answer were lost
    /// behind a gateway.
    SentThenError(u16),
    /// Sent, and the connection dropped with no answer.
    SentThenDropped,
    /// Sent, and never answered, with the connection left open.
    SentThenStalled,
    /// Sent, with the successful response delayed.
    SentThenDelayed(std::time::Duration),
}

/// One `messages.send` the scripted server carried out.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SentMessage {
    /// The message, decoded from `raw`.
    pub raw: Vec<u8>,
    /// The `threadId` it named.
    pub thread: Option<String>,
}

/// Shared mutable state of the scripted Gmail API server.
pub struct GmailWorld {
    pub email: String,
    pub client_id: String,
    pub client_secret: String,
    pub valid_refresh_tokens: HashSet<String>,
    pub active_access_tokens: HashSet<String>,
    pub next_token_seq: u64,
    pub auth_codes: HashMap<String, PendingAuthCode>,
    pub labels: Vec<GmailLabel>,
    pub messages: BTreeMap<String, GmailMessage>,
    pub unreturned: HashSet<String>,
    pub history_id: u64,
    pub min_history_id: u64,
    pub history: Vec<HistoryEntry>,
    pub next_order: u64,
    /// Max messages per `messages.list` page (`None` = honor `maxResults`).
    pub list_page_size: Option<usize>,
    /// Max history entries per `history.list` page (`None` = all).
    pub history_page_size: Option<usize>,
    /// Optional forced `nextPageToken` returned on every `messages.list` / `history.list` page (for pagination loop tests).
    pub force_next_page_token: Option<String>,
    pub token_faults: VecDeque<TokenFault>,
    pub api_faults: VecDeque<ApiFault>,
    /// When true, every Gmail API request returns `429` (for sustained backoff exhaustion).
    pub always_rate_limit: bool,
    /// Recorded HTTP requests (method, path, query).
    pub log: Vec<RecordedRequest>,
    /// How many connections the server has accepted.
    pub connections: u64,
    /// When true, every response asks the client to close its connection.
    pub close_connections: bool,
    /// Each `messages.batchModify` made: its ids, the labels it added and
    /// the labels it removed.
    pub modifies: Vec<BatchModify>,
    /// How many of the next `messages.batchModify` requests make their
    /// change and then answer `503`, as if the answer were lost.
    pub lose_modify_answers: usize,
    /// A message deleted just before the next `messages.batchModify` that
    /// names it, as if another client emptied it from the trash in between.
    pub delete_before_modify: Option<String>,
    /// Each `messages.send` carried out.
    pub sent: Vec<SentMessage>,
    /// When true, a request for the profile is never answered, with the
    /// connection left open.
    pub stall_profile: bool,
    /// Faults for the next `messages.send` requests.
    pub send_faults: VecDeque<SendFault>,
    /// When true, `messages.batchModify` and `messages.send` answer `403` as
    /// Google does for an access token without `gmail.modify`: a grant taken
    /// back to read-only.
    pub refuse_modify_scope: bool,
    /// When true, `history.list` leaves each message's `labelIds` out, as
    /// Gmail often does: a history message may carry only its id and thread.
    pub history_without_labels: bool,
}

/// One `messages.batchModify` the scripted server carried out.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BatchModify {
    pub ids: Vec<String>,
    pub add: Vec<String>,
    pub remove: Vec<String>,
}

impl std::fmt::Debug for GmailWorld {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GmailWorld")
            .field("email", &self.email)
            .field("client_id", &self.client_id)
            .field("client_secret", &"<redacted>")
            .field(
                "valid_refresh_tokens_count",
                &self.valid_refresh_tokens.len(),
            )
            .field(
                "active_access_tokens_count",
                &self.active_access_tokens.len(),
            )
            .field("auth_codes_count", &self.auth_codes.len())
            .field("labels_count", &self.labels.len())
            .field("messages_count", &self.messages.len())
            .field("history_id", &self.history_id)
            .finish()
    }
}

impl Default for GmailWorld {
    fn default() -> Self {
        let mut valid_refresh_tokens = HashSet::new();
        valid_refresh_tokens.insert(REFRESH_TOKEN.to_string());
        Self {
            email: USER_EMAIL.to_string(),
            client_id: CLIENT_ID.to_string(),
            client_secret: CLIENT_SECRET.to_string(),
            valid_refresh_tokens,
            active_access_tokens: HashSet::new(),
            next_token_seq: 1,
            auth_codes: HashMap::new(),
            labels: default_system_labels(),
            messages: BTreeMap::new(),
            unreturned: HashSet::new(),
            history_id: 100,
            min_history_id: 100,
            history: Vec::new(),
            next_order: 1,
            list_page_size: None,
            history_page_size: None,
            force_next_page_token: None,
            token_faults: VecDeque::new(),
            api_faults: VecDeque::new(),
            always_rate_limit: false,
            log: Vec::new(),
            connections: 0,
            close_connections: false,
            modifies: Vec::new(),
            lose_modify_answers: 0,
            delete_before_modify: None,
            sent: Vec::new(),
            stall_profile: false,
            send_faults: VecDeque::new(),
            refuse_modify_scope: false,
            history_without_labels: false,
        }
    }
}

fn default_system_labels() -> Vec<GmailLabel> {
    [
        "INBOX",
        "SENT",
        "TRASH",
        "SPAM",
        "DRAFT",
        "STARRED",
        "IMPORTANT",
        "UNREAD",
        "CHAT",
        "CATEGORY_PERSONAL",
        "CATEGORY_SOCIAL",
        "CATEGORY_PROMOTIONS",
        "CATEGORY_UPDATES",
        "CATEGORY_FORUMS",
    ]
    .into_iter()
    .map(|id| GmailLabel {
        id: id.to_string(),
        name: id.to_string(),
        label_type: "system".to_string(),
    })
    .collect()
}

impl GmailWorld {
    /// Adds a user label (e.g. `Label_1`, `"Work"`).
    pub fn add_user_label(&mut self, id: &str, name: &str) {
        self.labels.push(GmailLabel {
            id: id.to_string(),
            name: name.to_string(),
            label_type: "user".to_string(),
        });
    }

    /// Adds a message, advances `history_id`, and appends a `MessageAdded`
    /// history record.
    pub fn add_message(
        &mut self,
        id: &str,
        thread_id: &str,
        labels: &[&str],
        internal_date_ms: i64,
        raw: Vec<u8>,
    ) {
        self.history_id += 1;
        let order = self.next_order;
        self.next_order += 1;
        let label_ids: Vec<String> = labels.iter().map(|s| (*s).to_string()).collect();
        let size_estimate = u64::try_from(raw.len()).unwrap_or(u64::MAX);
        self.messages.insert(
            id.to_string(),
            GmailMessage {
                id: id.to_string(),
                thread_id: thread_id.to_string(),
                label_ids: label_ids.clone(),
                internal_date_ms,
                raw,
                size_estimate,
                metadata_headers: None,
                order,
            },
        );
        self.history.push(HistoryEntry {
            history_id: self.history_id,
            event: HistoryEvent::MessageAdded {
                message_id: id.to_string(),
                thread_id: thread_id.to_string(),
                label_ids,
            },
        });
    }

    /// Sets explicit metadata headers on an existing message (to simulate
    /// Gmail's decoded/normalized metadata headers).
    pub fn set_metadata_headers(&mut self, id: &str, headers: Vec<MetadataHeader>) {
        if let Some(msg) = self.messages.get_mut(id) {
            msg.metadata_headers = Some(headers);
        }
    }

    /// Adds `labels` to an existing message and records `LabelsAdded` history.
    pub fn add_labels(&mut self, id: &str, labels: &[&str]) {
        if let Some(msg) = self.messages.get_mut(id) {
            let mut added = Vec::new();
            for label in labels {
                if !msg.label_ids.iter().any(|l| l == label) {
                    msg.label_ids.push((*label).to_string());
                    added.push((*label).to_string());
                }
            }
            if !added.is_empty() {
                self.history_id += 1;
                self.history.push(HistoryEntry {
                    history_id: self.history_id,
                    event: HistoryEvent::LabelsAdded {
                        message_id: msg.id.clone(),
                        thread_id: msg.thread_id.clone(),
                        added,
                        current_labels: msg.label_ids.clone(),
                    },
                });
            }
        }
    }

    /// Removes `labels` from an existing message and records `LabelsRemoved`
    /// history.
    pub fn remove_labels(&mut self, id: &str, labels: &[&str]) {
        if let Some(msg) = self.messages.get_mut(id) {
            let mut removed = Vec::new();
            for label in labels {
                if let Some(pos) = msg.label_ids.iter().position(|l| l == label) {
                    msg.label_ids.remove(pos);
                    removed.push((*label).to_string());
                }
            }
            if !removed.is_empty() {
                self.history_id += 1;
                self.history.push(HistoryEntry {
                    history_id: self.history_id,
                    event: HistoryEvent::LabelsRemoved {
                        message_id: msg.id.clone(),
                        thread_id: msg.thread_id.clone(),
                        removed,
                        current_labels: msg.label_ids.clone(),
                    },
                });
            }
        }
    }

    /// Deletes a message and records `MessageDeleted` history.
    pub fn delete_message(&mut self, id: &str) {
        if let Some(msg) = self.messages.remove(id) {
            self.history_id += 1;
            self.history.push(HistoryEntry {
                history_id: self.history_id,
                event: HistoryEvent::MessageDeleted {
                    message_id: msg.id,
                    thread_id: msg.thread_id,
                    removed_from: msg.label_ids,
                },
            });
        }
    }

    /// Expires all history older than the current `history_id` so any older
    /// `startHistoryId` returns `404 NOT_FOUND`.
    pub fn expire_history(&mut self) {
        self.history_id += 1;
        self.min_history_id = self.history_id;
        self.history.clear();
    }

    /// Marks `id` as listed in `messages.list` but returning `404` on
    /// `messages.get` (section 5.4).
    pub fn mark_unreturned(&mut self, id: &str) {
        self.unreturned.insert(id.to_string());
    }

    /// Clears `id` from the unreturned set so subsequent fetches succeed.
    pub fn clear_unreturned(&mut self, id: &str) {
        self.unreturned.remove(id);
    }

    /// Registers an authorization code for PKCE sign-in testing.
    pub fn register_auth_code(
        &mut self,
        code: &str,
        code_challenge: &str,
        redirect_uri: &str,
        scope: &str,
        refresh_token: &str,
    ) {
        self.auth_codes.insert(
            code.to_string(),
            PendingAuthCode {
                code: code.to_string(),
                code_challenge: code_challenge.to_string(),
                redirect_uri: redirect_uri.to_string(),
                scope: scope.to_string(),
                refresh_token: refresh_token.to_string(),
            },
        );
    }
}

/// Running scripted Gmail API + OAuth token server on `127.0.0.1:0`.
pub struct GmailServer {
    pub address: SocketAddr,
    pub world: Arc<Mutex<GmailWorld>>,
}

impl GmailServer {
    /// Starts a new scripted Gmail API server on an ephemeral loopback port.
    pub fn start() -> Self {
        let world = Arc::new(Mutex::new(GmailWorld::default()));
        let std_listener = std::net::TcpListener::bind("127.0.0.1:0").expect("a port");
        std_listener.set_nonblocking(true).expect("non-blocking");
        let address = std_listener.local_addr().expect("an address");
        let shared = Arc::clone(&world);
        std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("a runtime");
            runtime.block_on(async move {
                let counted = Arc::clone(&shared);
                let listener = TcpListener::from_std(std_listener)
                    .expect("a listener")
                    .tap_io(move |_| counted.lock().unwrap().connections += 1);
                let app = Router::new()
                    .route("/oauth2/token", post(handle_token))
                    .route("/gmail/v1/users/me/profile", get(handle_profile))
                    .route("/gmail/v1/users/me/labels", get(handle_labels))
                    .route("/gmail/v1/users/me/messages", get(handle_messages_list))
                    .route("/gmail/v1/users/me/messages/{id}", get(handle_message_get))
                    .route(
                        "/gmail/v1/users/me/messages/batchModify",
                        post(handle_batch_modify),
                    )
                    .route("/gmail/v1/users/me/messages/send", post(handle_send))
                    .route("/gmail/v1/users/me/history", get(handle_history_list))
                    .layer(axum::middleware::map_response_with_state(
                        Arc::clone(&shared),
                        close_if_asked,
                    ))
                    .with_state(shared);
                let _ = axum::serve(listener, app).await;
            });
        });
        Self { address, world }
    }

    pub fn world(&self) -> std::sync::MutexGuard<'_, GmailWorld> {
        self.world.lock().unwrap()
    }

    pub fn take_log(&self) -> Vec<RecordedRequest> {
        std::mem::take(&mut self.world().log)
    }
}

/// Asks the client to close its connection after this response, when the
/// world says so.
async fn close_if_asked(
    State(shared): State<Arc<Mutex<GmailWorld>>>,
    mut response: Response,
) -> Response {
    if shared.lock().unwrap().close_connections {
        response.headers_mut().insert(
            axum::http::header::CONNECTION,
            axum::http::HeaderValue::from_static("close"),
        );
    }
    response
}

fn record(world: &mut GmailWorld, method: &Method, uri: &Uri) {
    world.log.push(RecordedRequest {
        method: method.as_str().to_string(),
        path: uri.path().to_string(),
        query: uri.query().unwrap_or_default().to_string(),
    });
}

fn json_response(status: StatusCode, value: Value) -> Response {
    (
        status,
        [(axum::http::header::CONTENT_TYPE, "application/json")],
        value.to_string(),
    )
        .into_response()
}

fn check_auth_and_fault(world: &mut GmailWorld, headers: &HeaderMap) -> Option<Response> {
    if world.always_rate_limit {
        return Some(json_response(
            StatusCode::TOO_MANY_REQUESTS,
            json!({ "error": { "code": 429, "message": "Rate limit exceeded" } }),
        ));
    }
    if let Some(fault) = world.api_faults.pop_front() {
        return Some(match fault {
            ApiFault::RateLimit429 => json_response(
                StatusCode::TOO_MANY_REQUESTS,
                json!({ "error": { "code": 429, "message": "Rate limit exceeded" } }),
            ),
            ApiFault::RateLimit403(reason) => json_response(
                StatusCode::FORBIDDEN,
                json!({
                    "error": {
                        "code": 403,
                        "errors": [{ "domain": "usageLimits", "reason": reason }]
                    }
                }),
            ),
            ApiFault::Unauthorized401 => json_response(
                StatusCode::UNAUTHORIZED,
                json!({ "error": { "code": 401, "message": "Invalid Credentials" } }),
            ),
            ApiFault::ServerError(code) => json_response(
                StatusCode::from_u16(code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                json!({ "error": { "code": code, "message": "Backend Error" } }),
            ),
            ApiFault::MalformedJson => (
                StatusCode::OK,
                [(axum::http::header::CONTENT_TYPE, "application/json")],
                "{not-json",
            )
                .into_response(),
        });
    }
    let auth = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "));
    match auth {
        Some(token) if world.active_access_tokens.contains(token) => None,
        _ => Some(json_response(
            StatusCode::UNAUTHORIZED,
            json!({ "error": { "code": 401, "message": "Invalid Credentials" } }),
        )),
    }
}

async fn handle_token(
    State(shared): State<Arc<Mutex<GmailWorld>>>,
    method: Method,
    uri: Uri,
    body: String,
) -> Response {
    let mut world = shared.lock().unwrap();
    record(&mut world, &method, &uri);
    if let Some(fault) = world.token_faults.pop_front() {
        return match fault {
            TokenFault::InvalidGrant => json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": "invalid_grant", "error_description": "Token has been expired or revoked." }),
            ),
            TokenFault::InvalidClient => json_response(
                StatusCode::UNAUTHORIZED,
                json!({ "error": "invalid_client" }),
            ),
            TokenFault::UnauthorizedClient => json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": "unauthorized_client" }),
            ),
            TokenFault::RateLimit429 => json_response(
                StatusCode::TOO_MANY_REQUESTS,
                json!({ "error": "rate_limit_exceeded" }),
            ),
            TokenFault::ServerError(code) => (
                StatusCode::from_u16(code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                "upstream error",
            )
                .into_response(),
            TokenFault::MalformedJson => (StatusCode::OK, "{broken").into_response(),
            TokenFault::HtmlErrorPage(code) => (
                StatusCode::from_u16(code).unwrap_or(StatusCode::BAD_GATEWAY),
                [(axum::http::header::CONTENT_TYPE, "text/html")],
                "<html><body>Gateway Error</body></html>",
            )
                .into_response(),
            TokenFault::WrongScope(scope) => {
                let seq = world.next_token_seq;
                world.next_token_seq += 1;
                let access = format!("ya29.test-access-{seq}");
                world.active_access_tokens.insert(access.clone());
                json_response(
                    StatusCode::OK,
                    json!({
                        "access_token": access,
                        "refresh_token": REFRESH_TOKEN,
                        "scope": scope,
                        "token_type": "Bearer",
                        "expires_in": 3600
                    }),
                )
            }
            TokenFault::NoRefreshToken => {
                let seq = world.next_token_seq;
                world.next_token_seq += 1;
                let access = format!("ya29.test-access-{seq}");
                world.active_access_tokens.insert(access.clone());
                json_response(
                    StatusCode::OK,
                    json!({
                        "access_token": access,
                        "scope": GMAIL_MODIFY_SCOPE,
                        "token_type": "Bearer",
                        "expires_in": 3600
                    }),
                )
            }
        };
    }

    let params: HashMap<String, String> = url::form_urlencoded::parse(body.as_bytes())
        .into_owned()
        .collect();
    if params.get("client_id").map(String::as_str) != Some(world.client_id.as_str())
        || params.get("client_secret").map(String::as_str) != Some(world.client_secret.as_str())
    {
        return json_response(
            StatusCode::UNAUTHORIZED,
            json!({ "error": "invalid_client" }),
        );
    }

    match params.get("grant_type").map(String::as_str) {
        Some("refresh_token") => {
            let Some(refresh) = params.get("refresh_token") else {
                return json_response(StatusCode::BAD_REQUEST, json!({ "error": "invalid_grant" }));
            };
            if !world.valid_refresh_tokens.contains(refresh) {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    json!({ "error": "invalid_grant", "error_description": "Token has been expired or revoked." }),
                );
            }
            let seq = world.next_token_seq;
            world.next_token_seq += 1;
            let access = format!("ya29.test-access-{seq}");
            world.active_access_tokens.insert(access.clone());
            json_response(
                StatusCode::OK,
                json!({
                    "access_token": access,
                    "scope": GMAIL_READONLY_SCOPE,
                    "token_type": "Bearer",
                    "expires_in": 3600
                }),
            )
        }
        Some("authorization_code") => {
            let Some(code) = params.get("code") else {
                return json_response(StatusCode::BAD_REQUEST, json!({ "error": "invalid_grant" }));
            };
            let Some(pending) = world.auth_codes.remove(code) else {
                return json_response(StatusCode::BAD_REQUEST, json!({ "error": "invalid_grant" }));
            };
            let Some(verifier) = params.get("code_verifier") else {
                return json_response(StatusCode::BAD_REQUEST, json!({ "error": "invalid_grant" }));
            };
            let expected_challenge = base64url_encode(&Sha256::digest(verifier.as_bytes()));
            if expected_challenge != pending.code_challenge {
                return json_response(StatusCode::BAD_REQUEST, json!({ "error": "invalid_grant" }));
            }
            if params.get("redirect_uri").map(String::as_str) != Some(pending.redirect_uri.as_str())
            {
                return json_response(StatusCode::BAD_REQUEST, json!({ "error": "invalid_grant" }));
            }
            world
                .valid_refresh_tokens
                .insert(pending.refresh_token.clone());
            let seq = world.next_token_seq;
            world.next_token_seq += 1;
            let access = format!("ya29.test-access-{seq}");
            world.active_access_tokens.insert(access.clone());
            json_response(
                StatusCode::OK,
                json!({
                    "access_token": access,
                    "refresh_token": pending.refresh_token,
                    "scope": pending.scope,
                    "token_type": "Bearer",
                    "expires_in": 3600
                }),
            )
        }
        _ => json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": "unsupported_grant_type" }),
        ),
    }
}

async fn handle_profile(
    State(shared): State<Arc<Mutex<GmailWorld>>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if shared.lock().unwrap().stall_profile {
        return std::future::pending().await;
    }
    let mut world = shared.lock().unwrap();
    record(&mut world, &method, &uri);
    if let Some(resp) = check_auth_and_fault(&mut world, &headers) {
        return resp;
    }
    json_response(
        StatusCode::OK,
        json!({
            "emailAddress": world.email,
            "messagesTotal": world.messages.len(),
            "historyId": world.history_id.to_string(),
        }),
    )
}

async fn handle_labels(
    State(shared): State<Arc<Mutex<GmailWorld>>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    let mut world = shared.lock().unwrap();
    record(&mut world, &method, &uri);
    if let Some(resp) = check_auth_and_fault(&mut world, &headers) {
        return resp;
    }
    let labels: Vec<Value> = world
        .labels
        .iter()
        .map(|l| {
            json!({
                "id": l.id,
                "name": l.name,
                "type": l.label_type,
            })
        })
        .collect();
    json_response(StatusCode::OK, json!({ "labels": labels }))
}

fn parse_query(uri: &Uri) -> HashMap<String, String> {
    url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
        .into_owned()
        .collect()
}

async fn handle_messages_list(
    State(shared): State<Arc<Mutex<GmailWorld>>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    let params = parse_query(&uri);
    let mut world = shared.lock().unwrap();
    record(&mut world, &method, &uri);
    if let Some(resp) = check_auth_and_fault(&mut world, &headers) {
        return resp;
    }
    let filter_label = params.get("labelIds").map(String::as_str);
    let include_spam_trash = params
        .get("includeSpamTrash")
        .is_some_and(|v| v.eq_ignore_ascii_case("true"));
    let max_results = params
        .get("maxResults")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(500);
    let page_size = world
        .list_page_size
        .map_or(max_results, |cap| cap.min(max_results))
        .max(1);
    let offset = params
        .get("pageToken")
        .and_then(|t| t.parse::<usize>().ok())
        .unwrap_or(0);

    let mut matching: Vec<&GmailMessage> = world
        .messages
        .values()
        .filter(|msg| {
            if !include_spam_trash && msg.label_ids.iter().any(|l| l == "SPAM" || l == "TRASH") {
                return false;
            }
            match filter_label {
                Some(label) => msg.label_ids.iter().any(|l| l == label),
                None => true,
            }
        })
        .collect();
    // Newest first.
    matching.sort_by_key(|a| std::cmp::Reverse(a.order));

    let slice = if offset >= matching.len() {
        &[][..]
    } else {
        let end = (offset + page_size).min(matching.len());
        &matching[offset..end]
    };
    let next_page_token = world.force_next_page_token.clone().or_else(|| {
        (offset + page_size < matching.len()).then(|| (offset + page_size).to_string())
    });
    let items: Vec<Value> = slice
        .iter()
        .map(|m| json!({ "id": m.id, "threadId": m.thread_id }))
        .collect();
    let mut body = json!({
        "messages": items,
        "resultSizeEstimate": matching.len(),
    });
    if let Some(token) = next_page_token {
        body["nextPageToken"] = json!(token);
    }
    json_response(StatusCode::OK, body)
}

async fn handle_message_get(
    State(shared): State<Arc<Mutex<GmailWorld>>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let params = parse_query(&uri);
    let mut world = shared.lock().unwrap();
    record(&mut world, &method, &uri);
    if let Some(resp) = check_auth_and_fault(&mut world, &headers) {
        return resp;
    }
    if world.unreturned.contains(&id) {
        return json_response(
            StatusCode::NOT_FOUND,
            json!({ "error": { "code": 404, "status": "NOT_FOUND", "errors": [{ "reason": "notFound" }] } }),
        );
    }
    let Some(msg) = world.messages.get(&id).cloned() else {
        return json_response(
            StatusCode::NOT_FOUND,
            json!({ "error": { "code": 404, "status": "NOT_FOUND", "errors": [{ "reason": "notFound" }] } }),
        );
    };
    let format = params.get("format").map_or("full", String::as_str);
    match format {
        "raw" => json_response(
            StatusCode::OK,
            json!({
                "id": msg.id,
                "threadId": msg.thread_id,
                "labelIds": msg.label_ids,
                "sizeEstimate": msg.size_estimate,
                "internalDate": msg.internal_date_ms.to_string(),
                "historyId": world.history_id.to_string(),
                "raw": base64url_encode(&msg.raw),
            }),
        ),
        "metadata" => {
            let hdrs = msg
                .metadata_headers
                .unwrap_or_else(|| parse_metadata_headers_from_raw(&msg.raw));
            json_response(
                StatusCode::OK,
                json!({
                    "id": msg.id,
                    "threadId": msg.thread_id,
                    "labelIds": msg.label_ids,
                    "sizeEstimate": msg.size_estimate,
                    "internalDate": msg.internal_date_ms.to_string(),
                    "historyId": world.history_id.to_string(),
                    "payload": { "headers": hdrs },
                }),
            )
        }
        "minimal" => json_response(
            StatusCode::OK,
            json!({
                "id": msg.id,
                "threadId": msg.thread_id,
                "labelIds": msg.label_ids,
                "sizeEstimate": msg.size_estimate,
                "internalDate": msg.internal_date_ms.to_string(),
                "historyId": world.history_id.to_string(),
            }),
        ),
        _ => json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": { "code": 400, "message": "unsupported format" } }),
        ),
    }
}

/// Google's `403` to an access token without the scope a request needs.
fn scope_insufficient() -> Response {
    json_response(
        StatusCode::FORBIDDEN,
        json!({ "error": {
            "code": 403,
            "message": "Request had insufficient authentication scopes.",
            "errors": [{ "domain": "global", "reason": "insufficientPermissions" }],
            "status": "PERMISSION_DENIED",
            "details": [{ "reason": "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }]
        } }),
    )
}

/// `messages.send`: files the message under `SENT`, and in the inbox unread
/// too when it is addressed to the account. A `threadId` no message has is
/// `404`; the message joins the thread only when its subject matches.
async fn handle_send(
    State(shared): State<Arc<Mutex<GmailWorld>>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let (sent, fault) = {
        let mut world = shared.lock().unwrap();
        record(&mut world, &method, &uri);
        if let Some(resp) = check_auth_and_fault(&mut world, &headers) {
            return resp;
        }
        if world.refuse_modify_scope {
            return scope_insufficient();
        }
        let fault = world.send_faults.pop_front();
        if let Some(SendFault::Refused(code, reason)) = fault {
            return json_response(
                StatusCode::from_u16(code).unwrap(),
                json!({ "error": { "code": code, "errors": [{ "reason": reason }] } }),
            );
        }
        let parsed: Value = serde_json::from_slice(&body).unwrap_or_default();
        let raw = parsed["raw"].as_str().and_then(base64url_decode);
        let Some(raw) = raw.filter(|raw| !raw.is_empty()) else {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": { "code": 400, "message": "'raw' RFC822 payload message string is required" } }),
            );
        };
        let header = |wanted: &str| -> Option<String> {
            parse_metadata_headers_from_raw(&raw)
                .into_iter()
                .find(|header| header.name.eq_ignore_ascii_case(wanted))
                .map(|header| header.value)
        };
        let recipients = ["To", "Cc", "Bcc"]
            .iter()
            .filter_map(|name| header(name))
            .collect::<Vec<_>>()
            .join(",");
        if recipients.is_empty() {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": { "code": 400, "message": "Recipient address required" } }),
            );
        }
        let thread = parsed["threadId"].as_str().map(str::to_string);
        let named = thread.as_ref().map(|thread| {
            world
                .messages
                .values()
                .find(|message| message.thread_id == *thread)
                .map(|message| message.raw.clone())
        });
        if named == Some(None) {
            return json_response(
                StatusCode::NOT_FOUND,
                json!({ "error": { "code": 404, "status": "NOT_FOUND", "errors": [{ "reason": "notFound" }] } }),
            );
        }
        let subject = |raw: &[u8]| -> String {
            let subject = parse_metadata_headers_from_raw(raw)
                .into_iter()
                .find(|header| header.name.eq_ignore_ascii_case("Subject"))
                .map(|header| header.value)
                .unwrap_or_default();
            subject.trim_start_matches("Re: ").to_string()
        };
        let joined = named
            .flatten()
            .is_some_and(|first| subject(&first) == subject(&raw));
        let number = world.sent.len() + 1;
        let id = format!("sent{number}");
        let filed_in = match &thread {
            Some(thread) if joined => thread.clone(),
            _ => format!("sent-thread{number}"),
        };
        let mut labels = vec!["SENT"];
        if recipients.contains(&world.email) {
            labels.extend(["INBOX", "UNREAD"]);
        }
        world.sent.push(SentMessage {
            raw: raw.clone(),
            thread,
        });
        world.add_message(&id, &filed_in, &labels, 1_764_000_100_000, raw);
        let answer = json!({ "id": id, "threadId": filed_in, "labelIds": labels });
        (answer, fault)
    };
    match fault {
        Some(SendFault::SentThenError(code)) => json_response(
            StatusCode::from_u16(code).unwrap(),
            json!({ "error": { "code": code, "message": "Backend Error" } }),
        ),
        // Unwinding ends the connection's task, and so the connection,
        // without running the panic hook.
        Some(SendFault::SentThenDropped) => std::panic::resume_unwind(Box::new(())),
        Some(SendFault::SentThenDelayed(delay)) => {
            tokio::time::sleep(delay).await;
            json_response(StatusCode::OK, sent)
        }
        Some(SendFault::SentThenStalled) => std::future::pending().await,
        _ => json_response(StatusCode::OK, sent),
    }
}

/// `messages.batchModify`: adds and removes labels on every message named
/// that exists, and answers `204` with no body. Adding `TRASH` also takes
/// `INBOX` off, as Gmail did in step B0's write probe.
async fn handle_batch_modify(
    State(shared): State<Arc<Mutex<GmailWorld>>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let mut world = shared.lock().unwrap();
    record(&mut world, &method, &uri);
    if let Some(resp) = check_auth_and_fault(&mut world, &headers) {
        return resp;
    }
    if world.refuse_modify_scope {
        return scope_insufficient();
    }
    let Ok(parsed) = serde_json::from_slice::<Value>(&body) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": { "code": 400, "message": "Invalid JSON payload" } }),
        );
    };
    let strings = |field: &str| -> Vec<String> {
        parsed[field]
            .as_array()
            .map(|values| {
                values
                    .iter()
                    .filter_map(|value| value.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default()
    };
    let ids = strings("ids");
    let add = strings("addLabelIds");
    let mut remove = strings("removeLabelIds");
    if ids.is_empty() || ids.len() > 1_000 {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": { "code": 400, "message": "ids must name 1 to 1000 messages" } }),
        );
    }
    let known: HashSet<&str> = world.labels.iter().map(|label| label.id.as_str()).collect();
    if add
        .iter()
        .chain(remove.iter())
        .any(|label| !known.contains(label.as_str()))
    {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": { "code": 400, "message": "Invalid label" } }),
        );
    }
    // Gmail sets `SENT` and `DRAFT` itself; a request may not.
    if add
        .iter()
        .chain(remove.iter())
        .any(|label| label == "SENT" || label == "DRAFT")
    {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": { "code": 400, "message": "Invalid label: SENT and DRAFT cannot be changed" } }),
        );
    }
    if add.iter().any(|label| label == "TRASH") && !remove.iter().any(|label| label == "INBOX") {
        remove.push("INBOX".to_string());
    }
    if let Some(gone) = world.delete_before_modify.take() {
        if ids.contains(&gone) {
            world.delete_message(&gone);
        } else {
            world.delete_before_modify = Some(gone);
        }
    }
    for id in &ids {
        let added: Vec<&str> = add.iter().map(String::as_str).collect();
        let removed: Vec<&str> = remove.iter().map(String::as_str).collect();
        world.add_labels(id, &added);
        world.remove_labels(id, &removed);
    }
    world.modifies.push(BatchModify {
        ids,
        add,
        remove: strings("removeLabelIds"),
    });
    if world.lose_modify_answers > 0 {
        world.lose_modify_answers -= 1;
        return json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({ "error": { "code": 503, "message": "The service is currently unavailable." } }),
        );
    }
    StatusCode::NO_CONTENT.into_response()
}

async fn handle_history_list(
    State(shared): State<Arc<Mutex<GmailWorld>>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    let params = parse_query(&uri);
    let mut world = shared.lock().unwrap();
    record(&mut world, &method, &uri);
    if let Some(resp) = check_auth_and_fault(&mut world, &headers) {
        return resp;
    }
    let Some(start) = params
        .get("startHistoryId")
        .and_then(|v| v.parse::<u64>().ok())
    else {
        return json_response(
            StatusCode::NOT_FOUND,
            json!({ "error": { "code": 404, "status": "NOT_FOUND", "errors": [{ "reason": "notFound" }] } }),
        );
    };
    if start < world.min_history_id {
        return json_response(
            StatusCode::NOT_FOUND,
            json!({ "error": { "code": 404, "status": "NOT_FOUND", "errors": [{ "reason": "notFound" }] } }),
        );
    }
    let filter_label = params.get("labelId").map(String::as_str);
    let matching: Vec<Value> = world
        .history
        .iter()
        .filter(|entry| entry.history_id > start)
        .filter_map(|entry| {
            let record_json = match &entry.event {
                HistoryEvent::MessageAdded {
                    message_id,
                    thread_id,
                    label_ids,
                } => {
                    if let Some(label) = filter_label
                        && !label_ids.iter().any(|l| l == label)
                    {
                        return None;
                    }
                    json!({
                        "id": entry.history_id.to_string(),
                        "messagesAdded": [{
                            "message": {
                                "id": message_id,
                                "threadId": thread_id,
                                "labelIds": label_ids,
                            }
                        }]
                    })
                }
                HistoryEvent::MessageDeleted {
                    message_id,
                    thread_id,
                    removed_from,
                } => {
                    if let Some(label) = filter_label
                        && !removed_from.iter().any(|l| l == label)
                    {
                        return None;
                    }
                    json!({
                        "id": entry.history_id.to_string(),
                        "messagesDeleted": [{
                            "message": {
                                "id": message_id,
                                "threadId": thread_id,
                            }
                        }]
                    })
                }
                HistoryEvent::LabelsAdded {
                    message_id,
                    thread_id,
                    added,
                    current_labels,
                } => {
                    if let Some(label) = filter_label
                        && !added.iter().any(|l| l == label)
                        && !current_labels.iter().any(|l| l == label)
                    {
                        return None;
                    }
                    json!({
                        "id": entry.history_id.to_string(),
                        "labelsAdded": [{
                            "message": {
                                "id": message_id,
                                "threadId": thread_id,
                                "labelIds": current_labels,
                            },
                            "labelIds": added,
                        }]
                    })
                }
                HistoryEvent::LabelsRemoved {
                    message_id,
                    thread_id,
                    removed,
                    current_labels,
                } => {
                    if let Some(label) = filter_label
                        && !removed.iter().any(|l| l == label)
                        && !current_labels.iter().any(|l| l == label)
                    {
                        return None;
                    }
                    json!({
                        "id": entry.history_id.to_string(),
                        "labelsRemoved": [{
                            "message": {
                                "id": message_id,
                                "threadId": thread_id,
                                "labelIds": current_labels,
                            },
                            "labelIds": removed,
                        }]
                    })
                }
            };
            Some(record_json)
        })
        .collect();
    let matching: Vec<Value> = if world.history_without_labels {
        matching
            .into_iter()
            .map(|mut record| {
                for key in ["messagesAdded", "labelsAdded", "labelsRemoved"] {
                    if let Some(events) = record.get_mut(key).and_then(Value::as_array_mut) {
                        for event in events {
                            if let Some(message) = event["message"].as_object_mut() {
                                message.remove("labelIds");
                            }
                        }
                    }
                }
                record
            })
            .collect()
    } else {
        matching
    };

    let offset = params
        .get("pageToken")
        .and_then(|t| t.parse::<usize>().ok())
        .unwrap_or(0);
    let page_size = world
        .history_page_size
        .unwrap_or(matching.len().max(1))
        .max(1);
    let slice = if offset >= matching.len() {
        &[][..]
    } else {
        let end = (offset + page_size).min(matching.len());
        &matching[offset..end]
    };
    let next_page_token = world.force_next_page_token.clone().or_else(|| {
        (offset + page_size < matching.len()).then(|| (offset + page_size).to_string())
    });
    let mut body = json!({
        "history": slice,
        "historyId": world.history_id.to_string(),
    });
    if let Some(token) = next_page_token {
        body["nextPageToken"] = json!(token);
    }
    json_response(StatusCode::OK, body)
}

/// Extracts `MetadataHeader` name/value pairs from a raw RFC 5322 message
/// (unfolding continuation lines, matching Gmail's `format=metadata` output).
fn parse_metadata_headers_from_raw(raw: &[u8]) -> Vec<MetadataHeader> {
    let header_block = extract_header_block(raw);
    let text = String::from_utf8_lossy(header_block);
    let mut unfolded: Vec<String> = Vec::new();
    for line in text.replace("\r\n", "\n").split('\n') {
        if line.is_empty() {
            break;
        }
        if (line.starts_with(' ') || line.starts_with('\t'))
            && let Some(prev) = unfolded.last_mut()
        {
            prev.push(' ');
            prev.push_str(line.trim());
        } else {
            unfolded.push(line.to_string());
        }
    }
    unfolded
        .into_iter()
        .filter_map(|line| {
            let (name, value) = line.split_once(':')?;
            Some(MetadataHeader {
                name: name.trim().to_string(),
                value: value.trim().to_string(),
            })
        })
        .collect()
}
