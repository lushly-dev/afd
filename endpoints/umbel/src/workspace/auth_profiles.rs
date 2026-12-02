//! What configuration version 9 adds (the auth profiles specification, sections 3.1, 5 and 6.1;
//! D236): an issuer's `preset` and claim profile, a person login's `scopes`,
//! `claims_supported_check` and declared `assurance` rules, and `[auth] scope_qualifier`. Split
//! from `hosted.rs`, which reads the rest of `[auth]` and calls in here.

use std::collections::BTreeMap;

use toml::{Table, Value};

use super::config::{ConfigFile, Reader};
use super::error::WorkspaceError;
use super::hosted::*;
use crate::auth::presets::{Preset, PresetRules};
use crate::auth::{
    DEFAULT_ALGORITHMS, DEFAULT_PERSON_MAX_AGE_S, MAX_PERSON_MAX_AGE_S, SIGNING_ALGORITHMS,
};

/// `[auth]`'s key from configuration version 9 (the auth profiles specification, 3.1; D236).
pub(super) const AUTH_KEYS_V9: &[&str] = &["scope_qualifier"];
/// A person login's keys from configuration version 9 (the auth profiles specification, 5).
pub(super) const PERSON_KEYS_V9: &[&str] = &["scopes", "claims_supported_check", "assurance"];
/// An issuer's keys from configuration version 9 (the auth profiles specification, 3.1): the
/// preset and the five claim profile keys.
pub(super) const ISSUER_KEYS_V9: &[&str] = &[
    "preset",
    "audience",
    "token_types",
    "token_id_claim",
    "client_id_claim",
    "scope_claims",
];
/// The claim profile's keys, which only an issuer of JWT access tokens takes (3.2).
const PROFILE_KEYS: &[&str] = &[
    "audience",
    "token_types",
    "token_id_claim",
    "client_id_claim",
    "scope_claims",
];
/// A declared assurance rule's keys (6.1).
pub(super) const ASSURANCE_RULE_KEYS: &[&str] =
    &["name", "acr_claim", "acr_values", "amr_all", "amr_any"];
/// The most declared assurance rules a login holds, and the most values each list of one holds.
const MAX_ASSURANCE_RULES: usize = 8;
/// The most scopes a person login asks for.
const MAX_PERSON_SCOPES: usize = 8;
/// The longest `audience` and `scope_qualifier` (2.1, 2.2).
const MAX_PROFILE_TEXT: usize = 255;
/// The longest class of a declared rule, and the longest `amr` method one names.
const MAX_RULE_ACR_CHARS: usize = 64;
const MAX_RULE_AMR_CHARS: usize = 32;

/// A closed set of configuration spellings, read by [`one_of`] and [`set_of`].
trait Spelling: Copy + PartialEq + 'static {
    /// Every value, in the order the specification lists them.
    const ALL: &'static [Self];
    /// The configuration spelling.
    fn spelling(self) -> &'static str;
    /// The value spelled `text`, if any.
    fn spelled(text: &str) -> Option<Self> {
        Self::ALL
            .iter()
            .copied()
            .find(|value| value.spelling() == text)
    }
    /// `"a"`, `"b"` or `"c"`, for a message.
    fn listed() -> String {
        let quoted: Vec<String> = Self::ALL
            .iter()
            .map(|value| format!("\"{}\"", value.spelling()))
            .collect();
        match quoted.split_last() {
            Some((last, rest)) if !rest.is_empty() => format!("{} or {last}", rest.join(", ")),
            _ => quoted.concat(),
        }
    }
}

macro_rules! spelling {
    ($name:ident { $($variant:ident => $text:literal),+ $(,)? }) => {
        impl $name {
            /// Every value, in the order the specification lists them.
            pub const ALL: &'static [Self] = &[$(Self::$variant),+];

            /// The configuration spelling.
            pub fn as_str(self) -> &'static str {
                match self {
                    $(Self::$variant => $text),+
                }
            }

            /// The value spelled `text`, if any.
            pub fn parse(text: &str) -> Option<Self> {
                <Self as Spelling>::spelled(text)
            }
        }

        impl Spelling for $name {
            const ALL: &'static [Self] = $name::ALL;
            fn spelling(self) -> &'static str {
                self.as_str()
            }
        }
    };
}

/// A token type an issuer's claim profile admits (the auth profiles specification, 2.1): `at+jwt`
/// admits a header `typ` of `at+jwt` or `application/at+jwt`, `JWT` admits `JWT`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TokenType {
    /// RFC 9068's access token type (the default).
    AtJwt,
    /// A plain JWT, as Microsoft Entra ID types its access tokens.
    Jwt,
}
spelling!(TokenType { AtJwt => "at+jwt", Jwt => "JWT" });

/// The claim an issuer's tokens carry their id in (2.1).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum TokenIdClaim {
    /// RFC 7519's `jti` (the default).
    #[default]
    Jti,
    /// Entra's `uti`.
    Uti,
}
spelling!(TokenIdClaim { Jti => "jti", Uti => "uti" });

