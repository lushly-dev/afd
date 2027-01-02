//! Gmail over the Gmail REST API (the specification's section 5.5).
//!
//! Phase B read; phase D changes labels (step D2) and sends:
//! - OAuth Desktop app sign-in through the system browser and a loopback
//!   redirect on `127.0.0.1` with PKCE (`S256`), requesting `gmail.modify`
//!   alone, which by Google's reference may send too. A sign-in kept from
//!   phase B holds `gmail.readonly` and still reads; a change or a send on it
//!   is refused with [`ProviderError::ReadOnly`].
//! - Refresh tokens are kept in the keychain (or file-backed test secrets
//!   under `test-doubles`) as JSON under `gmail:<address>`, never in the data
//!   directory, logs, errors, or command journal.
//! - The Gmail API (`/gmail/v1/users/me/...`) gets `GET` requests and two
//!   `POST`s, `messages.batchModify` and `messages.send`; the OAuth token
//!   endpoint gets `POST`s.
//! - Regular mailboxes fetch `format=raw` (whole message regardless of size;
//!   M20 applies to IMAP alone). Header-only mailboxes (`SPAM` and `TRASH`)
//!   fetch `format=metadata` (headers by name/value with no raw header block)
//!   unless the message also carries a non-header-only label, in which case it
//!   is held whole; opening a metadata-held message fetches `format=raw`.
//! - Rate-limit refusals (`429`, or `403` with `rateLimitExceeded` /
//!   `userRateLimitExceeded`) retry with bounded exponential backoff (1 s
//!   doubling to a 60 s ceiling, ending the pass with `PROVIDER_UNAVAILABLE`
//!   after 5 minutes of sustained refusals with no request answered in
//!   between).

use std::fmt;
use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::extract::State;
use axum::http::{StatusCode, Uri};
use axum::routing::get;
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Bytes;
use hyper::client::conn::http1::SendRequest;
use hyper_util::rt::TokioIo;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, oneshot};
use url::Url;

use crate::provider::ProviderError;
use crate::provider::tls::{tls_config_read, tls_with};

/// The Phase B read-only OAuth scope for Gmail (section 5.5). A sign-in
/// that holds it alone reads the account and changes nothing.
pub const GMAIL_READONLY_SCOPE: &str = "https://www.googleapis.com/auth/gmail.readonly";

/// The OAuth scope a sign-in asks for from phase D (section 5.5): it reads,
/// changes labels and sends, and deletes nothing for good.
pub const GMAIL_MODIFY_SCOPE: &str = "https://www.googleapis.com/auth/gmail.modify";

/// Google's production OAuth 2.0 token endpoint.
pub const GOOGLE_TOKEN_URI: &str = "https://oauth2.googleapis.com/token";

/// Prefix required for Google's production OAuth 2.0 authorization endpoint.
pub const GOOGLE_AUTH_PREFIX: &str = "https://accounts.google.com/";

/// Google's production Gmail API host.
pub const GMAIL_API_HOST: &str = "gmail.googleapis.com";

/// Default initial backoff for Gmail rate-limit refusals (`429` / `403`).
pub const DEFAULT_BACKOFF_INITIAL: Duration = Duration::from_secs(1);

/// Default exponential backoff ceiling for Gmail rate-limit refusals (section 5.5).
pub const DEFAULT_BACKOFF_CEILING: Duration = Duration::from_secs(60);

/// Default sustained-refusal time bound with no request answered in between
/// before ending the pass with `PROVIDER_UNAVAILABLE` (section 5.5).
pub const DEFAULT_BACKOFF_MAX_TOTAL: Duration = Duration::from_secs(5 * 60);

/// Maximum pages fetched per `list` or `history` call, guarding against
/// runaway pagination loops on a misbehaving server.
pub(super) const MAX_PAGES: usize = 10_000;

/// Maximum Gmail `messages.list` / `history.list` page size.
pub(super) const MAX_RESULTS: usize = 500;

/// Maximum header batch size per sync turn on Gmail so mailboxes interleave
/// fairly (section 5.3), progress commits frequently, and peak memory for
/// decoded raw bodies stays bounded.
pub(super) const GMAIL_HEADER_BATCH: usize = 10;

/// Connection + TLS handshake timeout.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

/// Per-request HTTP timeout.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);

/// Maximum decoded RFC 5322 raw message size (64 MiB).
pub(super) const MAX_DECODED_MESSAGE_BYTES: usize = 64 * 1024 * 1024;

/// Maximum wire HTTP response body size for Gmail API replies (92 MiB: holds a
/// 64 MiB raw message after base64url expansion plus its JSON envelope).
pub(super) const MAX_API_BODY: usize = 92 * 1024 * 1024;

/// Synthetic Gmail mailbox key representing account-wide non-spam/non-trash
/// mail ("All Mail") so archived messages carrying no category or user label
/// are synced alongside labeled mailboxes while SPAM and TRASH stay header-only.
pub(super) const ALL_MAIL_KEY: &str = "ALL";

/// Maximum response body size for OAuth token endpoint replies (64 KiB).
const MAX_TOKEN_BODY: usize = 64 * 1024;

/// Gmail system labels that represent message flags or non-synced folders
/// rather than mailboxes.
pub(super) const SKIPPED_LABELS: &[&str] = &["UNREAD", "STARRED", "IMPORTANT", "DRAFT", "CHAT"];

/// Stored Gmail OAuth credential kept in the keychain under `gmail:<address>`.
///
/// [`fmt::Debug`] redacts `client_secret` and `refresh_token` so secrets never
/// appear in logs or diagnostics.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GmailCredential {
    /// Google Desktop app OAuth client ID.
    pub client_id: String,
    /// Google Desktop app OAuth client secret.
    pub client_secret: String,
    /// OAuth 2.0 refresh token.
    pub refresh_token: String,
    /// Granted space-delimited OAuth scopes.
    #[serde(default)]
    pub scope: String,
}

