//! The person page's OpenID Connect relying party (phase 5 specification, section 7.2; D115):
//! one [`Provider`] per namespace with a person login.
//!
//! **Discovery.** The provider's OpenID Connect discovery document (the issuer's path inserted,
//! then appended; only a 404 moves on; its `issuer` exactly the configured one), never RFC 8414
//! metadata, which may contradict it. Its `authorization_endpoint`, `token_endpoint` and
//! `jwks_uri` must be `https`. It is fetched through the issuer's own client (its `ca_file`'s roots
//! alone when it has one, the follow-up of step 2c), HTTPS only, no redirect, 1 MiB, 10 seconds, at
//! most once a minute, and cached as a key set is (5 minutes to 24 hours).
//!
//! **Serving** (step 2c's follow-up). The document is held to `auth.person`'s rules (the same
//! function the doctor runs), and the client secret must be set: while either fails, or the
//! document cannot be read or its cache has ended, the namespace's verified commands are not
//! served. The check runs at start, again before the cache ends, and on demand.
//!
//! **The ID token** is checked by Umbel's own code, never a library's defaults: a compact JWS whose
//! header and claims are each one JSON object with unique members; `typ`, when present, `JWT`;
//! AFD's header rules against the issuer's `algorithms`; the key under its `kid` from the
//! provider's key set, fitting the `alg`; the signature through `jsonwebtoken`'s `aws-lc-rs`
//! provider; `iss` exactly; `aud` exactly the client id (one audience); `azp`, when present, the
//! client id; `exp`, `iat` and `nbf` in whole seconds within `auth.clock_skew_s`; the login's
//! `nonce`; `auth_time` no older than `max_age_s` and not before the login began; then user
//! verification and the subject, which the page checks against the decision.

use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use afd::Clock;
use afd::server::auth::{KeySource, check_jws_header, check_key_fit};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::{Map, Value};

use crate::auth::fetch::{FetchError, Fetcher};
use crate::auth::gateway::{
    claim_text, compact_parts, decode_part, decoding_key, signing_algorithm,
};
use crate::auth::keys::{
    DiscoveryError, IssuerKeys, MAX_CACHE_MS, MIN_CACHE_MS, REFETCH_INTERVAL_MS, cache_ms,
};
use crate::workspace::{AcrClaim, ClaimsSupportedCheck, PersonLogin};

/// Join `items` for a diagnostic message: `"a"`, `"a and b"`, `"a, b and c"`.
fn join_list(items: &[&str]) -> String {
    match items.split_last() {
        None => String::new(),
        Some((only, [])) => (*only).to_owned(),
        Some((last, rest)) => format!("{} and {last}", rest.join(", ")),
    }
}

/// The distinct class values a login's rules read from `acr` and from `acrs`, each in
/// configuration order (the auth profiles specification, section 5).
fn collect_acr_values(login: &PersonLogin) -> (Vec<String>, Vec<String>) {
    let mut acr = Vec::new();
    let mut acrs = Vec::new();
    let push = |target: &mut Vec<String>, values: &[String]| {
        for value in values {
            if !target.contains(value) {
                target.push(value.clone());
            }
        }
    };
    if login.has_standard_rule() {
        push(&mut acr, &login.acr_values);
    }
    for rule in &login.assurance {
        match rule.acr_claim {
            AcrClaim::Acr => push(&mut acr, &rule.acr_values),
            AcrClaim::Acrs => push(&mut acrs, &rule.acr_values),
        }
    }
    (acr, acrs)
}

/// The first [`umbel_store::MAX_EVIDENCE_AMR`] `amr` strings of 1 to
/// [`umbel_store::MAX_EVIDENCE_AMR_CHARS`] visible ASCII characters (`%x21-7E`) in token order
/// (the auth profiles specification, section 6.3).
fn evidence_amr(claims: &Map<String, Value>) -> Vec<String> {
    claims
        .get("amr")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|method| {
            (1..=umbel_store::MAX_EVIDENCE_AMR_CHARS).contains(&method.len())
                && method.bytes().all(|b| b.is_ascii_graphic())
        })
        .take(umbel_store::MAX_EVIDENCE_AMR)
        .map(str::to_owned)
        .collect()
}

