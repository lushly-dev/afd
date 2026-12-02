//! `spec/authorization.json`: every language-neutral case of `spec/authorization.md`, loaded and
//! checked section by section against the public functions the server itself uses.
#![cfg(feature = "server-auth")]

use afd::server::auth::{
    audience_accepts, check_claims, check_jws_header, check_key_fit, extract_bearer,
    parse_scope_claim, request_decision, static_decision, ProtectedResource, RequestDecision,
    RuleCode, ScopeDecision, TokenRules,
};
use afd::{credentials_binding, principal_binding, Actor, Credentials};
use serde_json::{json, Map, Value};

fn cases() -> Value {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../spec/authorization.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn section<'a>(cases: &'a Value, name: &str) -> &'a Vec<Value> {
    cases[name]
        .as_array()
        .unwrap_or_else(|| panic!("no {name}"))
}

fn strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item.as_str().unwrap().to_owned())
        .collect()
}

fn rule(expected: &Value) -> Option<RuleCode> {
    expected
        .get("refused")
        .and_then(Value::as_str)
        .map(|name| RuleCode::from_name(name).unwrap_or_else(|| panic!("unknown rule {name}")))
}

const SECTIONS: [&str; 13] = [
    "bearer",
    "challenges",
    "metadataUrls",
    "metadataDocuments",
    "audience",
    "scopeClaims",
    "jwtHeaders",
    "keys",
    "claims",
    "staticScopes",
    "batches",
    "principalBindings",
    "inputDigests",
];

/// Claim-profile and scope-qualifier cases added by step A1 (#3623) and skipped by name until
/// step A2 implements them in Rust. Each test asserts that every listed name is present in
/// `spec/authorization.json` so a stale skip fails loudly.
const PENDING_A2_CHALLENGES: [&str; 2] = [
    "401, no token, with scopeQualifier",
    "403, two missing scopes, with scopeQualifier",
];
const PENDING_A2_METADATA_DOCUMENTS: [&str; 1] = ["qualified scopes_supported"];
const PENDING_A2_SCOPE_CLAIMS: [&str; 6] = [
    "with qualifier, qualified scopes are read as bare",
    "with qualifier, bare scopes are read as bare",
    "with qualifier, qualified and bare duplicate counts once at first place",
    "with qualifier, a token equal to the qualifier alone is dropped",
    "with qualifier and prefix todo, qualified scope outside the prefix is not counted",
    "with qualifier and prefix todo, limit is counted after stripping the qualifier",
];
const PENDING_A2_JWT_HEADERS: [&str; 6] = [
    "typ JWT admitted by a JWT profile",
    "typ jwt in lower case admitted by a JWT profile",
    "typ at+jwt refused by a JWT-only profile",
    "typ application/at+jwt admitted by a profile listing at+jwt and JWT",
    "typ JWT admitted by a profile listing at+jwt and JWT",
    "no typ refused under a JWT profile",
];
const PENDING_A2_CLAIMS: [&str; 17] = [
    "profile audience: GUID accepted byte-equal, credentials.resource stays the resource",
    "profile audience: GUID in another case refused",
    "profile audience: array of one matching string accepted",
    "profile audience: array of two strings refused",
    "profile tokenIdClaim uti and clientIdClaim azp read",
    "profile clientIdClaim appid read",
    "profile tokenIdClaim uti: missing jti accepted",
    "profile tokenIdClaim uti: missing uti refused with claims even when jti is present",
    "profile scopeClaims scp and roles joined in order with repeats counted once",
    "profile scopeClaims roles: non-array is scope-malformed",
    "profile scopeClaims roles: bad scope token element is scope-malformed",
    "JWT profile: no scope claim present is refused with claims",
    "JWT profile: roles with nonce is refused with claims",
    "JWT profile: roles with at_hash is refused with claims",
    "JWT profile: roles with c_hash is refused with claims",
    "JWT profile: empty scp passes with no scopes",
    "Entra-shaped profile with scopeQualifier strips and deduplicates across scp and roles",
];

fn uses_a1_fields(section_name: &str, case: &Value) -> bool {
    match section_name {
        "challenges" => case.get("scopeQualifier").is_some(),
        "metadataDocuments" => case["options"].get("scopeQualifier").is_some(),
        "scopeClaims" => case.get("qualifier").is_some(),
        "jwtHeaders" => case.get("profile").is_some(),
        "claims" => case
            .get("config")
            .and_then(Value::as_object)
            .is_some_and(|cfg| cfg.contains_key("profile") || cfg.contains_key("scopeQualifier")),
        _ => false,
    }
}