impl GmailCredential {
    /// Whether the sign-in lets the engine change the account's labels and
    /// send from it.
    #[must_use]
    pub fn may_change(&self) -> bool {
        self.scope
            .split_whitespace()
            .any(|scope| scope == GMAIL_MODIFY_SCOPE)
    }
}

impl fmt::Debug for GmailCredential {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GmailCredential")
            .field("client_id", &self.client_id)
            .field("client_secret", &"<redacted>")
            .field("refresh_token", &"<redacted>")
            .field("scope", &self.scope)
            .finish()
    }
}

/// Google Desktop app OAuth client configuration read from a client JSON file
/// (`{ "installed": { "client_id", "client_secret", "auth_uri", "token_uri" } }`).
#[derive(Clone, PartialEq, Eq)]
pub struct OAuthClientConfig {
    /// OAuth client ID.
    pub client_id: String,
    /// OAuth client secret.
    pub client_secret: String,
    /// Authorization URI (`https://accounts.google.com/...` in production).
    pub auth_uri: String,
    /// Token URI (`https://oauth2.googleapis.com/token` in production).
    pub token_uri: String,
}

impl fmt::Debug for OAuthClientConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OAuthClientConfig")
            .field("client_id", &self.client_id)
            .field("client_secret", &"<redacted>")
            .field("auth_uri", &self.auth_uri)
            .field("token_uri", &self.token_uri)
            .finish()
    }
}

#[derive(Deserialize)]
struct GoogleClientFile {
    installed: Option<GoogleInstalledClient>,
}

#[derive(Deserialize)]
struct GoogleInstalledClient {
    client_id: Option<String>,
    client_secret: Option<String>,
    auth_uri: Option<String>,
    token_uri: Option<String>,
}

impl OAuthClientConfig {
    /// Parses a Google Desktop app client JSON file and enforces that
    /// `auth_uri` and `token_uri` point strictly to Google's own endpoints so
    /// the client secret can never be sent elsewhere.
    ///
    /// # Errors
    /// Returns an engine-worded reason when the file cannot be read, is not a
    /// Desktop app client, is missing required fields, or names a non-Google
    /// endpoint.
    pub fn from_google_file(path: &Path) -> Result<Self, String> {
        let text = std::fs::read_to_string(path)
            .map_err(|_| "the Gmail OAuth client file could not be read".to_string())?;
        Self::from_google_json(&text)
    }

    /// Parses Google Desktop app client JSON with strict Google endpoint checks.
    ///
    /// # Errors
    /// When the JSON is malformed, missing fields, or names a non-Google URI.
    pub fn from_google_json(json_text: &str) -> Result<Self, String> {
        let parsed: GoogleClientFile = serde_json::from_str(json_text)
            .map_err(|_| "the Gmail OAuth client file is not valid JSON".to_string())?;
        let Some(installed) = parsed.installed else {
            return Err(
                "the Gmail OAuth client file is not a Desktop app client (no `installed` object)"
                    .to_string(),
            );
        };
        let client_id = installed
            .client_id
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "the Gmail OAuth client file has no `client_id`".to_string())?;
        let client_secret = installed
            .client_secret
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "the Gmail OAuth client file has no `client_secret`".to_string())?;
        let auth_uri = installed
            .auth_uri
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "the Gmail OAuth client file has no `auth_uri`".to_string())?;
        let token_uri = installed
            .token_uri
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "the Gmail OAuth client file has no `token_uri`".to_string())?;
        if token_uri != GOOGLE_TOKEN_URI || !is_valid_google_auth_uri(&auth_uri) {
            return Err(
                "the Gmail OAuth client file names a sign-in or token address that is not Google's"
                    .to_string(),
            );
        }
        Ok(Self {
            client_id,
            client_secret,
            auth_uri,
            token_uri,
        })
    }

    /// Reads client credentials (`client_id`, `client_secret`) from a Google
    /// Desktop client JSON file and binds `auth_uri`/`token_uri` to a loopback
    /// test endpoint (used under `test-doubles`).
    ///
    /// # Errors
    /// Returns an error if the file cannot be read or lacks `client_id` /
    /// `client_secret`, or if `addr` is not loopback.
    pub fn from_loopback_file(path: &Path, addr: SocketAddr) -> Result<Self, String> {
        if !addr.ip().is_loopback() {
            return Err("test Gmail OAuth endpoint must be on loopback".to_string());
        }
        let raw = std::fs::read_to_string(path)
            .map_err(|err| format!("could not read Gmail OAuth client file: {err}"))?;
        let parsed: GoogleClientFile = serde_json::from_str(&raw)
            .map_err(|_| "could not parse Gmail OAuth client file as JSON".to_string())?;
        let Some(installed) = parsed.installed else {
            return Err(
                "the Gmail OAuth client file is not a Desktop app client (no `installed` object)"
                    .to_string(),
            );
        };
        let client_id = installed
            .client_id
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "the Gmail OAuth client file has no `client_id`".to_string())?;
        let client_secret = installed
            .client_secret
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "the Gmail OAuth client file has no `client_secret`".to_string())?;
        Ok(Self::for_loopback_test(addr, client_id, client_secret))
    }

    /// Builds a test-only client configuration targeting a loopback address.
    ///
    /// # Panics
    /// Panics if `addr` is not a loopback address.
    #[must_use]
    pub fn for_loopback_test(
        addr: SocketAddr,
        client_id: impl Into<String>,
        client_secret: impl Into<String>,
    ) -> Self {
        assert!(
            addr.ip().is_loopback(),
            "test OAuth endpoint must be on loopback"
        );
        Self {
            client_id: client_id.into(),
            client_secret: client_secret.into(),
            auth_uri: format!("http://{addr}/oauth2/auth"),
            token_uri: format!("http://{addr}/oauth2/token"),
        }
    }
}