/// The claim an issuer's tokens name their client in (2.1).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum ClientIdClaim {
    /// RFC 9068's `client_id` (the default).
    #[default]
    ClientId,
    /// OpenID Connect's `azp`, as Entra's version 2 tokens carry it.
    Azp,
    /// Entra's version 1 `appid`.
    Appid,
}
spelling!(ClientIdClaim { ClientId => "client_id", Azp => "azp", Appid => "appid" });

/// A claim an issuer's tokens carry scopes in (2.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ScopeClaim {
    /// RFC 9068's space-separated `scope` (the default).
    Scope,
    /// Entra's space-separated `scp`.
    Scp,
    /// An array of strings, as Entra's app roles.
    Roles,
}
spelling!(ScopeClaim { Scope => "scope", Scp => "scp", Roles => "roles" });

/// An issuer's claim profile (the auth profiles specification, 2.1 and 3.1): how its JWT access
/// tokens are read. The defaults are RFC 9068's rules, which every issuer had before
/// configuration version 9. Step U1 parses and checks it; nothing reads it yet: the verifier
/// keeps the defaults, so a token only another profile admits is refused (step U2 builds AFD's
/// `ClaimProfile` from it).
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct ClaimProfileConfig {
    /// The header `typ` values admitted; never empty.
    pub token_types: Vec<TokenType>,
    /// The `aud` a token must carry, byte for byte; `None` compares `aud` with the resource
    /// (`http.public_url`) by M3.1.
    pub audience: Option<String>,
    /// The token id claim.
    pub token_id_claim: TokenIdClaim,
    /// The client id claim.
    pub client_id_claim: ClientIdClaim,
    /// The scope claims, read in this order; never empty.
    pub scope_claims: Vec<ScopeClaim>,
}

impl Default for ClaimProfileConfig {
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

impl ClaimProfileConfig {
    /// Whether its token types admit `JWT`, the type an OpenID Connect ID token has too.
    pub fn admits_jwt(&self) -> bool {
        self.token_types.contains(&TokenType::Jwt)
    }
}

/// A person login's `claims_supported_check` (the auth profiles specification, 5).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum ClaimsSupportedCheck {
    /// A provider whose `claims_supported` lacks a claim the rules read fails `auth.person`
    /// (the default, and the rule before configuration version 9).
    #[default]
    Fail,
    /// It warns: the deployer says the ID tokens carry the claims anyway.
    Warn,
}
spelling!(ClaimsSupportedCheck { Fail => "fail", Warn => "warn" });

/// The ID token claim a declared assurance rule reads its class from (6.1).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum AcrClaim {
    /// OpenID Connect's `acr`, a string (the default).
    #[default]
    Acr,
    /// Entra's `acrs`, a string or an array of strings.
    Acrs,
}
spelling!(AcrClaim { Acr => "acr", Acrs => "acrs" });

/// A declared assurance rule (the auth profiles specification, 6.1; D185): the deployer's own
/// account of which login evidence proves a person. A login it proves has the level `declared`.
/// Step U1 parses and checks it; the person page does not apply it before step U3, and a login
/// with no standard rule fails `auth.person` until then, so nothing is admitted by it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct AssuranceRule {
    /// Its name, `^[a-z][a-z0-9-]{0,31}$`, unique in the login, never `standard`.
    pub name: String,
    /// The claim its classes are read from.
    pub acr_claim: AcrClaim,
    /// One to eight classes, one of which the claim must name.
    pub acr_values: Vec<String>,
    /// Methods `amr` must hold every one of.
    pub amr_all: Vec<String>,
    /// Methods `amr` must hold one of, when not empty.
    pub amr_any: Vec<String>,
}

impl ConfigFile {
    /// `auth.scope_qualifier` (the auth profiles specification, 2.2 and 3.2): the file's, or,
    /// when an issuer whose access tokens are accepted (introspected or not) has the `entra` preset,
    /// `http.public_url` followed by `/` (7.2). Returns it and the keys a preset filled.
    pub(super) fn scope_qualifier(
        &self,
        reader: &Reader<'_>,
        issuers: &[IssuerConfig],
        scope_prefix: &str,
        v9: bool,
    ) -> Result<(Option<String>, Vec<String>), WorkspaceError> {
        let key = "auth.scope_qualifier";
        if !v9 {
            return Ok((None, Vec::new()));
        }
        if let Some(qualifier) = reader.string("scope_qualifier")? {
            check_scope_qualifier(&qualifier, scope_prefix)
                .map_err(|p| WorkspaceError::config_invalid(key, p))?;
            return Ok((Some(qualifier), Vec::new()));
        }
        let qualifies = issuers.iter().any(|issuer| {
            issuer.access_tokens
                && issuer
                    .preset
                    .is_some_and(|preset| preset.defaults().qualifies_scopes)
        });
        if !qualifies {
            return Ok((None, Vec::new()));
        }
        // `http.public_url` is checked with `[http]`; one that is missing or not an https URL is
        // refused there (it is required in a hosted mode), so no qualifier is made from it here.
        let public_url = self
            .section("http")?
            .and_then(|http| http.get("public_url"))
            .and_then(Value::as_str)
            .filter(|url| split_https_url(url).is_ok());
        let Some(public_url) = public_url else {
            return Ok((None, Vec::new()));
        };
        let qualifier = format!("{public_url}/");
        check_scope_qualifier(&qualifier, scope_prefix).map_err(|p| {
            WorkspaceError::config_invalid(
                key,
                format!(
                    "is not set, and the entra preset's default, http.public_url followed by /, {p}; set auth.scope_qualifier"
                ),
            )
        })?;
        Ok((Some(qualifier), vec![key.to_owned()]))
    }
}

