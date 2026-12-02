//! Token rules that need no key and no network (`spec/authorization.md`, M3 rules 2, 3 and 5 to
//! 10, M3.2 and M3.3): shared by AFD's JWT verifier and a host's introspection verifier.

use std::fmt;

use serde_json::{Map, Value};

use crate::credentials::Credentials;

use super::resource::{audience_accepts, check_https_url};
use super::{AuthConfigError, RuleCode};

/// The largest clock skew a verifier may allow, in seconds.
pub const MAX_CLOCK_SKEW_S: u64 = 300;
/// The default clock skew, in seconds.
pub const DEFAULT_CLOCK_SKEW_S: u64 = 60;
/// The default longest token lifetime (`exp - iat`), in seconds.
pub const DEFAULT_MAX_TOKEN_LIFETIME_S: u64 = 3600;
/// The default scope limit.
pub const DEFAULT_SCOPE_LIMIT: usize = 64;
/// The most Unicode code points a `jti`, `sub`, `client_id` or `acr` may hold, and the longest
/// claim profile `audience` or `scope_qualifier` in visible ASCII characters.
pub const MAX_CLAIM_CHARS: usize = 255;

/// A JWS header `typ` family admitted by a [`ClaimProfile`] (`spec/authorization.md`, M3.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum TokenType {
    /// RFC 9068 access tokens: admits `at+jwt` or `application/at+jwt` (ASCII case-insensitive).
    AtJwt,
    /// Plain JWT access tokens: admits `JWT` (ASCII case-insensitive).
    Jwt,
}

impl TokenType {
    /// The specification spelling (`"at+jwt"` or `"JWT"`).
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AtJwt => "at+jwt",
            Self::Jwt => "JWT",
        }
    }

    fn admits_header_typ(self, typ: &str) -> bool {
        match self {
            Self::AtJwt => {
                typ.eq_ignore_ascii_case("at+jwt") || typ.eq_ignore_ascii_case("application/at+jwt")
            }
            Self::Jwt => typ.eq_ignore_ascii_case("JWT"),
        }
    }
}

impl fmt::Display for TokenType {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// The claim carrying an access token's unique identifier (`spec/authorization.md`, M3.3).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum TokenIdClaim {
    /// RFC 9068 `jti` (the default).
    #[default]
    Jti,
    /// Microsoft Entra ID `uti`.
    Uti,
}

impl TokenIdClaim {
    /// The JWT claim name (`"jti"` or `"uti"`).
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Jti => "jti",
            Self::Uti => "uti",
        }
    }
}

impl fmt::Display for TokenIdClaim {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// The claim carrying the OAuth client identifier (`spec/authorization.md`, M3.3, M4 `clientId`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum ClientIdClaim {
    /// RFC 9068 `client_id` (the default).
    #[default]
    ClientId,
    /// Authorized party `azp` (v2 Entra ID and OIDC issuers).
    Azp,
    /// Legacy `appid`.
    Appid,
}

impl ClientIdClaim {
    /// The JWT claim name (`"client_id"`, `"azp"` or `"appid"`).
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ClientId => "client_id",
            Self::Azp => "azp",
            Self::Appid => "appid",
        }
    }
}

impl fmt::Display for ClientIdClaim {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A claim carrying granted scopes in a [`ClaimProfile`] (`spec/authorization.md`, M3.2 and M3.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum ScopeClaim {
    /// RFC 9068 `scope` (space-delimited string; the default).
    Scope,
    /// `scp` (space-delimited string, as Entra ID delegated tokens emit).
    Scp,
    /// `roles` (JSON array of scope token strings, as Entra ID app-only tokens emit).
    Roles,
}

impl ScopeClaim {
    /// The JWT claim name (`"scope"`, `"scp"` or `"roles"`).
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Scope => "scope",
            Self::Scp => "scp",
            Self::Roles => "roles",
        }
    }
}

impl fmt::Display for ScopeClaim {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Per-issuer JWT claim profile (`spec/authorization.md`, M3.3).
///
/// Every setting defaults to RFC 9068's standard rule: `token_types = [AtJwt]`, no explicit
/// `audience` (M3.1 against the configured resource), `token_id_claim = Jti`,
/// `client_id_claim = ClientId`, and `scope_claims = [Scope]`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaimProfile {
    token_types: Vec<TokenType>,
    audience: Option<String>,
    token_id_claim: TokenIdClaim,
    client_id_claim: ClientIdClaim,
    scope_claims: Vec<ScopeClaim>,
}