/// Where the Gmail client connects for the OAuth token endpoint and Gmail API.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GmailEndpoint {
    /// Production Google endpoints over TLS (`oauth2.googleapis.com` and
    /// `gmail.googleapis.com`).
    Google,
    /// Plain HTTP to a single loopback socket address (tests and `test-doubles`
    /// builds only; enforced to be loopback).
    Loopback(SocketAddr),
}

impl GmailEndpoint {
    /// Builds a loopback endpoint for tests.
    ///
    /// # Panics
    /// Panics if `addr` is not a loopback address.
    #[must_use]
    pub fn loopback(addr: SocketAddr) -> Self {
        assert!(
            addr.ip().is_loopback(),
            "plain HTTP Gmail endpoint must be on loopback"
        );
        Self::Loopback(addr)
    }
}

/// Rate-limit backoff tuning for [`GmailConnector`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BackoffConfig {
    /// Initial wait after the first `429` or `403` rate-limit refusal.
    pub initial: Duration,
    /// Maximum single sleep duration as the backoff doubles.
    pub ceiling: Duration,
    /// Maximum cumulative wait across consecutive rate-limit refusals with no
    /// request answered in between before ending the pass with
    /// `PROVIDER_UNAVAILABLE`.
    pub max_total: Duration,
}

impl Default for BackoffConfig {
    fn default() -> Self {
        Self {
            initial: DEFAULT_BACKOFF_INITIAL,
            ceiling: DEFAULT_BACKOFF_CEILING,
            max_total: DEFAULT_BACKOFF_MAX_TOTAL,
        }
    }
}

/// Parses a stored keychain string into a [`GmailCredential`].
///
/// # Errors
/// [`ProviderError::SignIn`] when the stored JSON is missing required fields
/// or cannot be parsed.
pub fn parse_stored_credential(raw: &str) -> Result<GmailCredential, ProviderError> {
    let cred: GmailCredential = serde_json::from_str(raw).map_err(|_| ProviderError::SignIn)?;
    if cred.client_id.is_empty() || cred.client_secret.is_empty() || cred.refresh_token.is_empty() {
        return Err(ProviderError::SignIn);
    }
    Ok(cred)
}

/// Generates a PKCE (`verifier`, `S256 challenge`) pair using OS randomness.
///
/// # Errors
/// When the operating system's random source fails.
pub fn pkce_pair() -> Result<(String, String), String> {
    let mut bytes = [0u8; 48];
    getrandom::fill(&mut bytes).map_err(|_| "no random source for PKCE verifier".to_string())?;
    let verifier = base64url_encode(&bytes);
    let digest = Sha256::digest(verifier.as_bytes());
    let challenge = base64url_encode(&digest);
    Ok((verifier, challenge))
}

/// Generates an opaque random OAuth `state` parameter using OS randomness.
///
/// # Errors
/// When the operating system's random source fails.
pub fn oauth_state() -> Result<String, String> {
    let mut bytes = [0u8; 24];
    getrandom::fill(&mut bytes).map_err(|_| "no random source for OAuth state".to_string())?;
    Ok(base64url_encode(&bytes))
}

/// Builds the Google OAuth 2.0 authorization URL for a Desktop app with PKCE
/// (`S256`) and the `gmail.modify` scope.
#[must_use]
pub fn build_auth_url(
    client: &OAuthClientConfig,
    redirect_uri: &str,
    state: &str,
    code_challenge: &str,
    login_hint: Option<&str>,
) -> String {
    let mut params = vec![
        ("client_id", client.client_id.as_str()),
        ("redirect_uri", redirect_uri),
        ("response_type", "code"),
        ("scope", GMAIL_MODIFY_SCOPE),
        ("state", state),
        ("code_challenge", code_challenge),
        ("code_challenge_method", "S256"),
        ("access_type", "offline"),
        ("prompt", "consent"),
    ];
    if let Some(hint) = login_hint
        && !hint.is_empty()
    {
        params.push(("login_hint", hint));
    }
    let query = form_encode(&params);
    format!("{}?{query}", client.auth_uri)
}

struct CallbackState {
    expected_state: String,
    sender: Mutex<Option<oneshot::Sender<Result<String, String>>>>,
}

async fn oauth_callback(
    State(state): State<Arc<CallbackState>>,
    uri: Uri,
) -> (StatusCode, &'static str) {
    let params: std::collections::HashMap<String, String> =
        url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
            .into_owned()
            .collect();
    if params.get("state").map(String::as_str) != Some(state.expected_state.as_str()) {
        return (
            StatusCode::BAD_REQUEST,
            "This answer is not for this sign-in.",
        );
    }
    let mut guard = state.sender.lock().await;
    let Some(tx) = guard.take() else {
        return (
            StatusCode::BAD_REQUEST,
            "This sign-in has already completed.",
        );
    };
    if let Some(err) = params.get("error")
        && !err.is_empty()
    {
        let _ = tx.send(Err("the Gmail sign-in was refused".to_string()));
        return (
            StatusCode::OK,
            "Sign-in did not complete. Return to the terminal.",
        );
    }
    let Some(code) = params.get("code").filter(|c| !c.is_empty()).cloned() else {
        let _ = tx.send(Err("the Gmail sign-in returned no code".to_string()));
        return (
            StatusCode::OK,
            "Sign-in did not complete. Return to the terminal.",
        );
    };
    let _ = tx.send(Ok(code));
    (
        StatusCode::OK,
        "Signed in. You can close this tab and return to the terminal.",
    )
}