/// What `auth.person` found for one namespace's login against its provider's document: the
/// failures (the namespace's verified commands are not served while there is one) and the
/// warnings. The doctor and the person page both run it, so the doctor passes exactly what is
/// served. `strict` (mode `gateway`, amendment from step 5b) fails a login whose `acr_values`
/// names a class that is not phishing-resistant or that holds declared assurance rules; otherwise
/// a phishable class warns.
pub(crate) fn login_findings(
    ns: &str,
    at: &str,
    login: &PersonLogin,
    document: &Map<String, Value>,
    strict: bool,
) -> (Vec<String>, Vec<String>) {
    let mut failures = Vec::new();
    let mut warnings = Vec::new();
    if strict && !login.assurance.is_empty() {
        failures.push(format!(
            "namespace {ns}: its person login defines declared assurance rules, which mode gateway does not accept; use acr_values and uv_amr with phishing-resistant classes instead"
        ));
    }
    let phishable: Vec<&str> = login
        .acr_values
        .iter()
        .map(String::as_str)
        .filter(|acr| !crate::auth::PHISHING_RESISTANT_ACR.contains(acr))
        .collect();
    if !phishable.is_empty() {
        if strict {
            failures.push(format!(
                "namespace {ns}: its person login allows {}, a class that is not phishing-resistant (phr or phrh); in mode gateway the page's link reaches the person through the gateway, which could swap it for a look-alike page and relay a phishable login",
                phishable.join(", ")
            ));
        } else {
            warnings.push(format!(
                "namespace {ns}: its person login allows {}, a class that is not phishing-resistant (phr or phrh); the page's link reaches the person through the MCP client, which could swap it for a look-alike page and relay a phishable login",
                phishable.join(", ")
            ));
        }
    }
    if !login.has_standard_rule() && login.assurance.is_empty() {
        if login.acr_values.is_empty() {
            failures.push(format!(
                "namespace {ns}: its person login's acr_values is empty"
            ));
        }
        if login.uv_amr.is_empty() {
            failures.push(format!(
                "namespace {ns}: its person login's uv_amr is empty"
            ));
        }
    }
    if login.has_standard_rule()
        && let Some(problem) = crate::auth::uv_amr_problem(&login.acr_values, &login.uv_amr)
    {
        failures.push(format!("namespace {ns}: uv_amr {problem}"));
    }
    let (acr_values, acrs_values) = collect_acr_values(login);
    if !acr_values.is_empty() {
        match strings(document.get("acr_values_supported")) {
            Some(Some(supported)) => {
                let missing: Vec<&str> = acr_values
                    .iter()
                    .map(String::as_str)
                    .filter(|acr| !supported.contains(acr))
                    .collect();
                if !missing.is_empty() {
                    failures.push(format!(
                        "namespace {ns}: {at}'s acr_values_supported lacks {}, so a login asking for it is not user-verified",
                        missing.join(", ")
                    ));
                }
            }
            Some(None) => failures.push(format!(
                "namespace {ns}: {at}'s acr_values_supported is not a list of strings"
            )),
            None => warnings.push(format!(
                "namespace {ns}: {at} publishes no acr_values_supported, so whether it supports {} cannot be confirmed before a login",
                acr_values.join(", ")
            )),
        }
    }
    let mut required_claims = Vec::new();
    if !acr_values.is_empty() {
        required_claims.push("acr");
    }
    if !acrs_values.is_empty() {
        required_claims.push("acrs");
    }
    required_claims.push("amr");
    match strings(document.get("claims_supported")) {
        Some(Some(claims)) => {
            let missing: Vec<&str> = required_claims
                .iter()
                .copied()
                .filter(|claim| !claims.contains(claim))
                .collect();
            if !missing.is_empty() {
                match login.claims_supported_check {
                    ClaimsSupportedCheck::Fail => failures.push(format!(
                        "namespace {ns}: {at}'s claims_supported lacks {}, so an ID token cannot prove user verification",
                        join_list(&missing)
                    )),
                    ClaimsSupportedCheck::Warn => warnings.push(format!(
                        "namespace {ns}: {at}'s claims_supported lacks {}; the deployer says its ID tokens carry them anyway; each login is still checked for them",
                        join_list(&missing)
                    )),
                }
            }
        }
        Some(None) => failures.push(format!(
            "namespace {ns}: {at}'s claims_supported is not a list of strings"
        )),
        None => warnings.push(format!(
            "namespace {ns}: {at} publishes no claims_supported, so whether its ID tokens carry {} cannot be confirmed before a login",
            join_list(&required_claims)
        )),
    }
    (failures, warnings)
}

fn strings(value: Option<&Value>) -> Option<Option<Vec<&str>>> {
    match value {
        None => None,
        Some(Value::Array(items)) => Some(items.iter().map(Value::as_str).collect()),
        Some(_) => Some(None),
    }
}

/// What the provider's discovery document gives the relying party.
#[derive(Debug, Clone)]
pub(crate) struct ProviderDoc {
    pub(crate) authorization_endpoint: String,
    pub(crate) token_endpoint: String,
    /// RFC 9207: the provider puts `iss` on every authorization response.
    pub(crate) iss_parameter: bool,
}

/// Why a login was refused, logged as its code (target `umbel::person`) and never with a value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Refusal {
    /// The provider cannot be used: its document, keys or secret.
    Provider,
    /// The authorization response named another issuer, or none where one is required.
    IssParameter,
    /// The code could not be exchanged (a PKCE mismatch among the provider's reasons).
    Exchange,
    /// The ID token is not a compact JWS with object parts.
    Malformed,
    Typ,
    Alg,
    Key,
    Signature,
    Issuer,
    Audience,
    Azp,
    Expired,
    IssuedAt,
    NotYetValid,
    Nonce,
    /// `auth_time` is missing, in the future, before the login began, or older than `max_age_s`.
    AuthTime,
    /// No configured `acr`.
    Acr,
    /// No user-verification `amr`.
    Amr,
    /// The subject claim is missing or not a claim text.
    Subject,
}

impl Refusal {
    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::Provider => "provider",
            Self::IssParameter => "iss-parameter",
            Self::Exchange => "exchange",
            Self::Malformed => "id-token-malformed",
            Self::Typ => "typ",
            Self::Alg => "alg",
            Self::Key => "key",
            Self::Signature => "signature",
            Self::Issuer => "issuer",
            Self::Audience => "audience",
            Self::Azp => "azp",
            Self::Expired => "expired",
            Self::IssuedAt => "iat",
            Self::NotYetValid => "not-yet-valid",
            Self::Nonce => "nonce",
            Self::AuthTime => "auth-time",
            Self::Acr => "acr",
            Self::Amr => "amr",
            Self::Subject => "subject",
        }
    }

    /// Whether the person may log in again with user verification
    /// (`PERSON_VERIFICATION_INSUFFICIENT`).
    pub(crate) fn insufficient(self) -> bool {
        matches!(self, Self::Acr | Self::Amr)
    }
}

/// What a verified ID token proved.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Proved {
    /// The subject claim's value, as the provider wrote it (mapped by the caller, 4.1).
    pub(crate) subject: String,
    /// `auth_time`, epoch seconds.
    pub(crate) auth_time_s: i64,
    /// The matched `acr` value, or for a declared rule on `acrs`, the matched `acrs` value.
    pub(crate) acr: String,
    /// `"verified"` (the standard rule) or `"declared"` (a declared assurance rule).
    pub(crate) level: String,
    /// How a declared rule proved the person; `None` for the standard rule.
    pub(crate) evidence: Option<umbel_store::Evidence>,
}

/// What the ID token must match: the login's own values.
pub(crate) struct Expected<'a> {
    pub(crate) nonce: &'a str,
    /// When the login began, epoch milliseconds.
    pub(crate) started_ms: i64,
}