/// Each issuer's `preset` (the auth profiles specification, 7.1), read before the namespaces and
/// issuers so it can fill both: a person login takes its issuer's preset. Version 9 only.
pub(super) fn issuer_presets(
    auth: &Table,
    v9: bool,
) -> Result<BTreeMap<String, Preset>, WorkspaceError> {
    let mut presets = BTreeMap::new();
    let Some(Value::Table(entries)) = auth.get("issuers").filter(|_| v9) else {
        return Ok(presets);
    };
    for (alias, entry) in entries {
        let Value::Table(entry) = entry else { continue };
        let key = format!("auth.issuers.{alias}");
        if let Some(preset) = Reader::new(Some(entry), &key).string("preset")? {
            let preset = Preset::parse(&preset).ok_or_else(|| {
                WorkspaceError::config_invalid(
                    &format!("{key}.preset"),
                    format!("must be {}", Preset::listed()),
                )
            })?;
            presets.insert(alias.clone(), preset);
        }
    }
    Ok(presets)
}

/// A namespace's `person` (7.2, owner decision 6). Before configuration version 9 user
/// verification is mandatory, so `acr_values` and `uv_amr` are required and non-empty, and
/// `uv_amr` names only RFC 8176's user-verification methods, or `mfa` when every class is
/// phishing-resistant (D181): the standard rule. Version 9 (the auth profiles specification, 5
/// and 6.1) adds `scopes`, `claims_supported_check` and declared `assurance` rules, and the
/// issuer's `preset` fills what the file leaves out (7.2). A login has the standard rule, at least
/// one declared rule, or both; with no declared rule the standard rule is required, with
/// today's messages.
pub(super) fn person_login(
    table: &Table,
    key: &str,
    preset: Option<Preset>,
    mode: AuthMode,
    v9: bool,
) -> Result<PersonLogin, WorkspaceError> {
    let reader = Reader::new(Some(table), key);
    let at = |name: &str| format!("{key}.{name}");
    let defaults = preset.map(Preset::defaults);
    let mut preset_filled = Vec::new();
    let required = |name: &str, what: &str| -> Result<String, WorkspaceError> {
        reader.string(name)?.ok_or_else(|| {
            WorkspaceError::config_invalid(&at(name), format!("is required: {what}"))
        })
    };
    let issuer = required("issuer", "the alias of an issuer of this namespace")?;
    let client_id = required("client_id", "Umbel's client id at the identity provider")?;
    check_oauth_text(&client_id)
        .map_err(|p| WorkspaceError::config_invalid(&at("client_id"), p))?;
    let client_secret_env = required(
        "client_secret_env",
        "the environment variable holding the client secret",
    )?;
    check_env_key(&client_secret_env, &at("client_secret_env"))?;
    let subject_claim = match (reader.string("subject_claim")?, defaults) {
        (Some(claim), _) => claim,
        (None, Some(defaults)) => {
            preset_filled.push(at("subject_claim"));
            defaults.person_subject_claim.to_owned()
        }
        (None, None) => "sub".to_owned(),
    };
    check_subject_claim(&subject_claim)
        .map_err(|p| WorkspaceError::config_invalid(&at("subject_claim"), p))?;
    let max_age_s = reader
        .integer("max_age_s", 1, to_i64(MAX_PERSON_MAX_AGE_S))?
        .unwrap_or(DEFAULT_PERSON_MAX_AGE_S);
    let scopes = match (
        v9.then(|| reader.string_array("scopes"))
            .transpose()?
            .flatten(),
        defaults,
    ) {
        (Some(scopes), _) => {
            check_person_scopes(&scopes)
                .map_err(|p| WorkspaceError::config_invalid(&at("scopes"), p))?;
            scopes
        }
        (None, Some(defaults)) => {
            preset_filled.push(at("scopes"));
            defaults
                .person_scopes
                .iter()
                .map(|s| (*s).to_owned())
                .collect()
        }
        (None, None) => vec!["openid".to_owned()],
    };
    let check = v9
        .then(|| {
            one_of::<ClaimsSupportedCheck>(
                &reader,
                "claims_supported_check",
                &at("claims_supported_check"),
            )
        })
        .transpose()?
        .flatten();
    let claims_supported_check = match (check, defaults) {
        (Some(check), _) => check,
        (None, Some(defaults)) => {
            preset_filled.push(at("claims_supported_check"));
            defaults.person_claims_supported_check
        }
        (None, None) => ClaimsSupportedCheck::Fail,
    };
    // The rules: the file's, or, when it sets none of them, the preset's (7.2).
    let mut acr_values = reader.string_array("acr_values")?;
    let mut uv_amr = reader.string_array("uv_amr")?;
    let mut assurance = match table.get("assurance").filter(|_| v9) {
        Some(value) => assurance_rules(value, &at("assurance"))?,
        None => Vec::new(),
    };
    let sets_a_rule = ["acr_values", "uv_amr", "assurance"]
        .iter()
        .any(|name| table.contains_key(*name));
    if let (false, Some(defaults)) = (sets_a_rule, defaults) {
        match defaults.person_rules {
            PresetRules::Standard {
                acr_values: classes,
                uv_amr: methods,
            } => {
                acr_values = Some(classes.iter().map(|c| (*c).to_owned()).collect());
                uv_amr = Some(methods.iter().map(|m| (*m).to_owned()).collect());
                preset_filled.push(at("acr_values"));
                preset_filled.push(at("uv_amr"));
            }
            PresetRules::Declared(rules) => {
                assurance = rules.iter().map(|rule| rule.to_rule()).collect();
                preset_filled.push(at("assurance"));
            }
        }
    }
    const ACR_WHAT: &str = "the acr classes that require user verification (owner decision 6)";
    const UV_WHAT: &str = "the RFC 8176 user-verification methods an ID token's amr must show (owner decision 6), or mfa with phishing-resistant classes only (D181)";
    let (acr_values, uv_amr) = match (acr_values, uv_amr) {
        // With no declared rule, the standard rule is required, as before version 9.
        (acr_values, uv_amr) if assurance.is_empty() => (
            required_list(acr_values, &at("acr_values"), ACR_WHAT)?,
            required_list(uv_amr, &at("uv_amr"), UV_WHAT)?,
        ),
        (Some(_), None) => {
            return Err(WorkspaceError::config_invalid(
                &at("acr_values"),
                "is set without uv_amr: the standard rule needs both, or neither where the declared assurance rules prove a person",
            ));
        }
        (None, Some(_)) => {
            return Err(WorkspaceError::config_invalid(
                &at("uv_amr"),
                "is set without acr_values: the standard rule needs both, or neither where the declared assurance rules prove a person",
            ));
        }
        (Some(acr_values), Some(uv_amr)) => (
            required_list(Some(acr_values), &at("acr_values"), ACR_WHAT)?,
            required_list(Some(uv_amr), &at("uv_amr"), UV_WHAT)?,
        ),
        (None, None) => (Vec::new(), Vec::new()),
    };
    for value in &acr_values {
        check_oauth_text(value)
            .map_err(|p| WorkspaceError::config_invalid(&at("acr_values"), p))?;
    }
    if let Some(problem) = crate::auth::uv_amr_problem(&acr_values, &uv_amr) {
        return Err(WorkspaceError::config_invalid(&at("uv_amr"), problem));
    }
    if mode == AuthMode::Gateway && !assurance.is_empty() {
        let filled = if preset_filled.contains(&at("assurance")) {
            format!(
                "; the {} preset filled it because the login sets no rule: set acr_values and uv_amr",
                preset.map_or("", Preset::as_str)
            )
        } else {
            String::new()
        };
        return Err(WorkspaceError::config_invalid(
            &at("assurance"),
            format!(
                "is not served in mode gateway, where every login must report a phishing-resistant acr (phase 5, amendment from step 5b){filled}"
            ),
        ));
    }
    Ok(PersonLogin {
        issuer,
        client_id,
        client_secret_env,
        subject_claim,
        max_age_s,
        acr_values,
        uv_amr,
        scopes,
        claims_supported_check,
        assurance,
        preset_filled,
    })
}