/// Runs the Desktop app OAuth 2.0 loopback sign-in flow on `127.0.0.1:0` with
/// PKCE (`S256`) and exchanges the authorization code for a refresh token.
///
/// `on_auth_url` receives the full authorization URL (which the CLI opens in
/// the system browser and prints to stderr; tests simulate the browser
/// redirect directly).
///
/// # Errors
/// Returns an engine-worded [`ProviderError`] if the loopback listener fails,
/// times out, the callback is refused, or the token exchange fails.
pub async fn run_loopback_sign_in<F>(
    endpoint: &GmailEndpoint,
    client: &OAuthClientConfig,
    login_hint: Option<&str>,
    timeout: Duration,
    on_auth_url: F,
) -> Result<GmailCredential, ProviderError>
where
    F: FnOnce(&str),
{
    let (verifier, challenge) =
        pkce_pair().map_err(|_| ProviderError::Unavailable("random source unavailable"))?;
    let expected_state =
        oauth_state().map_err(|_| ProviderError::Unavailable("random source unavailable"))?;

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|_| ProviderError::Unavailable("could not bind loopback redirect listener"))?;
    let port = listener
        .local_addr()
        .map_err(|_| ProviderError::Unavailable("could not read loopback redirect port"))?
        .port();
    let redirect_uri = format!("http://127.0.0.1:{port}");

    let (tx, rx) = oneshot::channel::<Result<String, String>>();
    let shared = Arc::new(CallbackState {
        expected_state: expected_state.clone(),
        sender: Mutex::new(Some(tx)),
    });
    let app = Router::new()
        .route("/", get(oauth_callback))
        .with_state(shared);
    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let mut server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async {
                let _ = shutdown_rx.await;
            })
            .await;
    });

    let auth_url = build_auth_url(
        client,
        &redirect_uri,
        &expected_state,
        &challenge,
        login_hint,
    );
    on_auth_url(&auth_url);

    let received = tokio::time::timeout(timeout, rx).await;
    let _ = shutdown_tx.send(());
    if tokio::time::timeout(Duration::from_secs(2), &mut server_task)
        .await
        .is_err()
    {
        server_task.abort();
    }

    let code = match received {
        Ok(Ok(Ok(code))) => code,
        Ok(Ok(Err(_))) => return Err(ProviderError::SignIn),
        Ok(Err(_)) | Err(_) => {
            return Err(ProviderError::Unavailable(
                "no sign-in response arrived in time",
            ));
        }
    };

    exchange_authorization_code(endpoint, client, &code, &verifier, &redirect_uri).await
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: Option<String>,
    refresh_token: Option<String>,
    scope: Option<String>,
}

#[derive(Deserialize)]
struct OAuthErrorBody {
    error: Option<String>,
}

/// Exchanges an OAuth authorization code + PKCE verifier for a refresh token.
async fn exchange_authorization_code(
    endpoint: &GmailEndpoint,
    client: &OAuthClientConfig,
    code: &str,
    code_verifier: &str,
    redirect_uri: &str,
) -> Result<GmailCredential, ProviderError> {
    let body = form_encode(&[
        ("client_id", client.client_id.as_str()),
        ("client_secret", client.client_secret.as_str()),
        ("code", code),
        ("code_verifier", code_verifier),
        ("redirect_uri", redirect_uri),
        ("grant_type", "authorization_code"),
    ]);
    let (status, raw) = post_token_endpoint(endpoint, &body).await?;
    if status != 200 {
        return Err(map_token_error(status, &raw));
    }
    let answer: TokenResponse = serde_json::from_slice(&raw)
        .map_err(|_| ProviderError::Unavailable("the token endpoint answer could not be read"))?;
    let Some(_access) = answer.access_token.filter(|s| !s.is_empty()) else {
        return Err(ProviderError::Unavailable(
            "the token endpoint returned no access token",
        ));
    };
    let Some(refresh_token) = answer.refresh_token.filter(|s| !s.is_empty()) else {
        return Err(ProviderError::SignIn);
    };
    let granted: Vec<&str> = answer
        .scope
        .as_deref()
        .unwrap_or_default()
        .split_whitespace()
        .collect();
    // `gmail.modify` was asked for. Google may name `gmail.readonly` beside
    // it when the person granted that earlier; any other scope, or none to
    // modify, is not the sign-in asked for. Read access alone is a person
    // who left changing mail unticked on Google's consent screen.
    if granted == [GMAIL_READONLY_SCOPE] {
        return Err(ProviderError::ReadOnly);
    }
    if !granted.contains(&GMAIL_MODIFY_SCOPE)
        || granted
            .iter()
            .any(|scope| ![GMAIL_MODIFY_SCOPE, GMAIL_READONLY_SCOPE].contains(scope))
    {
        return Err(ProviderError::SignIn);
    }
    Ok(GmailCredential {
        client_id: client.client_id.clone(),
        client_secret: client.client_secret.clone(),
        refresh_token,
        scope: GMAIL_MODIFY_SCOPE.to_string(),
    })
}