#[derive(Default)]
struct DocState {
    /// The document, the check's verdict, and until when both are trusted.
    cached: Option<(ProviderDoc, Result<(), String>, i64, i64)>,
    last_fetch_ms: Option<i64>,
    /// The last failure, for the log.
    problem: Option<String>,
}

/// One namespace's person login and its provider.
pub(crate) struct Provider {
    pub(crate) namespace: String,
    /// The login issuer's alias.
    pub(crate) alias: String,
    /// Its exact `iss`.
    pub(crate) issuer: String,
    pub(crate) login: PersonLogin,
    algorithms: Vec<String>,
    fetcher: Fetcher,
    keys: IssuerKeys,
    clock: Arc<dyn Clock>,
    timeout: Duration,
    skew_s: i64,
    secret: Option<String>,
    /// Mode `gateway` (amendment from step 5b): every class asked for, and the `acr` of every ID
    /// token, must be phishing-resistant.
    phishing_resistant: bool,
    state: Mutex<DocState>,
    fetching: Arc<tokio::sync::Mutex<()>>,
}

impl std::fmt::Debug for Provider {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Provider")
            .field("namespace", &self.namespace)
            .field("alias", &self.alias)
            .finish_non_exhaustive()
    }
}

fn url_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(char::from(byte));
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

impl Provider {
    /// The provider of `namespace`'s `login`, at the issuer `alias` (`issuer`, its `algorithms`),
    /// reached through `fetcher`, with the client secret `secret` (`None` when unset or empty).
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new(
        namespace: &str,
        alias: &str,
        issuer: &str,
        algorithms: Vec<String>,
        login: PersonLogin,
        fetcher: Fetcher,
        environment: &crate::auth::fetch::AuthEnvironment,
        skew_s: u64,
        secret: Option<String>,
    ) -> Self {
        let keys = IssuerKeys::with_discovery(
            alias,
            issuer,
            fetcher.clone(),
            environment,
            crate::auth::keys::Discovery::OpenId,
        );
        Self {
            namespace: namespace.to_owned(),
            alias: alias.to_owned(),
            issuer: issuer.to_owned(),
            login,
            algorithms,
            fetcher,
            keys,
            clock: Arc::clone(&environment.clock),
            timeout: environment.timeout,
            skew_s: i64::try_from(skew_s).unwrap_or(i64::MAX),
            secret,
            phishing_resistant: false,
            state: Mutex::new(DocState::default()),
            fetching: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    /// The provider requiring phishing-resistant classes (mode `gateway`, step 5b), at
    /// `auth.person` and on every ID token.
    pub(crate) fn with_phishing_resistance(mut self, required: bool) -> Self {
        self.phishing_resistant = required;
        self
    }

    /// The trusted document and the check's verdict at `now`, if the cache holds one.
    fn cached(&self, now: i64) -> Option<(ProviderDoc, Result<(), String>, bool)> {
        let state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        let (doc, verdict, until, fetched) = state.cached.as_ref()?;
        if now >= *until {
            return None;
        }
        // Refresh once four fifths of the cache's life have passed, so a passing namespace is
        // not unlisted while its next check runs.
        let stale = now >= fetched + (until - fetched) * 4 / 5;
        Some((doc.clone(), verdict.clone(), stale))
    }

    /// Whether this namespace's verified commands are served now (7.1, step 2c's follow-up):
    /// the document was read within its cache's life and passed `auth.person`, and the secret is
    /// set. Never waits: a missing or ageing check is started in the background, and until it
    /// passes nothing is served.
    pub(crate) fn served(self: &Arc<Self>) -> bool {
        let now = self.clock.now();
        match self.cached(now) {
            Some((_, verdict, stale)) => {
                if stale {
                    self.spawn_refresh();
                }
                verdict.is_ok()
            }
            None => {
                self.spawn_refresh();
                false
            }
        }
    }

    fn spawn_refresh(self: &Arc<Self>) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let provider = Arc::clone(self);
        runtime.spawn(async move {
            let _ = provider.refresh().await;
        });
    }

    /// The document, after checking it now if the cache holds none (at most one fetch a minute):
    /// `Err` while the namespace's verified commands are not served.
    pub(crate) async fn ensure(self: &Arc<Self>) -> Result<ProviderDoc, String> {
        if let Some((doc, verdict, stale)) = self.cached(self.clock.now()) {
            if stale {
                self.spawn_refresh();
            }
            return verdict.map(|()| doc);
        }
        self.refresh().await
    }

    /// Fetch and check the document, on a task of its own so a caller that hangs up cannot spend
    /// the minute's one fetch.
    async fn refresh(self: &Arc<Self>) -> Result<ProviderDoc, String> {
        let provider = Arc::clone(self);
        let task = tokio::spawn(async move {
            let _fetching = Arc::clone(&provider.fetching).lock_owned().await;
            let now = provider.clock.now();
            if let Some((doc, verdict, stale)) = provider.cached(now)
                && !stale
            {
                return verdict.map(|()| doc);
            }
            {
                let mut state = provider
                    .state
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner);
                if state
                    .last_fetch_ms
                    .is_some_and(|last| now < last.saturating_add(REFETCH_INTERVAL_MS))
                {
                    drop(state);
                    return match provider.cached(now) {
                        Some((doc, verdict, _)) => verdict.map(|()| doc),
                        None => Err("its provider was asked less than a minute ago".to_owned()),
                    };
                }
                state.last_fetch_ms = Some(now);
            }
            let fetched = tokio::time::timeout(
                provider.timeout,
                crate::auth::keys::discover_openid(&provider.fetcher, &provider.issuer),
            )
            .await
            .map_err(|_| DiscoveryError::Timeout)
            .and_then(|found| found);
            let fetched = match fetched {
                Ok(fetched) => fetched,
                Err(error) => {
                    let problem = format!(
                        "namespace {}: its provider's discovery document cannot be read ({})",
                        provider.namespace,
                        error.code()
                    );
                    tracing::warn!(target: "umbel::person", namespace = provider.namespace.as_str(), issuer = provider.alias.as_str(), reason = error.code(), "a person login's provider cannot be read; its verified commands are not served");
                    provider
                        .state
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .problem = Some(problem.clone());
                    // The last good document stays until its cache ends.
                    return match provider.cached(provider.clock.now()) {
                        Some((doc, verdict, _)) => verdict.map(|()| doc),
                        None => Err(problem),
                    };
                }
            };
            let document = fetched.document;
            let endpoint = |member: &str| {
                document
                    .get(member)
                    .and_then(Value::as_str)
                    .filter(|url| crate::auth::fetch::https(url).is_ok())
                    .map(str::to_owned)
            };
            let verdict = (|| {
                let (Some(authorization_endpoint), Some(token_endpoint)) = (
                    endpoint("authorization_endpoint"),
                    endpoint("token_endpoint"),
                ) else {
                    return Err((
                        None,
                        format!(
                            "namespace {}: its provider names no https authorization_endpoint and token_endpoint",
                            provider.namespace
                        ),
                    ));
                };
                let doc = ProviderDoc {
                    authorization_endpoint,
                    token_endpoint,
                    iss_parameter: document.get("authorization_response_iss_parameter_supported")
                        == Some(&Value::Bool(true)),
                };
                // PKCE S256 is required; a provider that publishes its methods must list it.
                if let Some(methods) = document.get("code_challenge_methods_supported")
                    && !methods
                        .as_array()
                        .is_some_and(|methods| methods.iter().any(|m| m.as_str() == Some("S256")))
                {
                    return Err((
                        Some(doc),
                        format!(
                            "namespace {}: its provider's code_challenge_methods_supported lacks S256",
                            provider.namespace
                        ),
                    ));
                }
                let (failures, _) = login_findings(
                    &provider.namespace,
                    &provider.alias,
                    &provider.login,
                    &document,
                    provider.phishing_resistant,
                );
                if let Some(failure) = failures.into_iter().next() {
                    return Err((Some(doc), failure));
                }
                if provider.secret.is_none() {
                    return Err((
                        Some(doc),
                        format!(
                            "namespace {}: its person login's client secret ({}) is unset or empty",
                            provider.namespace, provider.login.client_secret_env
                        ),
                    ));
                }
                Ok(doc)
            })();
            let fetched_at = provider.clock.now();
            let until = fetched_at
                .saturating_add(cache_ms(fetched.max_age_s).clamp(MIN_CACHE_MS, MAX_CACHE_MS));
            let mut state = provider
                .state
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            match verdict {
                Ok(doc) => {
                    state.cached = Some((doc.clone(), Ok(()), until, fetched_at));
                    state.problem = None;
                    Ok(doc)
                }
                Err((doc, problem)) => {
                    tracing::warn!(target: "umbel::person", namespace = provider.namespace.as_str(), issuer = provider.alias.as_str(), "a person login fails auth.person; its verified commands are not served");
                    match doc {
                        Some(doc) => {
                            state.cached = Some((doc, Err(problem.clone()), until, fetched_at));
                        }
                        None => state.cached = None,
                    }
                    state.problem = Some(problem.clone());
                    Err(problem)
                }
            }
        });
        task.await
            .unwrap_or_else(|_| Err("its provider's check did not finish".to_owned()))
    }