impl Default for ClaimProfile {
    fn default() -> Self {
        Self {
            token_types: vec![TokenType::AtJwt],
            audience: None,
            token_id_claim: TokenIdClaim::Jti,
            client_id_claim: ClientIdClaim::ClientId,
            scope_claims: vec![ScopeClaim::Scope],
        }
    }
}

impl ClaimProfile {
    /// The standard RFC 9068 claim profile (same as [`Self::default`]).
    pub fn new() -> Self {
        Self::default()
    }

    /// Admitted header `typ` families (M3 rule 2). Default: `[TokenType::AtJwt]`.
    ///
    /// # Errors
    /// Empty list or duplicate [`TokenType`].
    pub fn with_token_types<I>(mut self, types: I) -> Result<Self, AuthConfigError>
    where
        I: IntoIterator<Item = TokenType>,
    {
        let mut kept: Vec<TokenType> = Vec::new();
        for token_type in types {
            if kept.contains(&token_type) {
                return Err(AuthConfigError::InvalidOption(format!(
                    "[AFD] claim profile token_types lists {:?} more than once",
                    token_type.as_str()
                )));
            }
            kept.push(token_type);
        }
        if kept.is_empty() {
            return Err(AuthConfigError::InvalidOption(
                "[AFD] claim profile token_types must not be empty".to_owned(),
            ));
        }
        self.token_types = kept;
        Ok(self)
    }

    /// Exact byte-equal `aud` expected for this issuer instead of M3.1 resource URL comparison
    /// (M3 rule 6). `credentials.resource` still holds the server's configured resource.
    ///
    /// # Errors
    /// Empty, longer than 255 characters, or containing characters outside visible ASCII (`%x21-7E`).
    pub fn with_audience(mut self, audience: impl Into<String>) -> Result<Self, AuthConfigError> {
        let audience = audience.into();
        if audience.is_empty()
            || audience.len() > MAX_CLAIM_CHARS
            || !audience.bytes().all(|byte| byte.is_ascii_graphic())
        {
            return Err(AuthConfigError::InvalidOption(format!(
                "[AFD] claim profile audience {audience:?} must be 1 to {MAX_CLAIM_CHARS} visible ASCII characters"
            )));
        }
        self.audience = Some(audience);
        Ok(self)
    }

    /// Claim carrying the token id (M3 rule 7). Default: [`TokenIdClaim::Jti`].
    pub fn with_token_id_claim(mut self, claim: TokenIdClaim) -> Self {
        self.token_id_claim = claim;
        self
    }

    /// Claim carrying the client id (M3 rule 7, M4 `clientId`). Default: [`ClientIdClaim::ClientId`].
    pub fn with_client_id_claim(mut self, claim: ClientIdClaim) -> Self {
        self.client_id_claim = claim;
        self
    }

    /// Ordered set of scope claims to read and join (M3 rule 9, M3.2). Default: `[ScopeClaim::Scope]`.
    ///
    /// # Errors
    /// Empty list or duplicate [`ScopeClaim`].
    pub fn with_scope_claims<I>(mut self, claims: I) -> Result<Self, AuthConfigError>
    where
        I: IntoIterator<Item = ScopeClaim>,
    {
        let mut kept: Vec<ScopeClaim> = Vec::new();
        for claim in claims {
            if kept.contains(&claim) {
                return Err(AuthConfigError::InvalidOption(format!(
                    "[AFD] claim profile scope_claims lists {:?} more than once",
                    claim.as_str()
                )));
            }
            kept.push(claim);
        }
        if kept.is_empty() {
            return Err(AuthConfigError::InvalidOption(
                "[AFD] claim profile scope_claims must not be empty".to_owned(),
            ));
        }
        self.scope_claims = kept;
        Ok(self)
    }

    /// Admitted token types.
    pub fn token_types(&self) -> &[TokenType] {
        &self.token_types
    }

    /// Explicit byte-equal audience, when set.
    pub fn audience(&self) -> Option<&str> {
        self.audience.as_deref()
    }

    /// Token id claim.
    pub fn token_id_claim(&self) -> TokenIdClaim {
        self.token_id_claim
    }

    /// Client id claim.
    pub fn client_id_claim(&self) -> ClientIdClaim {
        self.client_id_claim
    }

    /// Ordered scope claims.
    pub fn scope_claims(&self) -> &[ScopeClaim] {
        &self.scope_claims
    }

    fn admits_typ(&self, typ: &str) -> bool {
        self.token_types
            .iter()
            .any(|allowed| allowed.admits_header_typ(typ))
    }

    fn admits_jwt(&self) -> bool {
        self.token_types.contains(&TokenType::Jwt)
    }
}