/// Exchanges a stored refresh token for a fresh access token, enforcing the
/// exact error mapping of section 5.5:
/// - HTTP `400`/`401` with `invalid_grant`, `invalid_client`, or
///   `unauthorized_client` -> [`ProviderError::SignIn`] (`SIGN_IN_REQUIRED`).
/// - HTTP `429` -> [`ProviderError::Limit`] (`PROVIDER_LIMIT`).
/// - Network errors, `5xx`, or unreadable answers -> [`ProviderError::Unavailable`]
///   (`PROVIDER_UNAVAILABLE`).
pub async fn refresh_access_token(
    endpoint: &GmailEndpoint,
    credential: &GmailCredential,
) -> Result<String, ProviderError> {
    let body = form_encode(&[
        ("client_id", credential.client_id.as_str()),
        ("client_secret", credential.client_secret.as_str()),
        ("refresh_token", credential.refresh_token.as_str()),
        ("grant_type", "refresh_token"),
    ]);
    let (status, raw) = post_token_endpoint(endpoint, &body).await?;
    if status != 200 {
        return Err(map_token_error(status, &raw));
    }
    let answer: TokenResponse = serde_json::from_slice(&raw)
        .map_err(|_| ProviderError::Unavailable("the token endpoint answer could not be read"))?;
    answer
        .access_token
        .filter(|s| !s.is_empty())
        .ok_or(ProviderError::Unavailable(
            "the token endpoint returned no access token",
        ))
}

/// Maps a non-200 OAuth token endpoint reply per section 5.5.
fn map_token_error(status: u16, body: &[u8]) -> ProviderError {
    if status == 429 {
        return ProviderError::Limit("the OAuth token endpoint rate limit was reached");
    }
    if matches!(status, 400 | 401)
        && let Ok(parsed) = serde_json::from_slice::<OAuthErrorBody>(body)
        && matches!(
            parsed.error.as_deref(),
            Some("invalid_grant" | "invalid_client" | "unauthorized_client")
        )
    {
        return ProviderError::SignIn;
    }
    ProviderError::Unavailable("the OAuth token endpoint did not answer")
}

/// Sends a `POST` with `application/x-www-form-urlencoded` to the OAuth token
/// endpoint.
async fn post_token_endpoint(
    endpoint: &GmailEndpoint,
    form_body: &str,
) -> Result<(u16, Vec<u8>), ProviderError> {
    let (host_header, target, tls_host, loopback) = match endpoint {
        GmailEndpoint::Google => (
            "oauth2.googleapis.com".to_string(),
            "/token".to_string(),
            Some(("oauth2.googleapis.com", 443u16)),
            None,
        ),
        GmailEndpoint::Loopback(addr) => {
            if !addr.ip().is_loopback() {
                return Err(ProviderError::Unavailable(
                    "plain HTTP token endpoint must be on loopback",
                ));
            }
            (
                addr.to_string(),
                "/oauth2/token".to_string(),
                None,
                Some(*addr),
            )
        }
    };
    let bytes = Bytes::from(form_body.as_bytes().to_vec());
    let request = hyper::Request::post(target)
        .header(hyper::header::HOST, host_header)
        .header(
            hyper::header::CONTENT_TYPE,
            "application/x-www-form-urlencoded",
        )
        .header(hyper::header::CONTENT_LENGTH, bytes.len())
        .header(
            hyper::header::USER_AGENT,
            format!("loam-mail/{}", env!("CARGO_PKG_VERSION")),
        )
        .header(hyper::header::CONNECTION, "close")
        .body(Full::new(bytes))
        .map_err(|_| ProviderError::Unavailable("could not construct token request"))?;
    send_http(request, tls_host, loopback, MAX_TOKEN_BODY).await
}

struct AbortOnDrop<T>(tokio::task::JoinHandle<T>);

impl<T> Drop for AbortOnDrop<T> {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// An open HTTP/1.1 connection: the half that sends requests, and the task
/// that drives the connection, which ends when this is dropped.
struct Open {
    sender: SendRequest<Full<Bytes>>,
    _task: AbortOnDrop<()>,
}

/// Opens a connection over TLS (production) or plain TCP (loopback test).
async fn open_connection(
    tls_host: Option<(&str, u16)>,
    loopback: Option<SocketAddr>,
    tls_config: Option<Arc<rustls::ClientConfig>>,
) -> Result<Open, ProviderError> {
    let deadline = tokio::time::Instant::now() + CONNECT_TIMEOUT;
    if let Some(addr) = loopback {
        if !addr.ip().is_loopback() {
            return Err(ProviderError::Unavailable(
                "plain HTTP is allowed only on loopback",
            ));
        }
        let tcp = tokio::time::timeout_at(deadline, TcpStream::connect(addr))
            .await
            .map_err(|_| ProviderError::Unavailable("connection timed out"))?
            .map_err(|_| ProviderError::Unavailable("could not connect"))?;
        let (sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(tcp))
            .await
            .map_err(|_| ProviderError::Unavailable("HTTP handshake failed"))?;
        let task = AbortOnDrop(tokio::spawn(async move {
            let _ = conn.await;
        }));
        Ok(Open {
            sender,
            _task: task,
        })
    } else if let Some((host, port)) = tls_host {
        let tcp = tokio::time::timeout_at(deadline, TcpStream::connect((host, port)))
            .await
            .map_err(|_| ProviderError::Unavailable("connection timed out"))?
            .map_err(|_| ProviderError::Unavailable("could not connect"))?;
        let config = match tls_config {
            Some(config) => config,
            None => tls_config_read().await?,
        };
        let tls_stream = tokio::time::timeout_at(deadline, tls_with(config, host, tcp))
            .await
            .map_err(|_| ProviderError::Unavailable("TLS handshake timed out"))?
            .map_err(|_| ProviderError::Unavailable("TLS handshake failed"))?;
        let (sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(tls_stream))
            .await
            .map_err(|_| ProviderError::Unavailable("HTTP handshake failed"))?;
        let task = AbortOnDrop(tokio::spawn(async move {
            let _ = conn.await;
        }));
        Ok(Open {
            sender,
            _task: task,
        })
    } else {
        Err(ProviderError::Unavailable("no endpoint configured"))
    }
}

/// Reads a response's body within the time and size bounds.
async fn read_body(
    response: hyper::Response<hyper::body::Incoming>,
    max_body: usize,
) -> Result<(u16, bool, Vec<u8>), ProviderError> {
    let status = response.status().as_u16();
    let closes = response
        .headers()
        .get(hyper::header::CONNECTION)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.eq_ignore_ascii_case("close"));
    let collected = tokio::time::timeout(
        REQUEST_TIMEOUT,
        Limited::new(response.into_body(), max_body).collect(),
    )
    .await
    .map_err(|_| ProviderError::Unavailable("response body timed out"))?
    .map_err(|_| ProviderError::Unavailable("response body could not be read"))?;
    Ok((status, closes, collected.to_bytes().to_vec()))
}