    /// The authorization request (7.2, step 2; auth profiles specification, section 5):
    /// authorization code with PKCE `S256`, `state`, `nonce`, `prompt=login`, `max_age`,
    /// `acr_values` (when any rule reads `acr`), a `claims` request marking `acr` and/or `acrs`
    /// essential with each rule's values (and `amr` and `auth_time` essential too), and
    /// `response_mode=query`.
    pub(crate) fn authorization_url(
        &self,
        doc: &ProviderDoc,
        redirect_uri: &str,
        state: &str,
        nonce: &str,
        challenge: &str,
    ) -> String {
        let (acr_values, acrs_values) = collect_acr_values(&self.login);
        let mut id_token = Map::new();
        if !acr_values.is_empty() {
            id_token.insert(
                "acr".to_owned(),
                serde_json::json!({ "essential": true, "values": acr_values }),
            );
        }
        if !acrs_values.is_empty() {
            id_token.insert(
                "acrs".to_owned(),
                serde_json::json!({ "essential": true, "values": acrs_values }),
            );
        }
        id_token.insert("amr".to_owned(), serde_json::json!({ "essential": true }));
        id_token.insert(
            "auth_time".to_owned(),
            serde_json::json!({ "essential": true }),
        );
        let claims = serde_json::json!({ "id_token": Value::Object(id_token) });
        let mut pairs: Vec<(&str, String)> = vec![
            ("response_type", "code".to_owned()),
            ("client_id", self.login.client_id.clone()),
            ("redirect_uri", redirect_uri.to_owned()),
            ("scope", self.login.scopes.join(" ")),
            ("state", state.to_owned()),
            ("nonce", nonce.to_owned()),
            ("code_challenge", challenge.to_owned()),
            ("code_challenge_method", "S256".to_owned()),
            ("prompt", "login".to_owned()),
            ("max_age", self.login.max_age_s.to_string()),
        ];
        if !acr_values.is_empty() {
            pairs.push(("acr_values", acr_values.join(" ")));
        }
        pairs.push(("claims", claims.to_string()));
        pairs.push(("response_mode", "query".to_owned()));
        let query: Vec<String> = pairs
            .iter()
            .map(|(name, value)| format!("{name}={}", url_encode(value)))
            .collect();
        let separator = if doc.authorization_endpoint.contains('?') {
            '&'
        } else {
            '?'
        };
        format!(
            "{}{separator}{}",
            doc.authorization_endpoint,
            query.join("&")
        )
    }