/// A person login's `scopes` (5): one to eight distinct RFC 6749 scope tokens, `openid` among
/// them.
fn check_person_scopes(scopes: &[String]) -> Result<(), String> {
    if scopes.is_empty() || scopes.len() > MAX_PERSON_SCOPES {
        return Err(format!(
            "must name 1 to {MAX_PERSON_SCOPES} scopes, openid among them"
        ));
    }
    for (index, scope) in scopes.iter().enumerate() {
        if !is_scope_token(scope) {
            return Err(format!(
                "entry `{scope}` must be an RFC 6749 scope token: at least one character, none a space, a quote or a backslash"
            ));
        }
        if scopes[..index].contains(scope) {
            return Err(format!("names `{scope}` twice"));
        }
    }
    if !scopes.iter().any(|scope| scope == "openid") {
        return Err("must name openid: the person login is an OpenID Connect login".to_owned());
    }
    Ok(())
}

/// Whether `text` is an RFC 6749 scope token: `1*( %x21 / %x23-5B / %x5D-7E )`.
fn is_scope_token(text: &str) -> bool {
    !text.is_empty()
        && text
            .bytes()
            .all(|b| matches!(b, 0x21 | 0x23..=0x5B | 0x5D..=0x7E))
}

/// A person login's `assurance` (6.1): at most eight declared rules, each named once.
fn assurance_rules(value: &Value, key: &str) -> Result<Vec<AssuranceRule>, WorkspaceError> {
    let Value::Array(entries) = value else {
        return Err(WorkspaceError::config_invalid(
            key,
            "must be an array of tables, [[...assurance]], each a declared rule",
        ));
    };
    if entries.len() > MAX_ASSURANCE_RULES {
        return Err(WorkspaceError::config_invalid(
            key,
            format!(
                "holds {} rules; at most {MAX_ASSURANCE_RULES}",
                entries.len()
            ),
        ));
    }
    let mut rules: Vec<AssuranceRule> = Vec::with_capacity(entries.len());
    for (index, entry) in entries.iter().enumerate() {
        let Value::Table(entry) = entry else {
            return Err(WorkspaceError::config_invalid(
                key,
                format!("entry {} must be a table", index + 1),
            ));
        };
        let rule = assurance_rule(entry, key, index)?;
        if rules.iter().any(|other| other.name == rule.name) {
            return Err(WorkspaceError::config_invalid(
                &format!("{key}.name"),
                format!(
                    "names `{}` twice: a rule's name is unique in the login",
                    rule.name
                ),
            ));
        }
        rules.push(rule);
    }
    Ok(rules)
}