/// Validate a scope qualifier (`spec/authorization.md`, M3.2 and M3.3): 1 to 255 characters in
/// `%x21 / %x23-5B / %x5D-7E`.
pub(super) fn check_scope_qualifier(qualifier: &str) -> Result<(), AuthConfigError> {
    if !crate::credentials::is_scope_token(qualifier) || qualifier.len() > MAX_CLAIM_CHARS {
        return Err(AuthConfigError::InvalidScope(format!(
            "[AFD] scope qualifier {qualifier:?} must be 1 to {MAX_CLAIM_CHARS} OAuth scope token characters"
        )));
    }
    Ok(())
}

/// The rules a verified token's claims must pass (`spec/authorization.md`, M3 rules 6 to 10):
/// the resource (the default audience accepted), the clock skew, the longest lifetime, the scope
/// prefix, optional scope qualifier and limit, and whether bound tokens are required.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenRules {
    resource: String,
    clock_skew_s: u64,
    max_token_lifetime_s: u64,
    scope_prefix: Option<String>,
    scope_qualifier: Option<String>,
    scope_limit: usize,
    require_bound_tokens: bool,
}

impl TokenRules {
    /// The rules for tokens whose audience is `resource`, with the defaults: 60 seconds of skew,
    /// a lifetime of at most 3600 seconds, no scope prefix, no scope qualifier, at most 64 scopes,
    /// and unbound tokens accepted.
    ///
    /// # Errors
    /// `resource` is not an absolute `https` URL without user information, query or fragment.
    pub fn new(resource: impl Into<String>) -> Result<Self, AuthConfigError> {
        let resource = resource.into();
        check_https_url("resource", &resource).map_err(AuthConfigError::InvalidUrl)?;
        Ok(Self {
            resource,
            clock_skew_s: DEFAULT_CLOCK_SKEW_S,
            max_token_lifetime_s: DEFAULT_MAX_TOKEN_LIFETIME_S,
            scope_prefix: None,
            scope_qualifier: None,
            scope_limit: DEFAULT_SCOPE_LIMIT,
            require_bound_tokens: false,
        })
    }

    /// The clock skew allowed on `exp`, `iat` and `nbf`, in seconds.
    ///
    /// # Errors
    /// More than [`MAX_CLOCK_SKEW_S`].
    pub fn with_clock_skew_s(mut self, seconds: u64) -> Result<Self, AuthConfigError> {
        if seconds > MAX_CLOCK_SKEW_S {
            return Err(AuthConfigError::InvalidOption(format!(
                "[AFD] a clock skew of {seconds} seconds is more than the {MAX_CLOCK_SKEW_S} allowed"
            )));
        }
        self.clock_skew_s = seconds;
        Ok(self)
    }

    /// The longest `exp - iat` accepted, in seconds.
    ///
    /// # Errors
    /// Zero.
    pub fn with_max_token_lifetime_s(mut self, seconds: u64) -> Result<Self, AuthConfigError> {
        if seconds == 0 {
            return Err(AuthConfigError::InvalidOption(
                "[AFD] the maximum token lifetime must be at least 1 second".to_owned(),
            ));
        }
        self.max_token_lifetime_s = seconds;
        Ok(self)
    }

    /// Count only scopes starting with `<prefix>:` against the limit.
    ///
    /// # Errors
    /// `prefix` is not a scope token.
    pub fn with_scope_prefix(mut self, prefix: impl Into<String>) -> Result<Self, AuthConfigError> {
        let prefix = prefix.into();
        if !crate::credentials::is_scope_token(&prefix) {
            return Err(AuthConfigError::InvalidScope(format!(
                "[AFD] scope prefix {prefix:?} is not an OAuth scope token"
            )));
        }
        self.scope_prefix = Some(prefix);
        Ok(self)
    }

    /// Strip `qualifier` from the start of each scope token during verification before
    /// deduplication and counting (`spec/authorization.md`, M3.2). A token equal to `qualifier`
    /// alone is dropped; bare tokens stay unchanged.
    ///
    /// # Errors
    /// `qualifier` is empty, longer than 255 characters, or not an OAuth scope token.
    pub fn with_scope_qualifier(
        mut self,
        qualifier: impl Into<String>,
    ) -> Result<Self, AuthConfigError> {
        let qualifier = qualifier.into();
        check_scope_qualifier(&qualifier)?;
        self.scope_qualifier = Some(qualifier);
        Ok(self)
    }