    /// Exchange `code` with the login's PKCE `verifier` (7.2, step 3), authenticated with
    /// `client_secret_basic`, and answer the ID token.
    pub(crate) async fn exchange(
        &self,
        doc: &ProviderDoc,
        code: &str,
        redirect_uri: &str,
        verifier: &str,
    ) -> Result<String, Refusal> {
        let secret = self.secret.as_deref().ok_or(Refusal::Provider)?;
        let authorization =
            crate::auth::introspection::basic_authorization(&self.login.client_id, secret)
                .map_err(|_| Refusal::Provider)?;
        let body = format!(
            "grant_type=authorization_code&code={}&redirect_uri={}&code_verifier={}",
            url_encode(code),
            url_encode(redirect_uri),
            url_encode(verifier)
        );
        let answer = self
            .fetcher
            .post_form(&doc.token_endpoint, &authorization, body)
            .await
            .map_err(|error| {
                if error == FetchError::Unreachable {
                    Refusal::Provider
                } else {
                    Refusal::Exchange
                }
            })?;
        answer
            .document
            .get("id_token")
            .and_then(Value::as_str)
            .filter(|token| !token.is_empty() && token.len() <= 16 * 1024)
            .map(str::to_owned)
            .ok_or(Refusal::Exchange)
    }

    /// Verify `token` as this provider's ID token for this client and login (the module's rules),
    /// then user verification (owner decision 6): `acr` one of `acr_values` and `amr` holding one
    /// of `uv_amr`, `mfa` only with a phishing-resistant `acr` (D181). The subject claim's value is returned for the page to match.
    pub(crate) async fn verify(
        &self,
        token: &str,
        expected: &Expected<'_>,
    ) -> Result<Proved, Refusal> {
        let [header_part, payload_part, signature_part] =
            compact_parts(token).ok_or(Refusal::Malformed)?;
        let header = decode_part(header_part).ok_or(Refusal::Malformed)?;
        // `typ`, when present, is `JWT` (OpenID Connect Core 2); never an access token's.
        match header.get("typ") {
            None => {}
            Some(Value::String(typ)) if typ.eq_ignore_ascii_case("JWT") => {}
            Some(_) => return Err(Refusal::Typ),
        }
        // AFD's header rules (alg allow-list, `none` and `HS*` refused, `kid` required, `crit`
        // and every key reference refused), with the `typ` it knows put in place of ours.
        let mut as_afd = header.clone();
        as_afd.insert("typ".into(), Value::String("at+jwt".into()));
        let algorithms: Vec<&str> = self.algorithms.iter().map(String::as_str).collect();
        let as_afd = Value::Object(as_afd);
        check_jws_header(&as_afd, &algorithms).map_err(|rule| match rule {
            afd::server::auth::RuleCode::Alg => Refusal::Alg,
            afd::server::auth::RuleCode::Typ => Refusal::Typ,
            _ => Refusal::Key,
        })?;
        let alg_name = header
            .get("alg")
            .and_then(Value::as_str)
            .ok_or(Refusal::Alg)?;
        let (alg, _) = signing_algorithm(alg_name).ok_or(Refusal::Alg)?;
        let kid = header
            .get("kid")
            .and_then(Value::as_str)
            .ok_or(Refusal::Key)?;
        let jwk = self
            .keys
            .key(&self.issuer, kid)
            .await
            .map_err(|error| match error {
                afd::server::auth::KeyError::Unknown => Refusal::Key,
                _ => Refusal::Provider,
            })?;
        let jwk = Value::Object(jwk.members().clone());
        check_key_fit(&as_afd, Some(&jwk)).map_err(|_| Refusal::Key)?;
        let key = decoding_key(alg, &jwk).ok_or(Refusal::Key)?;
        let signature = URL_SAFE_NO_PAD
            .decode(signature_part)
            .map_err(|_| Refusal::Signature)?;
        let message = &token[..header_part.len() + 1 + payload_part.len()];
        let verifier =
            (jsonwebtoken::crypto::aws_lc::DEFAULT_PROVIDER.verifier_factory)(&alg, &key)
                .map_err(|_| Refusal::Key)?;
        if verifier.verify(message.as_bytes(), &signature).is_err() {
            return Err(Refusal::Signature);
        }
        let claims = decode_part(payload_part).ok_or(Refusal::Malformed)?;
        self.check_claims(&claims, expected)
    }