/// One declared rule (6.1).
fn assurance_rule(table: &Table, key: &str, index: usize) -> Result<AssuranceRule, WorkspaceError> {
    let reader = Reader::new(Some(table), key);
    let at = |name: &str| format!("{key}.{name}");
    let ordinal = index + 1;
    let invalid = |name: &str, problem: String| {
        WorkspaceError::config_invalid(&at(name), format!("in rule {ordinal}: {problem}"))
    };
    let name = reader.string("name")?.ok_or_else(|| {
        invalid(
            "name",
            "is required: the rule's name, recorded with each login it proves".to_owned(),
        )
    })?;
    if !is_rule_name(&name) {
        return Err(invalid(
            "name",
            format!("`{name}` must match ^[a-z][a-z0-9-]{{0,31}}$"),
        ));
    }
    if name == "standard" {
        return Err(invalid(
            "name",
            "`standard` is the standard rule's name (acr_values and uv_amr); give the declared rule another".to_owned(),
        ));
    }
    let acr_claim = one_of::<AcrClaim>(&reader, "acr_claim", &at("acr_claim"))?.unwrap_or_default();
    let acr_values = reader.string_array("acr_values")?.ok_or_else(|| {
        invalid(
            "acr_values",
            "is required: the classes the rule's claim must name one of".to_owned(),
        )
    })?;
    if acr_values.is_empty() || acr_values.len() > MAX_ASSURANCE_RULES {
        return Err(invalid(
            "acr_values",
            format!("must hold 1 to {MAX_ASSURANCE_RULES} classes"),
        ));
    }
    for (i, value) in acr_values.iter().enumerate() {
        let visible = value.bytes().all(|b| b.is_ascii_graphic());
        if value.is_empty() || value.len() > MAX_RULE_ACR_CHARS || !visible {
            return Err(invalid(
                "acr_values",
                format!(
                    "entry `{value}` must be 1 to {MAX_RULE_ACR_CHARS} visible ASCII characters with no space"
                ),
            ));
        }
        if acr_values[..i].contains(value) {
            return Err(invalid("acr_values", format!("names `{value}` twice")));
        }
    }
    let methods = |name: &str| -> Result<Vec<String>, WorkspaceError> {
        let list = reader.string_array(name)?.unwrap_or_default();
        if list.len() > MAX_ASSURANCE_RULES {
            return Err(invalid(
                name,
                format!(
                    "holds {} methods; at most {MAX_ASSURANCE_RULES}",
                    list.len()
                ),
            ));
        }
        for (i, method) in list.iter().enumerate() {
            let shaped = (1..=MAX_RULE_AMR_CHARS).contains(&method.len())
                && method
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
            if !shaped {
                return Err(invalid(
                    name,
                    format!(
                        "entry `{method}` must be 1 to {MAX_RULE_AMR_CHARS} letters, digits, _ or -"
                    ),
                ));
            }
            if list[..i].contains(method) {
                return Err(invalid(name, format!("names `{method}` twice")));
            }
        }
        Ok(list)
    };
    let amr_all = methods("amr_all")?;
    let amr_any = methods("amr_any")?;
    if amr_all.is_empty() && amr_any.is_empty() {
        return Err(invalid(
            "amr_all",
            "and amr_any are both empty: a rule names at least one amr method the login must show"
                .to_owned(),
        ));
    }
    Ok(AssuranceRule {
        name,
        acr_claim,
        acr_values,
        amr_all,
        amr_any,
    })
}