    /// The most scopes a token may hold (under the prefix, when one is set).
    ///
    /// # Errors
    /// Zero.
    pub fn with_scope_limit(mut self, limit: usize) -> Result<Self, AuthConfigError> {
        if limit == 0 {
            return Err(AuthConfigError::InvalidOption(
                "[AFD] the scope limit must be at least 1".to_owned(),
            ));
        }
        self.scope_limit = limit;
        Ok(self)
    }

    /// Refuse every token that is not bound to the TLS client certificate (`cnf["x5t#S256"]`).
    pub fn with_require_bound_tokens(mut self, required: bool) -> Self {
        self.require_bound_tokens = required;
        self
    }

    /// The resource: the default audience accepted, and the credentials' `resource`.
    pub fn resource(&self) -> &str {
        &self.resource
    }

    /// The clock skew, in seconds.
    pub fn clock_skew_s(&self) -> u64 {
        self.clock_skew_s
    }

    /// The longest lifetime, in seconds.
    pub fn max_token_lifetime_s(&self) -> u64 {
        self.max_token_lifetime_s
    }

    /// The scope prefix.
    pub fn scope_prefix(&self) -> Option<&str> {
        self.scope_prefix.as_deref()
    }

    /// The scope qualifier.
    pub fn scope_qualifier(&self) -> Option<&str> {
        self.scope_qualifier.as_deref()
    }

    /// The scope limit.
    pub fn scope_limit(&self) -> usize {
        self.scope_limit
    }

    /// Whether bound tokens are required.
    pub fn require_bound_tokens(&self) -> bool {
        self.require_bound_tokens
    }
}

/// Push one validated scope token into `scopes`, stripping `qualifier` when set, dropping a token
/// equal to `qualifier` alone, and deduplicating while keeping its first place.
fn push_scope_token(scopes: &mut Vec<String>, token: &str, qualifier: Option<&str>) {
    let bare = match qualifier {
        Some(qualifier) => match token.strip_prefix(qualifier) {
            Some("") => return,
            Some(rest) => rest,
            None => token,
        },
        None => token,
    };
    if !scopes.iter().any(|kept| kept == bare) {
        scopes.push(bare.to_owned());
    }
}

fn read_string_scope_claim(
    value: Option<&Value>,
    qualifier: Option<&str>,
    scopes: &mut Vec<String>,
) -> Result<(), RuleCode> {
    let text = match value {
        None => return Ok(()),
        Some(Value::String(text)) => text,
        Some(_) => return Err(RuleCode::ScopeMalformed),
    };
    if text.is_empty() {
        return Ok(());
    }
    for token in text.split(' ') {
        if !crate::credentials::is_scope_token(token) {
            return Err(RuleCode::ScopeMalformed);
        }
        push_scope_token(scopes, token, qualifier);
    }
    Ok(())
}

fn read_roles_scope_claim(
    value: Option<&Value>,
    qualifier: Option<&str>,
    scopes: &mut Vec<String>,
) -> Result<(), RuleCode> {
    let items = match value {
        None => return Ok(()),
        Some(Value::Array(items)) => items,
        Some(_) => return Err(RuleCode::ScopeMalformed),
    };
    for item in items {
        let Some(token) = item.as_str() else {
            return Err(RuleCode::ScopeMalformed);
        };
        if !crate::credentials::is_scope_token(token) {
            return Err(RuleCode::ScopeMalformed);
        }
        push_scope_token(scopes, token, qualifier);
    }
    Ok(())
}

fn check_scope_limit(
    scopes: &[String],
    prefix: Option<&str>,
    limit: usize,
) -> Result<(), RuleCode> {
    let counted = match prefix {
        None => scopes.len(),
        Some(prefix) => scopes
            .iter()
            .filter(|scope| {
                scope
                    .strip_prefix(prefix)
                    .is_some_and(|rest| rest.starts_with(':'))
            })
            .count(),
    };
    if counted > limit {
        return Err(RuleCode::ScopesTooMany);
    }
    Ok(())
}

/// Parse a `scope` claim (`spec/authorization.md`, M3.2; absent: `None`): scope tokens separated
/// by single spaces, each kept once at its first place. An empty string or no claim grants no
/// scope. Only scopes starting with `<prefix>:` count against `limit` when a prefix is given.
///
/// # Errors
/// [`RuleCode::ScopeMalformed`] for a claim that is not a string, leading, trailing or repeated
/// spaces, or a forbidden character; [`RuleCode::ScopesTooMany`] over the limit.
pub fn parse_scope_claim(
    scope: Option<&Value>,
    prefix: Option<&str>,
    limit: usize,
) -> Result<Vec<String>, RuleCode> {
    parse_scope_claim_with_qualifier(scope, prefix, None, limit)
}