fn assert_pending_matches(section_name: &str, items: &[Value], skipped: &[&str]) {
    let derived: Vec<&str> = items
        .iter()
        .filter(|case| uses_a1_fields(section_name, case))
        .map(|case| case["description"].as_str().unwrap())
        .collect();
    assert_eq!(
        derived, skipped,
        "pending A2 skip list in {section_name} no longer matches cases carrying profile/qualifier/scopeQualifier"
    );
}

#[test]
fn every_section_is_loaded() {
    let cases = cases();
    let total: usize = SECTIONS
        .iter()
        .map(|name| section(&cases, name).len())
        .sum();
    assert_eq!(total, 217);
    let listed: Vec<&str> = cases
        .as_object()
        .unwrap()
        .iter()
        .filter(|(_, value)| value.is_array())
        .map(|(name, _)| name.as_str())
        .collect();
    let mut known = SECTIONS.to_vec();
    known.sort_unstable();
    let mut listed = listed;
    listed.sort_unstable();
    assert_eq!(listed, known, "a section this loader does not check");
}

#[test]
fn bearer() {
    for case in section(&cases(), "bearer") {
        let values: Vec<&[u8]> = case["authorization"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap().as_bytes())
            .collect();
        let query = case.get("query").and_then(Value::as_str);
        let form = case
            .get("formBody")
            .and_then(Value::as_str)
            .map(str::as_bytes);
        let got = extract_bearer(&values, query, form);
        let expected = &case["expected"];
        match rule(expected) {
            Some(code) => assert_eq!(got, Err(code), "{}", case["description"]),
            None => assert_eq!(
                got,
                Ok(expected["token"].as_str().unwrap()),
                "{}",
                case["description"]
            ),
        }
    }
}

#[test]
fn challenges() {
    let cases = cases();
    let items = section(&cases, "challenges");
    assert_pending_matches("challenges", items, &PENDING_A2_CHALLENGES);
    for case in items {
        if PENDING_A2_CHALLENGES.contains(&case["description"].as_str().unwrap()) {
            continue;
        }
        let metadata = ProtectedResource::new(
            case["resource"].as_str().unwrap(),
            ["https://auth.example.com"],
        )
        .unwrap()
        .with_scopes_supported(strings(&case["scopesSupported"].clone().or_empty()))
        .unwrap();
        assert_eq!(metadata.metadata_url(), case["resourceMetadata"]);
        let (header, body) = match case["status"].as_u64().unwrap() {
            401 => {
                let sent = case["tokenSent"].as_bool().unwrap();
                (
                    metadata.unauthorized_challenge(sent),
                    metadata.unauthorized_body(),
                )
            }
            403 => {
                let missing = strings(&case["missing"]);
                (
                    metadata.forbidden_challenge(&missing),
                    metadata.forbidden_body(&missing),
                )
            }
            status => panic!("status {status}"),
        };
        assert_eq!(header, case["header"], "{}", case["description"]);
        assert_eq!(body, case["body"], "{}", case["description"]);
    }
}

trait OrEmpty {
    fn or_empty(self) -> Value;
}

impl OrEmpty for Value {
    fn or_empty(self) -> Value {
        if self.is_null() {
            json!([])
        } else {
            self
        }
    }
}

#[test]
fn metadata_urls() {
    for case in section(&cases(), "metadataUrls") {
        let metadata = ProtectedResource::new(
            case["resource"].as_str().unwrap(),
            ["https://auth.example.com"],
        )
        .unwrap();
        assert_eq!(metadata.metadata_urls(), strings(&case["urls"]));
        assert_eq!(metadata.metadata_url(), case["urls"][0]);
    }
}