/// A declared rule's name: `^[a-z][a-z0-9-]{0,31}$`.
fn is_rule_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    bytes.next().is_some_and(|b| b.is_ascii_lowercase())
        && name.len() <= 32
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// One value of a closed set, or `None` when the key is absent.
fn one_of<T: Spelling>(
    reader: &Reader<'_>,
    name: &str,
    key: &str,
) -> Result<Option<T>, WorkspaceError> {
    reader
        .string(name)?
        .map(|text| {
            T::spelled(&text).ok_or_else(|| {
                WorkspaceError::config_invalid(key, format!("must be {}", T::listed()))
            })
        })
        .transpose()
}

/// A non-empty list of values of a closed set, each once, in file order, or `None` when the key
/// is absent.
fn set_of<T: Spelling>(
    reader: &Reader<'_>,
    name: &str,
    key: &str,
) -> Result<Option<Vec<T>>, WorkspaceError> {
    let Some(list) = reader.string_array(name)? else {
        return Ok(None);
    };
    if list.is_empty() {
        return Err(WorkspaceError::config_invalid(
            key,
            format!("must name at least one of {}", T::listed()),
        ));
    }
    let mut values: Vec<T> = Vec::with_capacity(list.len());
    for text in &list {
        let value = T::spelled(text).ok_or_else(|| {
            WorkspaceError::config_invalid(
                key,
                format!("entry `{text}` must be one of {}", T::listed()),
            )
        })?;
        if values.contains(&value) {
            return Err(WorkspaceError::config_invalid(
                key,
                format!("names `{text}` twice"),
            ));
        }
        values.push(value);
    }
    Ok(Some(values))
}

/// `audience` (2.1): 1 to 255 characters in `%x21-7E`.
fn check_audience(text: &str) -> Result<(), String> {
    if text.is_empty()
        || text.len() > MAX_PROFILE_TEXT
        || !text.bytes().all(|b| b.is_ascii_graphic())
    {
        return Err(format!(
            "`{text}` must be 1 to {MAX_PROFILE_TEXT} visible ASCII characters with no space"
        ));
    }
    Ok(())
}

/// `auth.scope_qualifier` (2.2, 3.2): 1 to 255 characters, each `%x21 / %x23-5B / %x5D-7E`, and
/// followed by `<prefix>:read` a scope token.
fn check_scope_qualifier(text: &str, scope_prefix: &str) -> Result<(), String> {
    if text.len() > MAX_PROFILE_TEXT || !is_scope_token(text) {
        return Err(format!(
            "`{text}` must be 1 to {MAX_PROFILE_TEXT} characters, none a space, a quote or a backslash"
        ));
    }
    if !is_scope_token(&format!("{text}{scope_prefix}:read")) {
        return Err(format!(
            "`{text}` followed by {scope_prefix}:read must be an RFC 6749 scope token"
        ));
    }
    Ok(())
}

/// The ID-token guard's second half (the auth profiles specification, 2.1 rule 7 and 3.2; D184):
/// when an issuer's `token_types` admits `JWT`, its `audience` is never the client id of a person
/// login at that issuer, so an ID token issued to the login cannot pass as an access token. An
/// `at+jwt`-only profile cannot admit an ID token, so its audience is not compared.
pub(super) fn check_audiences(
    namespaces: &[NamespaceConfig],
    issuers: &[IssuerConfig],
) -> Result<(), WorkspaceError> {
    for issuer in issuers {
        let Some(audience) = issuer
            .profile
            .audience
            .as_ref()
            .filter(|_| issuer.profile.admits_jwt())
        else {
            continue;
        };
        let login = namespaces
            .iter()
            .filter_map(|namespace| namespace.person.as_ref())
            .any(|person| person.issuer == issuer.alias && person.client_id == *audience);
        if login {
            return Err(WorkspaceError::config_invalid(
                &format!("auth.issuers.{}.audience", issuer.alias),
                "is the person login's client id, so an ID token issued to it could pass as an access token; register the API apart from the person login",
            ));
        }
    }
    Ok(())
}