/// Sends one HTTP/1.1 request on a connection of its own, over TLS
/// (production) or plain TCP (loopback test).
pub(super) async fn send_http(
    request: hyper::Request<Full<Bytes>>,
    tls_host: Option<(&str, u16)>,
    loopback: Option<SocketAddr>,
    max_body: usize,
) -> Result<(u16, Vec<u8>), ProviderError> {
    let mut open = open_connection(tls_host, loopback, None).await?;
    let response = tokio::time::timeout(REQUEST_TIMEOUT, open.sender.send_request(request))
        .await
        .map_err(|_| ProviderError::Unavailable("request timed out"))?
        .map_err(|_| ProviderError::Unavailable("request failed"))?;
    let (status, _, body) = read_body(response, max_body).await?;
    Ok((status, body))
}

/// One connection to the Gmail API kept open between requests, so that a
/// sync does not pay for a TCP and TLS handshake, and the system's check of
/// its roots, on each of the thousands of messages a first sync reads one
/// request at a time. The roots are read once for a session's API requests,
/// when it begins; the access token's requests read them for themselves.
pub(super) struct ApiConnection {
    tls_config: Option<Arc<rustls::ClientConfig>>,
    open: Option<Open>,
    /// Whether the last request was handed over and its answer not read.
    unanswered: bool,
}

impl ApiConnection {
    /// A session to `endpoint`; reads the system's roots for Google.
    pub(super) async fn new(endpoint: &GmailEndpoint) -> Result<Self, ProviderError> {
        let tls_config = match endpoint {
            GmailEndpoint::Google => Some(tls_config_read().await?),
            GmailEndpoint::Loopback(_) => None,
        };
        Ok(Self {
            tls_config,
            open: None,
            unanswered: false,
        })
    }

    /// Whether the last request may have reached the server though its answer
    /// was not read whole: what it asked for may have been done.
    pub(super) fn unanswered(&self) -> bool {
        self.unanswered
    }

    /// Sends a request made by `make` on the kept connection, opening one
    /// when there is none. When `may_repeat`, a request that fails on a
    /// connection used before is sent once more on a new one: the server may
    /// have closed it while it was idle. A request that fails that way may
    /// still have reached the server, so only one that is the same sent twice
    /// may be repeated.
    pub(super) async fn send(
        &mut self,
        make: impl Fn() -> Result<hyper::Request<Full<Bytes>>, ProviderError>,
        may_repeat: bool,
        tls_host: Option<(&str, u16)>,
        loopback: Option<SocketAddr>,
        max_body: usize,
    ) -> Result<(u16, Vec<u8>), ProviderError> {
        self.unanswered = false;
        loop {
            let reused = self.open.is_some();
            let mut open = match self.open.take() {
                Some(open) => open,
                None => open_connection(tls_host, loopback, self.tls_config.clone()).await?,
            };
            let request = make()?;
            let sent = match open.sender.ready().await {
                Ok(()) => {
                    self.unanswered = true;
                    tokio::time::timeout(REQUEST_TIMEOUT, open.sender.send_request(request)).await
                }
                Err(_) if reused => continue,
                Err(_) => return Err(ProviderError::Unavailable("request failed")),
            };
            let response = match sent {
                Ok(Ok(response)) => response,
                Ok(Err(_)) if reused && may_repeat => continue,
                Ok(Err(_)) => return Err(ProviderError::Unavailable("request failed")),
                Err(_) => return Err(ProviderError::Unavailable("request timed out")),
            };
            let (status, closes, body) = read_body(response, max_body).await?;
            self.unanswered = false;
            if !closes {
                self.open = Some(open);
            }
            return Ok((status, body));
        }
    }
}

#[derive(Deserialize)]
struct ApiErrorEnvelope {
    error: Option<ApiErrorDetail>,
}

#[derive(Deserialize)]
struct ApiErrorDetail {
    errors: Option<Vec<ApiErrorReason>>,
}

#[derive(Deserialize)]
struct ApiErrorReason {
    reason: Option<String>,
}

pub(super) enum ApiLimit {
    Daily,
    Rate,
}

pub(super) fn api_limit(status: u16, body: &[u8]) -> Option<ApiLimit> {
    match status {
        429 => return Some(ApiLimit::Rate),
        403 => {}
        _ => return None,
    }
    let envelope = serde_json::from_slice::<ApiErrorEnvelope>(body).ok()?;
    let mut limit = None;
    for error in envelope.error?.errors? {
        match error.reason.as_deref() {
            Some("dailyLimitExceeded") => return Some(ApiLimit::Daily),
            Some("rateLimitExceeded" | "userRateLimitExceeded") => limit = Some(ApiLimit::Rate),
            _ => {}
        }
    }
    limit
}