#[test]
fn metadata_documents() {
    let cases = cases();
    let items = section(&cases, "metadataDocuments");
    assert_pending_matches("metadataDocuments", items, &PENDING_A2_METADATA_DOCUMENTS);
    for case in items {
        if PENDING_A2_METADATA_DOCUMENTS.contains(&case["description"].as_str().unwrap()) {
            continue;
        }
        let options = &case["options"];
        let mut metadata = ProtectedResource::new(
            options["resource"].as_str().unwrap(),
            strings(&options["authorizationServers"]),
        )
        .unwrap()
        .with_scopes_supported(strings(&options["scopesSupported"]))
        .unwrap()
        .with_bound_tokens_required(options["requireBoundTokens"].as_bool().unwrap());
        if let Some(name) = options.get("resourceName").and_then(Value::as_str) {
            metadata = metadata.with_resource_name(name);
        }
        assert_eq!(
            metadata.document(),
            case["expected"],
            "{}",
            case["description"]
        );
    }
}

#[test]
fn audience() {
    for case in section(&cases(), "audience") {
        assert_eq!(
            audience_accepts(case.get("aud"), case["resource"].as_str().unwrap()),
            case["accepted"].as_bool().unwrap(),
            "{}",
            case["description"]
        );
    }
}

#[test]
fn scope_claims() {
    let cases = cases();
    let items = section(&cases, "scopeClaims");
    assert_pending_matches("scopeClaims", items, &PENDING_A2_SCOPE_CLAIMS);
    for case in items {
        if PENDING_A2_SCOPE_CLAIMS.contains(&case["description"].as_str().unwrap()) {
            continue;
        }
        let got = parse_scope_claim(
            case.get("scope"),
            case["prefix"].as_str(),
            case["limit"].as_u64().unwrap() as usize,
        );
        match rule(case) {
            Some(code) => assert_eq!(got, Err(code), "{}", case["description"]),
            None => assert_eq!(got, Ok(strings(&case["scopes"])), "{}", case["description"]),
        }
    }
}

#[test]
fn jwt_headers() {
    let cases = cases();
    let items = section(&cases, "jwtHeaders");
    assert_pending_matches("jwtHeaders", items, &PENDING_A2_JWT_HEADERS);
    for case in items {
        if PENDING_A2_JWT_HEADERS.contains(&case["description"].as_str().unwrap()) {
            continue;
        }
        let algorithms = strings(&case["algorithms"]);
        let algorithms: Vec<&str> = algorithms.iter().map(String::as_str).collect();
        let got = check_jws_header(&case["header"], &algorithms);
        match rule(&case["expected"]) {
            Some(code) => assert_eq!(got, Err(code), "{}", case["description"]),
            None => {
                assert_eq!(case["expected"], "accepted");
                assert_eq!(got, Ok(()), "{}", case["description"]);
            }
        }
    }
}

#[test]
fn keys() {
    for case in section(&cases(), "keys") {
        let key = Some(&case["key"]).filter(|key| !key.is_null());
        let got = check_key_fit(&case["header"], key);
        match rule(&case["expected"]) {
            Some(code) => assert_eq!(got, Err(code), "{}", case["description"]),
            None => assert_eq!(got, Ok(()), "{}", case["description"]),
        }
    }
}

/// The verifier's rules from the top-level `config` with the case's `config` over it.
fn rules_for(cases: &Value, case: &Value) -> (String, TokenRules) {
    let mut config: Map<String, Value> = cases["config"].as_object().unwrap().clone();
    if let Some(over) = case.get("config").and_then(Value::as_object) {
        config.extend(over.clone());
    }
    let mut rules = TokenRules::new(config["resource"].as_str().unwrap())
        .unwrap()
        .with_clock_skew_s(config["clockSkewS"].as_u64().unwrap())
        .unwrap()
        .with_max_token_lifetime_s(config["maxTokenLifetimeS"].as_u64().unwrap())
        .unwrap()
        .with_scope_limit(config["scopeLimit"].as_u64().unwrap() as usize)
        .unwrap()
        .with_require_bound_tokens(config["requireBoundTokens"].as_bool().unwrap());
    if let Some(prefix) = config["scopePrefix"].as_str() {
        rules = rules.with_scope_prefix(prefix).unwrap();
    }
    (config["issuer"].as_str().unwrap().to_owned(), rules)
}