/// One issuer. Its `preset` (version 9, the auth profiles specification 7) fills `algorithms`
/// and `subject_claim` when the file leaves them out; `services` on an issuer whose access tokens
/// are accepted, introspected or not; and the claim profile on an issuer of JWT access tokens
/// only: an issuer that only serves a person login, or is introspected, takes no profile (3.2).
/// In mode `gateway` an issuer that names a preset or a profile key and leaves `access_tokens`
/// out (or sets it true) is refused at `access_tokens` first, by the gateway rule.
pub(super) fn issuer(
    alias: &str,
    table: &Table,
    key: &str,
    namespaces: &[NamespaceConfig],
    preset: Option<Preset>,
    mode: AuthMode,
    v9: bool,
) -> Result<IssuerConfig, WorkspaceError> {
    let reader = Reader::new(Some(table), key);
    let at = |name: &str| format!("{key}.{name}");
    let access_tokens = reader.boolean("access_tokens")?.unwrap_or(true);
    if mode == AuthMode::Gateway
        && access_tokens
        && (preset.is_some() || PROFILE_KEYS.iter().any(|name| table.contains_key(*name)))
    {
        return Err(WorkspaceError::config_invalid(
            &at("access_tokens"),
            GATEWAY_ACCESS_TOKENS,
        ));
    }
    let defaults = preset.map(Preset::defaults);
    let mut preset_filled = Vec::new();
    let issuer = reader.string("issuer")?.ok_or_else(|| {
        WorkspaceError::config_invalid(&at("issuer"), "is required: the exact iss, an https URL")
    })?;
    split_https_url(&issuer).map_err(|p| WorkspaceError::config_invalid(&at("issuer"), p))?;
    let namespace = reader.string("namespace")?.ok_or_else(|| {
        WorkspaceError::config_invalid(&at("namespace"), "is required: a declared namespace")
    })?;
    if !namespaces.iter().any(|declared| declared.id == namespace) {
        return Err(WorkspaceError::config_invalid(
            &at("namespace"),
            format!("names `{namespace}`, which no [auth.namespaces.{namespace}] table declares"),
        ));
    }
    let subject_claim = match (reader.string("subject_claim")?, defaults) {
        (Some(claim), _) => claim,
        (None, Some(defaults)) => {
            preset_filled.push(at("subject_claim"));
            defaults.subject_claim.to_owned()
        }
        (None, None) => "sub".to_owned(),
    };
    check_subject_claim(&subject_claim)
        .map_err(|p| WorkspaceError::config_invalid(&at("subject_claim"), p))?;
    let verify = match reader.string("verify")?.as_deref() {
        None | Some("jwt") => TokenCheck::Jwt,
        Some("introspection") => TokenCheck::Introspection,
        Some(_) => {
            return Err(WorkspaceError::config_invalid(
                &at("verify"),
                "must be \"jwt\" or \"introspection\"",
            ));
        }
    };
    let algorithms = match reader.string_array("algorithms")? {
        None => match defaults {
            Some(defaults) => {
                preset_filled.push(at("algorithms"));
                defaults
                    .algorithms
                    .iter()
                    .map(|a| (*a).to_owned())
                    .collect()
            }
            None => DEFAULT_ALGORITHMS.iter().map(|a| (*a).to_owned()).collect(),
        },
        Some(list) if list.is_empty() => {
            return Err(WorkspaceError::config_invalid(
                &at("algorithms"),
                "must name at least one algorithm",
            ));
        }
        Some(list) => list,
    };
    for (index, algorithm) in algorithms.iter().enumerate() {
        if !SIGNING_ALGORITHMS.contains(&algorithm.as_str()) {
            let why = if algorithm.eq_ignore_ascii_case("none") || algorithm.starts_with("HS") {
                "is always refused: an access token is signed with a private key"
            } else {
                "is not an algorithm the verifier checks"
            };
            return Err(WorkspaceError::config_invalid(
                &at("algorithms"),
                format!(
                    "names `{algorithm}`, which {why}; use {}",
                    SIGNING_ALGORITHMS.join(", ")
                ),
            ));
        }
        if algorithms[..index].contains(algorithm) {
            return Err(WorkspaceError::config_invalid(
                &at("algorithms"),
                format!("names `{algorithm}` twice"),
            ));
        }
    }
    let delegation = match reader.string("delegation")?.as_deref() {
        None | Some("none") => Delegation::None,
        Some("act") => Delegation::Act,
        Some(_) => {
            return Err(WorkspaceError::config_invalid(
                &at("delegation"),
                "must be \"none\" or \"act\"",
            ));
        }
    };
    let services = match table.get("services") {
        None => None,
        Some(Value::Table(services)) => Some(self::services(services, &at("services"))?),
        Some(_) => {
            return Err(WorkspaceError::config_invalid(
                &at("services"),
                "must be a table",
            ));
        }
    };
    let jwt_access = verify == TokenCheck::Jwt && access_tokens;
    let services = match (services, defaults) {
        (None, Some(defaults)) if access_tokens => defaults.services_claim.map(|(name, value)| {
            preset_filled.push(at("services"));
            ServicesConfig {
                clients: Vec::new(),
                claim: Some(ClaimMatch {
                    name: name.to_owned(),
                    value: value.to_owned(),
                }),
            }
        }),
        (services, _) => services,
    };
    let profile = claim_profile(
        &reader,
        table,
        key,
        verify,
        access_tokens,
        defaults.filter(|_| jwt_access),
        &mut preset_filled,
        v9,
    )?;
    if jwt_access && profile.audience.is_none() {
        if let Some(preset) = preset.filter(|preset| preset.defaults().audience_required) {
            return Err(WorkspaceError::config_invalid(
                &at("audience"),
                format!(
                    "is required: the {} preset needs the API app's application (client) ID",
                    preset.as_str()
                ),
            ));
        }
        if profile.admits_jwt() {
            return Err(WorkspaceError::config_invalid(
                &at("audience"),
                "is required when token_types admits \"JWT\": an OpenID Connect ID token is typed JWT too, so this issuer's access tokens must name an audience of their own, the API's, apart from every person login's client id",
            ));
        }
    }
    let introspection = match (verify, table.get("introspection")) {
        (TokenCheck::Introspection, Some(Value::Table(client))) => {
            let at = at("introspection");
            let reader = Reader::new(Some(client), &at);
            let client_id = reader.string("client_id")?.ok_or_else(|| {
                WorkspaceError::config_invalid(&format!("{at}.client_id"), "is required")
            })?;
            check_oauth_text(&client_id)
                .map_err(|p| WorkspaceError::config_invalid(&format!("{at}.client_id"), p))?;
            let client_secret_env = reader.string("client_secret_env")?.ok_or_else(|| {
                WorkspaceError::config_invalid(&format!("{at}.client_secret_env"), "is required")
            })?;
            check_env_key(&client_secret_env, &format!("{at}.client_secret_env"))?;
            Some(IntrospectionClient {
                client_id,
                client_secret_env,
            })
        }
        (TokenCheck::Introspection, Some(_)) => {
            return Err(WorkspaceError::config_invalid(
                &at("introspection"),
                "must be a table",
            ));
        }
        (TokenCheck::Introspection, None) => {
            return Err(WorkspaceError::config_invalid(
                &at("introspection"),
                "is required with verify = \"introspection\": { client_id, client_secret_env }, the credentials Umbel authenticates to the endpoint with",
            ));
        }
        (TokenCheck::Jwt, Some(_)) => {
            return Err(WorkspaceError::config_invalid(
                &at("introspection"),
                "goes with verify = \"introspection\" only",
            ));
        }
        (TokenCheck::Jwt, None) => None,
    };
    let ca_file = match reader.string("ca_file")? {
        Some(path) => {
            check_file_path(&path)
                .map_err(|p| WorkspaceError::config_invalid(&at("ca_file"), p))?;
            Some(path)
        }
        None => None,
    };
    if !access_tokens && verify == TokenCheck::Introspection {
        return Err(WorkspaceError::config_invalid(
            &at("access_tokens"),
            "must not be false with verify = \"introspection\": introspection checks access tokens",
        ));
    }
    Ok(IssuerConfig {
        alias: alias.to_owned(),
        issuer,
        namespace,
        subject_claim,
        verify,
        algorithms,
        delegation,
        services,
        introspection,
        access_tokens,
        ca_file,
        preset,
        profile,
        preset_filled,
    })
}