/// Parse a `scope` claim (`spec/authorization.md`, M3.2) with an optional `qualifier` stripped
/// from each matching token before deduplication and counting. A token equal to `qualifier` alone
/// is dropped; bare tokens stay unchanged.
///
/// # Errors
/// [`RuleCode::ScopeMalformed`] for a claim that is not a string, leading, trailing or repeated
/// spaces, or a forbidden character; [`RuleCode::ScopesTooMany`] over the limit.
pub fn parse_scope_claim_with_qualifier(
    scope: Option<&Value>,
    prefix: Option<&str>,
    qualifier: Option<&str>,
    limit: usize,
) -> Result<Vec<String>, RuleCode> {
    let mut scopes: Vec<String> = Vec::new();
    read_string_scope_claim(scope, qualifier, &mut scopes)?;
    check_scope_limit(&scopes, prefix, limit)?;
    Ok(scopes)
}

/// Parse every scope claim listed in `profile.scope_claims()` in profile order, strip
/// `rules.scope_qualifier()`, deduplicate keeping first place, and enforce `rules.scope_prefix()`
/// and `rules.scope_limit()`.
fn parse_scope_claims(
    claims: &Map<String, Value>,
    profile: &ClaimProfile,
    rules: &TokenRules,
) -> Result<Vec<String>, RuleCode> {
    let mut scopes: Vec<String> = Vec::new();
    let qualifier = rules.scope_qualifier.as_deref();
    for claim in &profile.scope_claims {
        match claim {
            ScopeClaim::Scope | ScopeClaim::Scp => {
                read_string_scope_claim(claims.get(claim.as_str()), qualifier, &mut scopes)?;
            }
            ScopeClaim::Roles => {
                read_roles_scope_claim(claims.get(claim.as_str()), qualifier, &mut scopes)?;
            }
        }
    }
    check_scope_limit(&scopes, rules.scope_prefix.as_deref(), rules.scope_limit)?;
    Ok(scopes)
}

/// Rule 2 on a decoded JWS header (`spec/authorization.md`, M3) under the default [`ClaimProfile`]:
/// `typ`, then `alg`, `kid`, `crit` and the key references, the first broken rule refusing.
/// `none` and every `HS*` algorithm are refused whatever the list says.
///
/// # Errors
/// [`RuleCode::Typ`], [`RuleCode::Alg`], [`RuleCode::Kid`], [`RuleCode::Crit`] or
/// [`RuleCode::KeyReference`].
pub fn check_jws_header(header: &Value, algorithms: &[&str]) -> Result<(), RuleCode> {
    check_jws_header_for(header, algorithms, &ClaimProfile::default())
}

/// Rule 2 on a decoded JWS header (`spec/authorization.md`, M3 and M3.3) under `profile`, against
/// the issuer's algorithm list: `typ`, then `alg`, `kid`, `crit` and the key references, the first
/// broken rule refusing. `none` and every `HS*` algorithm are refused whatever the list says.
///
/// # Errors
/// [`RuleCode::Typ`], [`RuleCode::Alg`], [`RuleCode::Kid`], [`RuleCode::Crit`] or
/// [`RuleCode::KeyReference`].
pub fn check_jws_header_for(
    header: &Value,
    algorithms: &[&str],
    profile: &ClaimProfile,
) -> Result<(), RuleCode> {
    let Some(header) = header.as_object() else {
        return Err(RuleCode::Typ);
    };
    let typ_ok = header
        .get("typ")
        .and_then(Value::as_str)
        .is_some_and(|typ| profile.admits_typ(typ));
    if !typ_ok {
        return Err(RuleCode::Typ);
    }
    let alg_ok = header
        .get("alg")
        .and_then(Value::as_str)
        .is_some_and(|alg| alg != "none" && !alg.starts_with("HS") && algorithms.contains(&alg));
    if !alg_ok {
        return Err(RuleCode::Alg);
    }
    if !header
        .get("kid")
        .and_then(Value::as_str)
        .is_some_and(|kid| !kid.is_empty())
    {
        return Err(RuleCode::Kid);
    }
    if header.contains_key("crit") {
        return Err(RuleCode::Crit);
    }
    if ["jku", "x5u", "x5c", "jwk"]
        .iter()
        .any(|member| header.contains_key(*member))
    {
        return Err(RuleCode::KeyReference);
    }
    Ok(())
}