    fn check_claims(
        &self,
        claims: &Map<String, Value>,
        expected: &Expected<'_>,
    ) -> Result<Proved, Refusal> {
        let now = self.clock.now().div_euclid(1000);
        let skew = self.skew_s;
        let seconds = |name: &str| claims.get(name).and_then(Value::as_i64);
        if claims.get("iss").and_then(Value::as_str) != Some(self.issuer.as_str()) {
            return Err(Refusal::Issuer);
        }
        let client = self.login.client_id.as_str();
        let audience_ok = match claims.get("aud") {
            Some(Value::String(aud)) => aud == client,
            Some(Value::Array(items)) => items.len() == 1 && items[0].as_str() == Some(client),
            _ => false,
        };
        if !audience_ok {
            return Err(Refusal::Audience);
        }
        match claims.get("azp") {
            None => {}
            Some(Value::String(azp)) if azp == client => {}
            Some(_) => return Err(Refusal::Azp),
        }
        let exp = seconds("exp").ok_or(Refusal::Expired)?;
        if now >= exp.saturating_add(skew) {
            return Err(Refusal::Expired);
        }
        let iat = seconds("iat").ok_or(Refusal::IssuedAt)?;
        if iat > now.saturating_add(skew) {
            return Err(Refusal::IssuedAt);
        }
        if let Some(nbf) = claims.get("nbf") {
            let nbf = nbf.as_i64().ok_or(Refusal::NotYetValid)?;
            if nbf > now.saturating_add(skew) {
                return Err(Refusal::NotYetValid);
            }
        }
        let nonce = claims
            .get("nonce")
            .and_then(Value::as_str)
            .ok_or(Refusal::Nonce)?;
        if !crate::shared::person::same_digest(nonce, expected.nonce) {
            return Err(Refusal::Nonce);
        }
        // `prompt=login` and `max_age` (7.2, step 2): the person authenticated for this login,
        // and recently. A provider that reused a session reports an older `auth_time`.
        let auth_time = seconds("auth_time").ok_or(Refusal::AuthTime)?;
        let max_age = i64::try_from(self.login.max_age_s).unwrap_or(i64::MAX);
        let started = expected.started_ms.div_euclid(1000);
        if auth_time > now.saturating_add(skew)
            || auth_time < started.saturating_sub(skew)
            || now.saturating_sub(auth_time) > max_age
        {
            return Err(Refusal::AuthTime);
        }
        // User verification (owner decision 6; auth profiles specification, section 6.1): the
        // standard rule is tried first, then each declared rule in configuration order (never in
        // mode `gateway`, where `phishing_resistant` holds the login to phishing-resistant
        // standard classes). The refusal code is `acr` when no rule's class matched, else `amr`.
        let standard_amr: Option<Vec<&str>> = claims
            .get("amr")
            .and_then(Value::as_array)
            .map(|items| items.iter().filter_map(Value::as_str).collect());
        let declared_amr: Option<Vec<&str>> = claims
            .get("amr")
            .and_then(Value::as_array)
            .and_then(|items| items.iter().map(Value::as_str).collect());
        let mut acr_matched = false;
        let mut proved: Option<(String, String, Option<umbel_store::Evidence>)> = None;

        if self.login.has_standard_rule()
            && let Some(acr) = claims.get("acr").and_then(Value::as_str)
            && self.login.acr_values.iter().any(|value| value == acr)
            && (!self.phishing_resistant || crate::auth::PHISHING_RESISTANT_ACR.contains(&acr))
        {
            acr_matched = true;
            // `mfa` counts only with a phishing-resistant `acr` (D181), checked here as well as
            // at open, so a login built around the configuration's rules is refused too.
            if standard_amr.as_ref().is_some_and(|methods| {
                methods.iter().any(|method| {
                    crate::auth::proves_user_verification(method, acr, &self.login.uv_amr)
                })
            }) {
                proved = Some(("verified".to_owned(), acr.to_owned(), None));
            }
        }

        if proved.is_none() && !self.phishing_resistant {
            for rule in &self.login.assurance {
                let matched_acr = match rule.acr_claim {
                    AcrClaim::Acr => claims
                        .get("acr")
                        .and_then(Value::as_str)
                        .filter(|acr| rule.acr_values.iter().any(|allowed| allowed == acr)),
                    AcrClaim::Acrs => match claims.get("acrs") {
                        Some(Value::String(value))
                            if rule.acr_values.iter().any(|allowed| allowed == value) =>
                        {
                            Some(value.as_str())
                        }
                        Some(Value::Array(items)) => items
                            .iter()
                            .map(Value::as_str)
                            .collect::<Option<Vec<&str>>>()
                            .and_then(|values| {
                                values
                                    .into_iter()
                                    .find(|value| rule.acr_values.iter().any(|a| a == value))
                            }),
                        _ => None,
                    },
                };
                let Some(acr) = matched_acr else {
                    continue;
                };
                acr_matched = true;
                let Some(methods) = declared_amr.as_deref() else {
                    continue;
                };
                let all_ok = rule
                    .amr_all
                    .iter()
                    .all(|req| methods.contains(&req.as_str()));
                let any_ok = rule.amr_any.is_empty()
                    || rule
                        .amr_any
                        .iter()
                        .any(|opt| methods.contains(&opt.as_str()));
                if all_ok && any_ok {
                    let evidence = umbel_store::Evidence {
                        rule: rule.name.clone(),
                        acr_claim: rule.acr_claim.as_str().to_owned(),
                        amr: evidence_amr(claims),
                    };
                    if evidence.is_valid() {
                        proved = Some((
                            super::DECLARED_LEVEL.to_owned(),
                            acr.to_owned(),
                            Some(evidence),
                        ));
                        break;
                    }
                }
            }
        }

        let (level, acr, evidence) = match proved {
            Some(found) => found,
            None if acr_matched => return Err(Refusal::Amr),
            None => return Err(Refusal::Acr),
        };
        let subject =
            claim_text(claims.get(self.login.subject_claim.as_str())).ok_or(Refusal::Subject)?;
        Ok(Proved {
            subject: subject.to_owned(),
            auth_time_s: auth_time,
            acr,
            level,
            evidence,
        })
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn form_values_are_percent_encoded() {
        assert_eq!(url_encode("a b+c/d?e=f&g"), "a%20b%2Bc%2Fd%3Fe%3Df%26g");
        assert_eq!(url_encode("AZaz09-._~"), "AZaz09-._~");
    }

    fn login() -> PersonLogin {
        PersonLogin {
            issuer: "idp".into(),
            client_id: "page".into(),
            client_secret_env: "SECRET".into(),
            subject_claim: "sub".into(),
            max_age_s: 300,
            acr_values: vec!["phr".into()],
            uv_amr: vec!["pin".into()],
            scopes: vec!["openid".into()],
            claims_supported_check: crate::workspace::ClaimsSupportedCheck::Fail,
            assurance: Vec::new(),
            preset_filled: Vec::new(),
        }
    }

    /// The `entra` preset's login (the auth profiles specification, 7.2): declared rules only.
    fn declared_only() -> PersonLogin {
        let mut login = login();
        login.acr_values = Vec::new();
        login.uv_amr = Vec::new();
        login.assurance = match crate::auth::presets::Preset::Entra.defaults().person_rules {
            crate::auth::presets::PresetRules::Declared(rules) => {
                rules.iter().map(|rule| rule.to_rule()).collect()
            }
            crate::auth::presets::PresetRules::Standard { .. } => unreachable!(),
        };
        login
    }

    #[test]
    fn a_login_with_declared_rules_checks_only_the_claims_its_rules_read() {
        // Entra's declared rules read `acrs` only, so `acr_values_supported` is skipped and
        // `claims_supported` checks `acrs` and `amr`.
        let document = serde_json::json!({ "claims_supported": ["acrs", "amr"] });
        let (failures, warnings) = login_findings(
            "work",
            "entra",
            &declared_only(),
            document.as_object().unwrap(),
            false,
        );
        assert!(
            failures.is_empty() && warnings.is_empty(),
            "{failures:?} {warnings:?}"
        );
        // Mode gateway still refuses declared rules.
        let (failures, _) = login_findings(
            "work",
            "entra",
            &declared_only(),
            document.as_object().unwrap(),
            true,
        );
        assert_eq!(failures.len(), 1, "{failures:?}");
        assert!(
            failures[0].contains("declared assurance rules"),
            "{failures:?}"
        );
        // Lacking `amr` fails under `fail` and warns under `warn`.
        let lacking = serde_json::json!({ "claims_supported": ["acrs"] });
        let (failures, warnings) = login_findings(
            "work",
            "entra",
            &declared_only(),
            lacking.as_object().unwrap(),
            false,
        );
        assert_eq!(failures.len(), 1, "{failures:?}");
        assert!(warnings.is_empty(), "{warnings:?}");
        let mut warn = declared_only();
        warn.claims_supported_check = ClaimsSupportedCheck::Warn;
        let (failures, warnings) =
            login_findings("work", "entra", &warn, lacking.as_object().unwrap(), false);
        assert!(failures.is_empty(), "{failures:?}");
        assert_eq!(warnings.len(), 1, "{warnings:?}");
        assert!(
            warnings[0].contains("claims_supported lacks amr; the deployer says its ID tokens carry them anyway; each login is still checked for them"),
            "{warnings:?}"
        );
        // With the standard rule beside them, both `acr` and `acrs` are required.
        let mut both = declared_only();
        both.acr_values = vec!["phr".into()];
        both.uv_amr = vec!["pin".into()];
        let document = serde_json::json!({ "acr_values_supported": ["phr"], "claims_supported": ["acr", "acrs", "amr"] });
        let (failures, warnings) =
            login_findings("work", "entra", &both, document.as_object().unwrap(), false);
        assert!(
            failures.is_empty() && warnings.is_empty(),
            "{failures:?} {warnings:?}"
        );
    }

    #[tokio::test]
    async fn a_login_with_declared_rules_proves_matching_id_tokens_and_refuses_others() {
        let kit = umbel_testkit_idp::TestIdp::start().await.unwrap();
        let environment = crate::auth::fetch::AuthEnvironment {
            roots: vec![kit.ca().certificate_pem().as_bytes().to_vec()],
            ..crate::auth::fetch::AuthEnvironment::default()
        };
        let fetcher = Fetcher::new(&environment).unwrap();
        let provider = Provider::new(
            "work",
            "idp",
            kit.identity_provider().issuer(),
            vec!["RS256".into()],
            declared_only(),
            fetcher.clone(),
            &environment,
            60,
            Some("secret".into()),
        );
        let now_ms = afd::Clock::now(&afd::SYSTEM_CLOCK);
        let expected = Expected {
            nonce: "n-1",
            started_ms: now_ms - 5_000,
        };
        // First Entra rule: `acrs = ["c1"]` (no `acr` claim at all!) and `amr = ["fido", "mfa"]`.
        let passkey = kit
            .identity_provider()
            .id_token("ada", "page")
            .nonce("n-1")
            .claim("acrs", serde_json::json!(["c1"]))
            .claim("amr", serde_json::json!(["fido", "mfa"]))
            .sign();
        let proved = provider.verify(&passkey, &expected).await.unwrap();
        assert_eq!(proved.level, "declared");
        assert_eq!(proved.acr, "c1");
        assert_eq!(
            proved.evidence,
            Some(umbel_store::Evidence {
                rule: "entra-passkey".into(),
                acr_claim: "acrs".into(),
                amr: vec!["fido".into(), "mfa".into()],
            })
        );
        // Second Entra rule: `acrs = "c1"` (string form) and `amr = ["hwk", "ngcmfa", "mfa"]`.
        let whfb = kit
            .identity_provider()
            .id_token("ada", "page")
            .nonce("n-1")
            .claim("acrs", serde_json::json!("c1"))
            .claim("amr", serde_json::json!(["hwk", "ngcmfa", "mfa"]))
            .sign();
        let proved = provider.verify(&whfb, &expected).await.unwrap();
        assert_eq!(proved.level, "declared");
        assert_eq!(proved.evidence.unwrap().rule, "entra-hello");
        // Matching `acrs` with non-matching `amr` refuses with `Refusal::Amr`.
        let wrong_amr = kit
            .identity_provider()
            .id_token("ada", "page")
            .nonce("n-1")
            .claim("acrs", serde_json::json!(["c1"]))
            .claim("amr", serde_json::json!(["pwd", "mfa"]))
            .sign();
        assert_eq!(
            provider.verify(&wrong_amr, &expected).await.err(),
            Some(Refusal::Amr)
        );
        // Non-matching `acr`/`acrs` refuses with `Refusal::Acr`.
        let wrong_acr = kit
            .identity_provider()
            .id_token("ada", "page")
            .nonce("n-1")
            .claim("acr", serde_json::json!("phr"))
            .claim("amr", serde_json::json!(["mfa", "pin"]))
            .sign();
        assert_eq!(
            provider.verify(&wrong_acr, &expected).await.err(),
            Some(Refusal::Acr)
        );
        // Mode gateway refuses declared rules at return too.
        let gateway = Provider::new(
            "work",
            "idp",
            kit.identity_provider().issuer(),
            vec!["RS256".into()],
            declared_only(),
            fetcher,
            &environment,
            60,
            Some("secret".into()),
        )
        .with_phishing_resistance(true);
        assert_eq!(
            gateway.verify(&passkey, &expected).await.err(),
            Some(Refusal::Acr)
        );
    }

    #[test]
    fn auth_person_fails_on_a_missing_class_or_claim_and_warns_on_silence() {
        let document = |value: Value| value.as_object().unwrap().clone();
        let (failures, warnings) = login_findings(
            "corp",
            "idp",
            &login(),
            &document(serde_json::json!({})),
            false,
        );
        assert!(failures.is_empty());
        assert_eq!(warnings.len(), 2);
        let (failures, _) = login_findings(
            "corp",
            "idp",
            &login(),
            &document(
                serde_json::json!({ "acr_values_supported": ["other"], "claims_supported": ["acr", "amr"] }),
            ),
            false,
        );
        assert_eq!(failures.len(), 1, "{failures:?}");
        let (failures, _) = login_findings(
            "corp",
            "idp",
            &login(),
            &document(
                serde_json::json!({ "acr_values_supported": ["phr"], "claims_supported": ["acr"] }),
            ),
            false,
        );
        assert_eq!(failures.len(), 1, "{failures:?}");
        let (failures, warnings) = login_findings(
            "corp",
            "idp",
            &login(),
            &document(
                serde_json::json!({ "acr_values_supported": ["phr"], "claims_supported": ["acr", "amr"] }),
            ),
            false,
        );
        assert!(failures.is_empty() && warnings.is_empty());
    }

    #[test]
    fn a_phishable_class_fails_in_mode_gateway_and_warns_elsewhere() {
        let document = serde_json::json!({ "acr_values_supported": ["phr", "phrh", "mfa"], "claims_supported": ["acr", "amr"] });
        let document = document.as_object().unwrap();
        let mut login = login();
        login.acr_values = vec!["phr".into(), "mfa".into()];
        let (failures, warnings) = login_findings("corp", "idp", &login, document, true);
        assert_eq!(failures.len(), 1, "{failures:?}");
        assert!(failures[0].contains("mfa"), "{failures:?}");
        assert!(warnings.is_empty(), "{warnings:?}");
        let (failures, warnings) = login_findings("corp", "idp", &login, document, false);
        assert!(failures.is_empty(), "{failures:?}");
        assert_eq!(warnings.len(), 1, "{warnings:?}");
        login.acr_values = vec!["phr".into(), "phrh".into()];
        for strict in [true, false] {
            let (failures, warnings) = login_findings("corp", "idp", &login, document, strict);
            assert!(failures.is_empty() && warnings.is_empty());
        }
    }

    #[test]
    fn auth_person_accepts_mfa_only_with_phishing_resistant_classes() {
        let document = serde_json::json!({ "acr_values_supported": ["phr", "phrh", "mfa"], "claims_supported": ["acr", "amr"] });
        let document = document.as_object().unwrap();
        let mut login = login();
        login.uv_amr = vec!["mfa".into()];
        for strict in [true, false] {
            let (failures, warnings) = login_findings("corp", "idp", &login, document, strict);
            assert!(failures.is_empty() && warnings.is_empty(), "{failures:?}");
        }
        login.acr_values = vec!["phr".into(), "mfa".into()];
        let (failures, _) = login_findings("corp", "idp", &login, document, false);
        assert!(
            failures
                .iter()
                .any(|failure| failure.contains("uv_amr names `mfa`")),
            "{failures:?}"
        );
    }

    #[tokio::test]
    async fn mfa_is_user_verification_only_under_a_phishing_resistant_acr() {
        let kit = umbel_testkit_idp::TestIdp::start().await.unwrap();
        let environment = crate::auth::fetch::AuthEnvironment {
            roots: vec![kit.ca().certificate_pem().as_bytes().to_vec()],
            ..crate::auth::fetch::AuthEnvironment::default()
        };
        let fetcher = Fetcher::new(&environment).unwrap();
        // A login that open would refuse (mfa beside a phishable class): the return holds the
        // rule on its own.
        let mut login = login();
        login.acr_values = vec!["phr".into(), "urn:x:uv".into()];
        login.uv_amr = vec!["mfa".into()];
        let provider = Provider::new(
            "corp",
            "idp",
            kit.identity_provider().issuer(),
            vec!["RS256".into()],
            login,
            fetcher,
            &environment,
            60,
            Some("secret".into()),
        );
        let token = |acr: &str| {
            kit.identity_provider()
                .id_token("ada", "page")
                .nonce("n-1")
                .claim("acr", serde_json::json!(acr))
                .claim("amr", serde_json::json!(["mfa", "hwk"]))
                .sign()
        };
        let now_ms = afd::Clock::now(&afd::SYSTEM_CLOCK);
        let expected = Expected {
            nonce: "n-1",
            started_ms: now_ms - 5_000,
        };
        assert!(provider.verify(&token("phr"), &expected).await.is_ok());
        assert_eq!(
            provider.verify(&token("urn:x:uv"), &expected).await.err(),
            Some(Refusal::Amr)
        );
        assert!(Refusal::Amr.insufficient());
    }

    #[tokio::test]
    async fn in_mode_gateway_an_id_token_with_a_phishable_class_is_refused_at_return() {
        let kit = umbel_testkit_idp::TestIdp::start().await.unwrap();
        let environment = crate::auth::fetch::AuthEnvironment {
            roots: vec![kit.ca().certificate_pem().as_bytes().to_vec()],
            ..crate::auth::fetch::AuthEnvironment::default()
        };
        let fetcher = Fetcher::new(&environment).unwrap();
        // A configuration allowing a phishable class, as auth.person would refuse in mode
        // gateway: the return refuses it on its own.
        let mut login = login();
        login.acr_values = vec!["phr".into(), "mfa".into()];
        let provider = |strict: bool| {
            Provider::new(
                "corp",
                "idp",
                kit.identity_provider().issuer(),
                vec!["RS256".into()],
                login.clone(),
                fetcher.clone(),
                &environment,
                60,
                Some("secret".into()),
            )
            .with_phishing_resistance(strict)
        };
        let token = |acr: &str| {
            kit.identity_provider()
                .id_token("ada", "page")
                .nonce("n-1")
                .claim("acr", serde_json::json!(acr))
                .claim("amr", serde_json::json!(["pin"]))
                .sign()
        };
        let now_ms = afd::Clock::now(&afd::SYSTEM_CLOCK);
        let expected = Expected {
            nonce: "n-1",
            started_ms: now_ms - 5_000,
        };
        let gateway = provider(true);
        assert_eq!(
            gateway.verify(&token("mfa"), &expected).await.err(),
            Some(Refusal::Acr)
        );
        assert!(Refusal::Acr.insufficient());
        assert!(gateway.verify(&token("phr"), &expected).await.is_ok());
        // Elsewhere the configured class passes.
        assert!(
            provider(false)
                .verify(&token("mfa"), &expected)
                .await
                .is_ok()
        );
    }
}