/// Encodes `input` as RFC 4648 base64url without padding.
#[must_use]
pub fn base64url_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let (chunks, rem) = input.as_chunks::<3>();
    for chunk in chunks {
        let n = (u32::from(chunk[0]) << 16) | (u32::from(chunk[1]) << 8) | u32::from(chunk[2]);
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        out.push(TABLE[(n & 0x3f) as usize] as char);
    }
    match rem.len() {
        1 => {
            let n = u32::from(rem[0]) << 16;
            out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        }
        2 => {
            let n = (u32::from(rem[0]) << 16) | (u32::from(rem[1]) << 8);
            out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
            out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        }
        _ => {}
    }
    out
}

/// Decodes RFC 4648 base64url (with or without `=` padding; also tolerates
/// standard `+`/`/` and ASCII whitespace).
#[must_use]
pub fn base64url_decode(input: &str) -> Option<Vec<u8>> {
    let mut vals = Vec::with_capacity(input.len());
    let mut saw_pad = false;
    for b in input.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            saw_pad = true;
            continue;
        }
        if saw_pad {
            return None;
        }
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'-' | b'+' => 62,
            b'_' | b'/' => 63,
            _ => return None,
        };
        vals.push(v);
    }
    if vals.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity((vals.len() * 3) / 4);
    let (chunks, rem) = vals.as_chunks::<4>();
    for c in chunks {
        let n = (u32::from(c[0]) << 18)
            | (u32::from(c[1]) << 12)
            | (u32::from(c[2]) << 6)
            | u32::from(c[3]);
        out.push(((n >> 16) & 0xff) as u8);
        out.push(((n >> 8) & 0xff) as u8);
        out.push((n & 0xff) as u8);
    }
    match rem.len() {
        2 => {
            let n = (u32::from(rem[0]) << 18) | (u32::from(rem[1]) << 12);
            out.push(((n >> 16) & 0xff) as u8);
        }
        3 => {
            let n =
                (u32::from(rem[0]) << 18) | (u32::from(rem[1]) << 12) | (u32::from(rem[2]) << 6);
            out.push(((n >> 16) & 0xff) as u8);
            out.push(((n >> 8) & 0xff) as u8);
        }
        _ => {}
    }
    Some(out)
}

pub(super) fn form_encode(pairs: &[(&str, &str)]) -> String {
    let mut serializer = Url::parse("http://example.invalid").ok().map(|mut url| {
        url.query_pairs_mut().extend_pairs(pairs.iter().copied());
        url.query().unwrap_or_default().to_string()
    });
    serializer.take().unwrap_or_default()
}

fn is_valid_google_auth_uri(raw: &str) -> bool {
    if !raw.starts_with(GOOGLE_AUTH_PREFIX) {
        return false;
    }
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    url.scheme() == "https"
        && url.host_str() == Some("accounts.google.com")
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
}