/// Rule 3 on a header that passed rule 2 and the issuer's key with its `kid` (`None` for none):
/// the key's `kid` is the header's; its `kty` is the `alg`'s family (`RSA` for `RS*` and `PS*`;
/// `EC` with the `alg`'s curve for `ES*`; `OKP` with `Ed25519` or `Ed448` for `EdDSA`); its
/// `alg`, when present, is the header's; its `use`, when present, is `sig`; its `key_ops`, when
/// present, contain `verify`.
///
/// # Errors
/// [`RuleCode::Key`].
pub fn check_key_fit(header: &Value, key: Option<&Value>) -> Result<(), RuleCode> {
    let refuse = Err(RuleCode::Key);
    let (Some(alg), Some(kid)) = (
        header.get("alg").and_then(Value::as_str),
        header.get("kid").and_then(Value::as_str),
    ) else {
        return refuse;
    };
    let Some(key) = key.and_then(Value::as_object) else {
        return refuse;
    };
    if key.get("kid").and_then(Value::as_str) != Some(kid) {
        return refuse;
    }
    let kty = key.get("kty").and_then(Value::as_str);
    let crv = key.get("crv").and_then(Value::as_str);
    let fits = match alg {
        "RS256" | "RS384" | "RS512" | "PS256" | "PS384" | "PS512" => kty == Some("RSA"),
        "ES256" => kty == Some("EC") && crv == Some("P-256"),
        "ES384" => kty == Some("EC") && crv == Some("P-384"),
        "ES512" => kty == Some("EC") && crv == Some("P-521"),
        "EdDSA" => kty == Some("OKP") && matches!(crv, Some("Ed25519" | "Ed448")),
        _ => false,
    };
    if !fits {
        return refuse;
    }
    if key
        .get("alg")
        .is_some_and(|key_alg| key_alg.as_str() != Some(alg))
    {
        return refuse;
    }
    if key
        .get("use")
        .is_some_and(|usage| usage.as_str() != Some("sig"))
    {
        return refuse;
    }
    if let Some(ops) = key.get("key_ops") {
        let verifies = ops
            .as_array()
            .is_some_and(|ops| ops.iter().any(|op| op.as_str() == Some("verify")));
        if !verifies {
            return refuse;
        }
    }
    Ok(())
}

/// A string claim of rule 7: non-empty, at most [`MAX_CLAIM_CHARS`] code points, no control
/// character (general category `Cc`).
fn claim_text(value: &Value) -> Option<&str> {
    let text = value.as_str()?;
    (!text.is_empty()
        && text.chars().count() <= MAX_CLAIM_CHARS
        && !text.chars().any(char::is_control))
    .then_some(text)
}

/// Seconds since the epoch, rounded down, of a time claim already checked to be a number.
fn whole_seconds(seconds: f64) -> i64 {
    // `as` saturates; rule 8 has bounded every time that reaches here.
    seconds.floor() as i64
}

/// Exact byte-equal `aud` check for a claim profile with an explicit audience (M3 rule 6).
fn profile_audience_accepts(aud: Option<&Value>, expected: &str) -> bool {
    match aud {
        Some(Value::String(audience)) => audience == expected,
        Some(Value::Array(audiences)) => match audiences.as_slice() {
            [Value::String(audience)] => audience == expected,
            _ => false,
        },
        _ => false,
    }
}

/// Rules 5 to 10 on a token's claims after its signature (or on an introspection response) under
/// the default [`ClaimProfile`], at `now` (seconds since the epoch), for `issuer` (its exact
/// configured string) under `rules`. `certificate` is the SHA-256 thumbprint (unpadded base64url)
/// of the request's TLS client certificate, `None` for none.
///
/// Rule 10 also refuses a `cnf` that is not an object, and one holding a confirmation method
/// other than `x5t#S256` (`jkt` is `dpop-unsupported`, anything else `binding`), since AFD can
/// prove neither.
///
/// # Errors
/// The first broken rule's code: [`RuleCode::Issuer`], [`RuleCode::Audience`],
/// [`RuleCode::Claims`], [`RuleCode::Expired`], [`RuleCode::NotYetValid`],
/// [`RuleCode::Lifetime`], [`RuleCode::ScopeMalformed`], [`RuleCode::ScopesTooMany`],
/// [`RuleCode::DpopUnsupported`] or [`RuleCode::Binding`].
pub fn check_claims(
    claims: &Map<String, Value>,
    issuer: &str,
    rules: &TokenRules,
    now: i64,
    certificate: Option<&str>,
) -> Result<Credentials, RuleCode> {
    check_claims_for(
        claims,
        issuer,
        rules,
        &ClaimProfile::default(),
        now,
        certificate,
    )
}