#[test]
fn claims() {
    let cases = cases();
    let now = cases["now"].as_i64().unwrap();
    let items = section(&cases, "claims");
    assert_pending_matches("claims", items, &PENDING_A2_CLAIMS);
    for case in items {
        if PENDING_A2_CLAIMS.contains(&case["description"].as_str().unwrap()) {
            continue;
        }
        let (issuer, rules) = rules_for(&cases, case);
        let got = check_claims(
            case["claims"].as_object().unwrap(),
            &issuer,
            &rules,
            now,
            case["certificate"].as_str(),
        );
        match rule(&case["expected"]) {
            Some(code) => assert_eq!(
                got.map(|_| "credentials"),
                Err(code),
                "{}",
                case["description"]
            ),
            None => assert_eq!(
                serde_json::to_value(got.unwrap()).unwrap(),
                case["expected"]["credentials"],
                "{}",
                case["description"]
            ),
        }
    }
}

#[test]
fn static_scopes() {
    for case in section(&cases(), "staticScopes") {
        let got = static_decision(
            &strings(&case["requiredScopes"]),
            &strings(&case["scopes"]),
            &strings(&case["held"]),
        );
        let expected = match &case["expected"] {
            Value::String(allowed) if allowed == "allowed" => ScopeDecision::Allowed,
            expected => ScopeDecision::Missing(strings(&expected["missing"])),
        };
        assert_eq!(got, expected, "{}", case["description"]);
    }
}

#[test]
fn batches() {
    for case in section(&cases(), "batches") {
        let decisions: Vec<ScopeDecision> = case["steps"]
            .as_array()
            .unwrap()
            .iter()
            .map(|step| match step {
                Value::String(name) if name == "allowed" => ScopeDecision::Allowed,
                Value::String(name) if name == "defer" => ScopeDecision::Defer,
                step => ScopeDecision::Missing(strings(&step["missing"])),
            })
            .collect();
        let decision = request_decision(&decisions);
        match &case["expected"] {
            Value::String(proceed) if proceed == "proceed" => {
                assert_eq!(
                    decision,
                    RequestDecision::Proceed,
                    "{}",
                    case["description"]
                );
            }
            expected => {
                let RequestDecision::Forbidden(missing) = decision else {
                    panic!("{} proceeded", case["description"]);
                };
                assert_eq!(
                    missing.join(" "),
                    expected["forbidden"].as_str().unwrap(),
                    "{}",
                    case["description"]
                );
            }
        }
    }
}

fn credentials_from(value: &Value) -> Option<Credentials> {
    let object = value.as_object()?;
    let text = |name: &str| object[name].as_str().unwrap().to_owned();
    let mut credentials = Credentials::new(
        text("issuer"),
        text("subject"),
        text("clientId"),
        text("resource"),
        object["issuedAt"].as_i64().unwrap(),
        object["expiresAt"].as_i64().unwrap(),
    )
    .with_scopes(strings(&object["scopes"]));
    if let Some(acr) = object.get("acr").and_then(Value::as_str) {
        credentials = credentials.with_acr(acr);
    }
    Some(credentials)
}

#[test]
fn principal_bindings() {
    for case in section(&cases(), "principalBindings") {
        let actor: Option<Actor> = serde_json::from_value(case["actor"].clone()).unwrap();
        let credentials = credentials_from(&case["credentials"]);
        assert_eq!(
            principal_binding(actor.as_ref(), credentials.as_ref()).unwrap(),
            case["binding"],
            "{}",
            case["description"]
        );
        assert_eq!(
            credentials_binding(credentials.as_ref()).unwrap(),
            case["credentialsBinding"],
            "{}",
            case["description"]
        );
    }
}

/// The relay's input digest (`spec/confirmations.md`, "Host-verified confirmation", step 2):
/// [`afd::input_digest`], the function the server gives the `HumanRelay` and the approval
/// middleware checks relay evidence with; its canonical JSON is the approval tokens'.
#[test]
fn input_digests() {
    for case in section(&cases(), "inputDigests") {
        assert_eq!(
            afd::input_digest(&case["input"]).unwrap(),
            case["inputDigest"],
            "{}",
            case["description"]
        );
        #[cfg(feature = "approval")]
        assert_eq!(
            afd::canonical_json(&case["input"]).unwrap(),
            case["canonical"],
            "{}",
            case["description"]
        );
    }
}

/// An input whose canonical JSON could collide with another's has no digest.
#[test]
fn an_unsafe_integer_has_no_input_digest() {
    assert!(afd::input_digest(&json!({ "n": 9_007_199_254_740_993_u64 })).is_err());
    assert!(afd::input_digest(&json!({ "n": 9_007_199_254_740_991_u64 })).is_ok());
}