pub(super) fn percent_encode_segment(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for b in segment.bytes() {
        // Deliberately encode '.' so "." / ".." cannot traverse URL path segments.
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    /// A server that answers one request on each connection and then closes
    /// it without saying so, as a server does with a connection left idle.
    async fn answer_once_per_connection(
        listener: TcpListener,
        accepted: Arc<std::sync::atomic::AtomicUsize>,
    ) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            accepted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let mut buffer = vec![0u8; 4096];
            let mut read = 0;
            while !buffer[..read].windows(4).any(|w| w == b"\r\n\r\n") {
                match stream.read(&mut buffer[read..]).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => read += n,
                }
            }
            let _ = stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                .await;
            let _ = stream.shutdown().await;
        }
    }

    #[tokio::test]
    async fn a_kept_connection_closed_while_idle_is_opened_again() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let accepted = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let _server = AbortOnDrop(tokio::spawn(answer_once_per_connection(
            listener,
            Arc::clone(&accepted),
        )));
        let endpoint = GmailEndpoint::Loopback(address);
        let mut connection = ApiConnection::new(&endpoint).await.unwrap();
        let make = || {
            hyper::Request::get("/gmail/v1/users/me/profile")
                .header(hyper::header::HOST, address.to_string())
                .body(Full::new(Bytes::new()))
                .map_err(|_| ProviderError::Unavailable("request"))
        };
        for _ in 0..3 {
            // Give the closing side time to arrive, so the kept connection
            // is the one a server closed while it was idle.
            tokio::time::sleep(Duration::from_millis(20)).await;
            let (status, body) = connection
                .send(make, true, None, Some(address), 1024)
                .await
                .unwrap();
            assert_eq!((status, body.as_slice()), (200, b"ok".as_slice()));
        }
        assert_eq!(accepted.load(std::sync::atomic::Ordering::SeqCst), 3);
    }

    /// An answer cut short leaves the request unanswered: a send it was for
    /// may have gone.
    #[tokio::test]
    async fn a_request_is_answered_only_once_its_answer_is_read_whole() {
        for (answer, whole) in [
            ("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}", true),
            ("HTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\n{", false),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let _server = AbortOnDrop(tokio::spawn(async move {
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                let (mut stream, _) = listener.accept().await.unwrap();
                let _ = stream.read(&mut [0u8; 4096]).await;
                stream.write_all(answer.as_bytes()).await.unwrap();
                let _ = stream.shutdown().await;
            }));
            let mut connection = ApiConnection::new(&GmailEndpoint::Loopback(address))
                .await
                .unwrap();
            let make = || {
                hyper::Request::post("/gmail/v1/users/me/messages/send")
                    .header(hyper::header::HOST, address.to_string())
                    .body(Full::new(Bytes::new()))
                    .map_err(|_| ProviderError::Unavailable("request"))
            };
            let read = connection
                .send(make, false, None, Some(address), 1024)
                .await;
            assert_eq!(read.is_ok(), whole, "{read:?}");
            assert_eq!(connection.unanswered(), !whole);
        }
    }

    #[test]
    fn base64url_round_trips_all_remainders() {
        for sample in [
            b"".as_slice(),
            b"a",
            b"ab",
            b"abc",
            b"abcd",
            b"From: a@example.com\r\nSubject: Hi\r\n\r\nHello \xff\xfe\xfd",
        ] {
            let encoded = base64url_encode(sample);
            assert!(!encoded.contains('='));
            assert!(!encoded.contains('+'));
            assert!(!encoded.contains('/'));
            assert_eq!(base64url_decode(&encoded).as_deref(), Some(sample));
        }
        assert_eq!(base64url_decode("invalid!"), None);
        assert_eq!(base64url_decode("a"), None);
    }

    #[test]
    fn credential_and_client_debug_redact_secrets() {
        let cred = GmailCredential {
            client_id: "cid-123".to_string(),
            client_secret: "super-secret-value".to_string(),
            refresh_token: "refresh-secret-token".to_string(),
            scope: GMAIL_READONLY_SCOPE.to_string(),
        };
        let rendered = format!("{cred:?}");
        assert!(rendered.contains("cid-123"));
        assert!(!rendered.contains("super-secret-value"));
        assert!(!rendered.contains("refresh-secret-token"));

        let cfg = OAuthClientConfig {
            client_id: "cid-123".to_string(),
            client_secret: "super-secret-value".to_string(),
            auth_uri: "https://accounts.google.com/o/oauth2/auth".to_string(),
            token_uri: GOOGLE_TOKEN_URI.to_string(),
        };
        let cfg_rendered = format!("{cfg:?}");
        assert!(!cfg_rendered.contains("super-secret-value"));
    }

    #[test]
    fn oauth_client_rejects_non_google_uris() {
        let bad = r#"{"installed":{"client_id":"c","client_secret":"s","auth_uri":"https://evil.example/auth","token_uri":"https://oauth2.googleapis.com/token"}}"#;
        assert!(OAuthClientConfig::from_google_json(bad).is_err());

        let bad_token = r#"{"installed":{"client_id":"c","client_secret":"s","auth_uri":"https://accounts.google.com/o/oauth2/auth","token_uri":"https://evil.example/token"}}"#;
        assert!(OAuthClientConfig::from_google_json(bad_token).is_err());

        let ok = r#"{"installed":{"client_id":"c","client_secret":"s","auth_uri":"https://accounts.google.com/o/oauth2/auth","token_uri":"https://oauth2.googleapis.com/token"}}"#;
        assert!(OAuthClientConfig::from_google_json(ok).is_ok());
    }

    #[test]
    fn token_error_mapping_follows_section_5_5() {
        for status in [400, 401] {
            for code in ["invalid_grant", "invalid_client", "unauthorized_client"] {
                let body = format!(r#"{{"error":"{code}"}}"#);
                assert_eq!(
                    map_token_error(status, body.as_bytes()),
                    ProviderError::SignIn,
                    "status={status} error={code}"
                );
            }
            // Other 400/401 or non-JSON must NOT read as SIGN_IN_REQUIRED.
            assert!(matches!(
                map_token_error(status, br#"{"error":"temporarily_unavailable"}"#),
                ProviderError::Unavailable(_)
            ));
            assert!(matches!(
                map_token_error(status, b"<html>proxy error</html>"),
                ProviderError::Unavailable(_)
            ));
        }
        assert!(matches!(
            map_token_error(429, br#"{"error":"rate_limit"}"#),
            ProviderError::Limit(_)
        ));
        for status in [500, 502, 503, 504] {
            assert!(matches!(
                map_token_error(status, b"server error"),
                ProviderError::Unavailable(_)
            ));
        }
    }

    #[test]
    fn pkce_and_auth_url_include_required_parameters() {
        let (verifier, challenge) = pkce_pair().unwrap();
        assert!(verifier.len() >= 43);
        assert_eq!(
            challenge,
            base64url_encode(&Sha256::digest(verifier.as_bytes()))
        );

        let client = OAuthClientConfig {
            client_id: "cid".to_string(),
            client_secret: "csec".to_string(),
            auth_uri: "https://accounts.google.com/o/oauth2/auth".to_string(),
            token_uri: GOOGLE_TOKEN_URI.to_string(),
        };
        let url = build_auth_url(
            &client,
            "http://127.0.0.1:43210",
            "state-xyz",
            &challenge,
            Some("user@gmail.com"),
        );
        assert!(url.starts_with("https://accounts.google.com/o/oauth2/auth?"));
        assert!(url.contains("code_challenge_method=S256"));
        assert!(url.contains("access_type=offline"));
        assert!(url.contains("prompt=consent"));
        assert!(url.contains("state=state-xyz"));
        assert!(
            !url.contains("csec"),
            "client_secret must never be in auth URL"
        );
    }

    #[test]
    fn oauth_client_rejects_query_or_fragment_in_auth_uri_and_encodes_dots() {
        for bad_auth in [
            "https://accounts.google.com/o/oauth2/v2/auth?extra=1",
            "https://accounts.google.com/o/oauth2/v2/auth#frag",
            "https://accounts.google.com:8443/o/oauth2/v2/auth",
            "https://user@accounts.google.com/o/oauth2/v2/auth",
        ] {
            let json = serde_json::json!({
                "installed": {
                    "client_id": "cid",
                    "client_secret": "csec",
                    "auth_uri": bad_auth,
                    "token_uri": GOOGLE_TOKEN_URI,
                }
            });
            assert!(
                OAuthClientConfig::from_google_json(&json.to_string()).is_err(),
                "must reject {bad_auth}"
            );
        }
        assert_eq!(percent_encode_segment("."), "%2E");
        assert_eq!(percent_encode_segment(".."), "%2E%2E");
        assert_eq!(percent_encode_segment("msg_1-a"), "msg_1-a");
    }
}