/// Rules 5 to 10 on a token's claims after its signature under `profile` (`spec/authorization.md`,
/// M3 and M3.3), at `now` (seconds since the epoch), for `issuer` (its exact configured string)
/// under `rules`. `certificate` is the SHA-256 thumbprint (unpadded base64url) of the request's
/// TLS client certificate, `None` for none.
///
/// When `profile` sets an explicit `audience`, rule 6 checks `aud` byte-equally while
/// `credentials.resource` remains `rules.resource()`. When `profile` admits [`TokenType::Jwt`],
/// rule 7 also requires at least one configured scope claim to be present and refuses `nonce`,
/// `at_hash` and `c_hash`.
///
/// # Errors
/// The first broken rule's code: [`RuleCode::Issuer`], [`RuleCode::Audience`],
/// [`RuleCode::Claims`], [`RuleCode::Expired`], [`RuleCode::NotYetValid`],
/// [`RuleCode::Lifetime`], [`RuleCode::ScopeMalformed`], [`RuleCode::ScopesTooMany`],
/// [`RuleCode::DpopUnsupported`] or [`RuleCode::Binding`].
pub fn check_claims_for(
    claims: &Map<String, Value>,
    issuer: &str,
    rules: &TokenRules,
    profile: &ClaimProfile,
    now: i64,
    certificate: Option<&str>,
) -> Result<Credentials, RuleCode> {
    // 5. Issuer.
    if claims.get("iss").and_then(Value::as_str) != Some(issuer) {
        return Err(RuleCode::Issuer);
    }
    // 6. Audience.
    let aud_ok = match profile.audience() {
        Some(expected) => profile_audience_accepts(claims.get("aud"), expected),
        None => audience_accepts(claims.get("aud"), &rules.resource),
    };
    if !aud_ok {
        return Err(RuleCode::Audience);
    }
    // 7. Required claims.
    let number = |name: &str| claims.get(name).map(Value::as_f64);
    let (Some(Some(exp)), Some(Some(iat))) = (number("exp"), number("iat")) else {
        return Err(RuleCode::Claims);
    };
    let text = |name: &str| claims.get(name).and_then(claim_text);
    let (Some(_), Some(subject), Some(client_id)) = (
        text(profile.token_id_claim().as_str()),
        text("sub"),
        text(profile.client_id_claim().as_str()),
    ) else {
        return Err(RuleCode::Claims);
    };
    let nbf = match number("nbf") {
        None => None,
        Some(Some(nbf)) => Some(nbf),
        Some(None) => return Err(RuleCode::Claims),
    };
    let auth_time = match number("auth_time") {
        None => None,
        Some(Some(auth_time)) => Some(auth_time),
        Some(None) => return Err(RuleCode::Claims),
    };
    let acr = match claims.get("acr") {
        None => None,
        Some(value) => Some(claim_text(value).ok_or(RuleCode::Claims)?),
    };
    if profile.admits_jwt() {
        let has_scope_claim = profile
            .scope_claims()
            .iter()
            .any(|claim| claims.contains_key(claim.as_str()));
        if !has_scope_claim {
            return Err(RuleCode::Claims);
        }
        if ["nonce", "at_hash", "c_hash"]
            .iter()
            .any(|claim| claims.contains_key(*claim))
        {
            return Err(RuleCode::Claims);
        }
    }
    // 8. Time.
    let now = now as f64;
    let skew = rules.clock_skew_s as f64;
    if now >= exp + skew {
        return Err(RuleCode::Expired);
    }
    if iat > now + skew || nbf.is_some_and(|nbf| nbf > now + skew) {
        return Err(RuleCode::NotYetValid);
    }
    // A token that expires before it was issued has no lifetime at all.
    if exp < iat || exp - iat > rules.max_token_lifetime_s as f64 {
        return Err(RuleCode::Lifetime);
    }
    // 9. Scopes.
    let scopes = parse_scope_claims(claims, profile, rules)?;
    // 10. Binding.
    let thumbprint = match claims.get("cnf") {
        None => None,
        Some(Value::Object(cnf)) => {
            if cnf.contains_key("jkt") {
                return Err(RuleCode::DpopUnsupported);
            }
            if cnf.keys().any(|method| method != "x5t#S256") {
                return Err(RuleCode::Binding);
            }
            match cnf.get("x5t#S256") {
                None => None,
                Some(Value::String(bound)) if certificate == Some(bound.as_str()) => {
                    Some(bound.clone())
                }
                Some(_) => return Err(RuleCode::Binding),
            }
        }
        Some(_) => return Err(RuleCode::Binding),
    };
    if thumbprint.is_none() && rules.require_bound_tokens {
        return Err(RuleCode::Binding);
    }
    let mut credentials = Credentials::new(
        issuer,
        subject,
        client_id,
        rules.resource.clone(),
        whole_seconds(iat),
        whole_seconds(exp),
    )
    .with_scopes(scopes);
    if let Some(auth_time) = auth_time {
        credentials = credentials.with_auth_time(whole_seconds(auth_time));
    }
    if let Some(acr) = acr {
        credentials = credentials.with_acr(acr);
    }
    if let Some(thumbprint) = thumbprint {
        credentials = credentials.with_certificate_thumbprint(thumbprint);
    }
    Ok(credentials)
}