/// An issuer's claim profile (the auth profiles specification, 2.1, 3.1 and 3.2), version 9:
/// each key holds only its listed values, once each; the five keys are refused on an issuer that
/// is introspected or whose access tokens are not accepted (mode `gateway`'s issuers among
/// them). `defaults` is the preset's, given only for an issuer of JWT access tokens.
#[allow(clippy::too_many_arguments)]
fn claim_profile(
    reader: &Reader<'_>,
    table: &Table,
    key: &str,
    verify: TokenCheck,
    access_tokens: bool,
    defaults: Option<&'static crate::auth::presets::PresetDefaults>,
    preset_filled: &mut Vec<String>,
    v9: bool,
) -> Result<ClaimProfileConfig, WorkspaceError> {
    let at = |name: &str| format!("{key}.{name}");
    let mut profile = ClaimProfileConfig::default();
    if !v9 {
        return Ok(profile);
    }
    if let Some(name) = PROFILE_KEYS.iter().find(|name| table.contains_key(**name)) {
        if verify == TokenCheck::Introspection {
            return Err(WorkspaceError::config_invalid(
                &at(name),
                "applies only to verify = \"jwt\"",
            ));
        }
        if !access_tokens {
            return Err(WorkspaceError::config_invalid(
                &at(name),
                "applies only to an issuer whose access tokens are accepted",
            ));
        }
    }
    let mut filled = |name: &str| preset_filled.push(at(name));
    if let Some(types) = set_of::<TokenType>(reader, "token_types", &at("token_types"))? {
        profile.token_types = types;
    } else if let Some(defaults) = defaults {
        profile.token_types = defaults.token_types.to_vec();
        filled("token_types");
    }
    if let Some(audience) = reader.string("audience")? {
        check_audience(&audience)
            .map_err(|p| WorkspaceError::config_invalid(&at("audience"), p))?;
        profile.audience = Some(audience);
    }
    if let Some(claim) = one_of::<TokenIdClaim>(reader, "token_id_claim", &at("token_id_claim"))? {
        profile.token_id_claim = claim;
    } else if let Some(defaults) = defaults {
        profile.token_id_claim = defaults.token_id_claim;
        filled("token_id_claim");
    }
    if let Some(claim) = one_of::<ClientIdClaim>(reader, "client_id_claim", &at("client_id_claim"))?
    {
        profile.client_id_claim = claim;
    } else if let Some(defaults) = defaults {
        profile.client_id_claim = defaults.client_id_claim;
        filled("client_id_claim");
    }
    if let Some(claims) = set_of::<ScopeClaim>(reader, "scope_claims", &at("scope_claims"))? {
        profile.scope_claims = claims;
    } else if let Some(defaults) = defaults {
        profile.scope_claims = defaults.scope_claims.to_vec();
        filled("scope_claims");
    }
    Ok(profile)
}