/// An RFC 7662 introspection response for the one issuer configured for introspection
/// (`spec/authorization.md`, M3, "Introspection"): `active` must be `true`, and `exp`, `iat`,
/// `iss`, `aud`, `sub` and `client_id` must be present; rules 5 to 10 ([`check_claims`]) then
/// apply to it, `jti` among rule 7's claims. A host's introspection [`TokenVerifier`] calls this
/// on the endpoint's answer.
///
/// [`TokenVerifier`]: super::TokenVerifier
///
/// # Errors
/// [`RuleCode::Inactive`] when the response does not say `active: true`, [`RuleCode::Claims`]
/// for a required field missing, then [`check_claims`]'s codes.
pub fn check_introspection(
    response: &Value,
    issuer: &str,
    rules: &TokenRules,
    now: i64,
    certificate: Option<&str>,
) -> Result<Credentials, RuleCode> {
    let Some(response) = response.as_object() else {
        return Err(RuleCode::Inactive);
    };
    if response.get("active") != Some(&Value::Bool(true)) {
        return Err(RuleCode::Inactive);
    }
    if ["exp", "iat", "iss", "aud", "sub", "client_id"]
        .iter()
        .any(|field| !response.contains_key(*field))
    {
        return Err(RuleCode::Claims);
    }
    check_claims(response, issuer, rules, now, certificate)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn rules() -> TokenRules {
        TokenRules::new("https://todo.example.com/mcp").unwrap()
    }

    fn claims() -> Map<String, Value> {
        json!({
            "active": true,
            "iss": "https://auth.example.com",
            "aud": "https://todo.example.com/mcp",
            "sub": "user-1",
            "client_id": "todo-agent",
            "jti": "j-1",
            "iat": 1000,
            "exp": 2000,
        })
        .as_object()
        .unwrap()
        .clone()
    }

    #[test]
    fn introspection_needs_active_and_its_fields() {
        let issuer = "https://auth.example.com";
        let ok = check_introspection(&Value::Object(claims()), issuer, &rules(), 1500, None);
        assert_eq!(ok.unwrap().subject, "user-1");
        let mut inactive = claims();
        inactive.insert("active".into(), json!("true"));
        assert_eq!(
            check_introspection(&Value::Object(inactive), issuer, &rules(), 1500, None),
            Err(RuleCode::Inactive)
        );
        let mut no_iss = claims();
        no_iss.remove("iss");
        assert_eq!(
            check_introspection(&Value::Object(no_iss), issuer, &rules(), 1500, None),
            Err(RuleCode::Claims)
        );
        let mut no_jti = claims();
        no_jti.remove("jti");
        assert_eq!(
            check_introspection(&Value::Object(no_jti), issuer, &rules(), 1500, None),
            Err(RuleCode::Claims)
        );
        assert_eq!(
            check_introspection(&json!([]), issuer, &rules(), 1500, None),
            Err(RuleCode::Inactive)
        );
    }

    #[test]
    fn other_confirmation_methods_are_refused() {
        let issuer = "https://auth.example.com";
        let mut cnf = claims();
        cnf.insert("cnf".into(), json!({ "jwk": { "kty": "EC" } }));
        assert_eq!(
            check_claims(&cnf, issuer, &rules(), 1500, Some("x")),
            Err(RuleCode::Binding)
        );
        cnf.insert("cnf".into(), json!("x"));
        assert_eq!(
            check_claims(&cnf, issuer, &rules(), 1500, Some("x")),
            Err(RuleCode::Binding)
        );
        cnf.insert("cnf".into(), json!({}));
        assert!(check_claims(&cnf, issuer, &rules(), 1500, None).is_ok());
    }

    #[test]
    fn rules_are_bounded() {
        assert!(rules().with_clock_skew_s(301).is_err());
        assert!(rules().with_clock_skew_s(300).is_ok());
        assert!(rules().with_max_token_lifetime_s(0).is_err());
        assert!(rules().with_scope_limit(0).is_err());
        assert!(rules().with_scope_prefix("a b").is_err());
        assert!(TokenRules::new("http://todo.example.com/mcp").is_err());
    }
}
