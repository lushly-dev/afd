//! `umbel.toml`, the auth profiles specification's keys (sections 3.1, 3.2, 5, 6.1 and 7; step
//! U1): `auth.scope_qualifier`, an issuer's `preset` and claim profile, a person login's `scopes`,
//! `claims_supported_check` and declared `assurance` rules, each a configuration version 9 key
//! (D236) refused in versions 5 to 8 with "needs config_version = 9"; every rule at open naming
//! its key; the two presets filling only what the file leaves out; and a file with no new key
//! reading exactly as before. Parsing only: nothing verifies a token by the profile or applies a
//! declared rule (steps U2 and U3); `person::oidc`'s tests hold that a login with declared rules
//! only is refused until then.
use std::path::Path;

use umbel::workspace::{
    AcrClaim, AssuranceLevel, AuthMode, ClaimProfileConfig, ClaimsSupportedCheck, ClientIdClaim,
    Config, ConfigFile, Preset, ScopeClaim, TokenIdClaim, TokenType, WorkspaceError,
};

fn read(text: &str) -> Result<Config, WorkspaceError> {
    ConfigFile::parse_retired(text)?.into_config(Path::new("/w/example"))
}

/// The refusal of `text`, which must be `WORKSPACE_CONFIG_INVALID` naming exactly `key`.
#[track_caller]
fn invalid(text: &str, key: &str) -> WorkspaceError {
    let error = read(text).expect_err(key);
    assert_eq!(
        error.code(),
        "WORKSPACE_CONFIG_INVALID",
        "refusing {key}: {error}"
    );
    assert_eq!(error.key(), Some(key), "refusing {key}: {error}");
    assert!(!error.suggestion().is_empty());
    error
}

const ISSUER_URL: &str =
    "https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0";
const API: &str = "66666666-7777-8888-9999-000000000000";
const PAGE: &str = "77777777-8888-9999-aaaa-bbbbbbbbbbbb";
const STANDARD: &str = "acr_values = [\"phr\"]\nuv_amr = [\"pin\"]\n";

/// An `oauth` workspace of configuration `version` with one namespace, `work`: its person login
/// (client `PAGE`, then `person`) at the issuer `entra`, whose table is `issuer` after its
/// required keys. `rest` is appended.
fn oauth_v(version: u32, person: &str, issuer: &str, rest: &str) -> String {
    format!(
        "config_version = {version}\n\n[principal]\nlocal_id = \"work/U1\"\n\n[http]\nbind = \"127.0.0.1:8443\"\npublic_url = \"https://umbel.example.com/mcp\"\nallowed_hosts = [\"umbel.example.com\"]\n\n[auth]\nmode = \"oauth\"\n\n[auth.namespaces.work.person]\nissuer = \"entra\"\nclient_id = \"{PAGE}\"\nclient_secret_env = \"UMBEL_PERSON_SECRET\"\n{person}\n[auth.issuers.entra]\nissuer = \"{ISSUER_URL}\"\nnamespace = \"work\"\naccess_tokens = true\n{issuer}\n{rest}"
    )
}

fn oauth(person: &str, issuer: &str) -> String {
    oauth_v(9, person, issuer, "")
}

/// A `gateway` workspace of version 9 whose login issuer is `entra`, login-only.
fn gateway(person: &str, issuer: &str) -> String {
    format!(
        "config_version = 9\n\n[principal]\nlocal_id = \"work/U1\"\n\n[http]\nbind = \"127.0.0.1:8443\"\npublic_url = \"https://umbel.example.com/mcp\"\nallowed_hosts = [\"umbel.example.com\"]\n\n[http.person]\nbind = \"127.0.0.1:8444\"\npublic_url = \"https://person.example.com\"\nallowed_hosts = [\"person.example.com\"]\n\n[http.person.tls]\ncert = \"secrets/person/cert.pem\"\nkey = \"secrets/person/key.pem\"\n\n[auth]\nmode = \"gateway\"\n\n[auth.namespaces.work.person]\nissuer = \"entra\"\nclient_id = \"{PAGE}\"\nclient_secret_env = \"UMBEL_PERSON_SECRET\"\n{person}\n[auth.issuers.entra]\nissuer = \"{ISSUER_URL}\"\nnamespace = \"work\"\naccess_tokens = false\n{issuer}\n[auth.gateway]\nalias = \"edge\"\nnamespace = \"work\"\nissuer = \"https://gateway.example.com\"\nkeys = \"secrets/gateway/jwks.json\"\nmax_scopes = [\"umbel:read\"]\n"
    )
}

// ── Versions (D236) ────────────────────────────────────────────────────────────────────────────

#[test]
fn every_new_key_needs_configuration_version_9() {
    let cases: Vec<(String, String, String, String)> = vec![
        (
            STANDARD.to_owned(),
            String::new(),
            "[auth.issuers.entra.services]\nclients = [\"bot\"]\n".to_owned(),
            "auth.scope_qualifier".to_owned(),
        ),
        (
            format!("{STANDARD}scopes = [\"openid\"]\n"),
            String::new(),
            String::new(),
            "auth.namespaces.work.person.scopes".to_owned(),
        ),
        (
            format!("{STANDARD}claims_supported_check = \"warn\"\n"),
            String::new(),
            String::new(),
            "auth.namespaces.work.person.claims_supported_check".to_owned(),
        ),
        (
            format!(
                "{STANDARD}assurance = [{{ name = \"x\", acr_values = [\"c1\"], amr_all = [\"mfa\"] }}]\n"
            ),
            String::new(),
            String::new(),
            "auth.namespaces.work.person.assurance".to_owned(),
        ),
    ];
    let issuer_keys = [
        ("preset", "\"better-auth\""),
        ("audience", "\"api\""),
        ("token_types", "[\"at+jwt\"]"),
        ("token_id_claim", "\"jti\""),
        ("client_id_claim", "\"client_id\""),
        ("scope_claims", "[\"scope\"]"),
    ];
    for version in 5..=8 {
        for (person, issuer, rest, key) in &cases {
            let mut text = oauth_v(version, person, issuer, rest);
            if key == "auth.scope_qualifier" {
                text = text.replace(
                    "mode = \"oauth\"\n",
                    "mode = \"oauth\"\nscope_qualifier = \"https://umbel.example.com/mcp/\"\n",
                );
            }
            let error = invalid(&text, key);
            assert!(
                error.message().contains("needs config_version = 9"),
                "{version} {key}: {error}"
            );
        }
        for (name, value) in issuer_keys {
            let text = oauth_v(version, STANDARD, &format!("{name} = {value}\n"), "");
            let error = invalid(&text, &format!("auth.issuers.entra.{name}"));
            assert!(
                error.message().contains("needs config_version = 9"),
                "{version} {name}: {error}"
            );
        }
    }
    // Versions 1 to 4 refuse [auth] itself, as before.
    let error = invalid(
        "config_version = 4\n[auth]\nscope_qualifier = \"q/\"\n",
        "auth",
    );
    assert!(
        error.message().contains("needs config_version = 5"),
        "{error}"
    );
}

#[test]
fn a_file_with_no_new_key_reads_as_before() {
    let text = |version: u32| {
        oauth_v(
            version,
            STANDARD,
            "subject_claim = \"oid\"\nalgorithms = [\"PS256\"]\n",
            "",
        )
    };
    let v8 = read(&text(8)).unwrap();
    let v9 = read(&text(9)).unwrap();
    assert_eq!(
        v8.auth, v9.auth,
        "the same [auth] reads the same in versions 8 and 9"
    );
    let auth = &v9.auth;
    assert_eq!(auth.scope_qualifier, None);
    assert!(auth.preset_filled.is_empty());
    let issuer = auth.issuer("entra").unwrap();
    assert_eq!(issuer.preset, None);
    assert_eq!(issuer.profile, ClaimProfileConfig::default());
    assert_eq!(issuer.profile.token_types, [TokenType::AtJwt]);
    assert_eq!(issuer.profile.audience, None);
    assert_eq!(issuer.profile.token_id_claim, TokenIdClaim::Jti);
    assert_eq!(issuer.profile.client_id_claim, ClientIdClaim::ClientId);
    assert_eq!(issuer.profile.scope_claims, [ScopeClaim::Scope]);
    assert!(issuer.preset_filled.is_empty());
    assert_eq!(issuer.services, None);
    let person = auth.namespaces[0].person.as_ref().unwrap();
    assert_eq!(person.scopes, ["openid"]);
    assert_eq!(person.claims_supported_check, ClaimsSupportedCheck::Fail);
    assert!(person.assurance.is_empty() && person.preset_filled.is_empty());
    assert!(person.has_standard_rule());
    assert_eq!(
        (person.acr_values.as_slice(), person.uv_amr.as_slice()),
        (["phr".to_owned()].as_slice(), ["pin".to_owned()].as_slice())
    );
}

// ── 3.1 and 3.2: the claim profile and the qualifier ───────────────────────────────────────────

#[test]
fn the_claim_profile_and_qualifier_land_in_typed_configuration() {
    let text = oauth(
        STANDARD,
        &format!(
            "audience = \"{API}\"\ntoken_types = [\"JWT\", \"at+jwt\"]\ntoken_id_claim = \"uti\"\nclient_id_claim = \"appid\"\nscope_claims = [\"roles\", \"scp\", \"scope\"]\n"
        ),
    )
    .replace(
        "mode = \"oauth\"\n",
        "mode = \"oauth\"\nscope_qualifier = \"api://umbel/\"\n",
    );
    let config = read(&text).unwrap();
    assert_eq!(config.auth.scope_qualifier.as_deref(), Some("api://umbel/"));
    let profile = &config.auth.issuer("entra").unwrap().profile;
    assert_eq!(profile.token_types, [TokenType::Jwt, TokenType::AtJwt]);
    assert!(profile.admits_jwt());
    assert_eq!(profile.audience.as_deref(), Some(API));
    assert_eq!(profile.token_id_claim, TokenIdClaim::Uti);
    assert_eq!(profile.client_id_claim, ClientIdClaim::Appid);
    assert_eq!(
        profile.scope_claims,
        [ScopeClaim::Roles, ScopeClaim::Scp, ScopeClaim::Scope]
    );
    // azp is the third client id claim.
    let azp = read(&oauth(STANDARD, "client_id_claim = \"azp\"\n")).unwrap();
    assert_eq!(
        azp.auth.issuer("entra").unwrap().profile.client_id_claim,
        ClientIdClaim::Azp
    );
}

#[test]
fn each_profile_key_holds_only_its_listed_values_once() {
    let long = "a".repeat(256);
    for (issuer, key) in [
        ("token_types = []", "token_types"),
        ("token_types = [\"jwt\"]", "token_types"),
        ("token_types = [\"at+JWT\"]", "token_types"),
        ("token_types = [\"application/at+jwt\"]", "token_types"),
        ("token_types = [\"at+jwt\", \"at+jwt\"]", "token_types"),
        ("token_types = \"at+jwt\"", "token_types"),
        ("token_id_claim = \"sid\"", "token_id_claim"),
        ("token_id_claim = [\"jti\"]", "token_id_claim"),
        ("client_id_claim = \"sub\"", "client_id_claim"),
        ("scope_claims = []", "scope_claims"),
        ("scope_claims = [\"groups\"]", "scope_claims"),
        ("scope_claims = [\"scp\", \"scp\"]", "scope_claims"),
        ("audience = \"\"", "audience"),
        ("audience = \"has space\"", "audience"),
        ("audience = \"caf\u{e9}\"", "audience"),
        (&format!("audience = \"{long}\"")[..], "audience"),
        ("preset = \"okta\"", "preset"),
        ("preset = \"Entra\"", "preset"),
    ] {
        invalid(
            &oauth(STANDARD, &format!("{issuer}\n")),
            &format!("auth.issuers.entra.{key}"),
        );
    }
    // 255 characters is the longest audience.
    let longest = "a".repeat(255);
    read(&oauth(STANDARD, &format!("audience = \"{longest}\"\n"))).unwrap();
}

#[test]
fn the_scope_qualifier_is_a_scope_token_prefix_within_its_limits() {
    let with = |qualifier: &str| {
        oauth(STANDARD, "").replace(
            "mode = \"oauth\"\n",
            &format!("mode = \"oauth\"\nscope_qualifier = {qualifier}\n"),
        )
    };
    for bad in [
        "\"\"".to_owned(),
        "\"has space/\"".to_owned(),
        "\"q\\\"/\"".to_owned(),
        "\"q\\\\/\"".to_owned(),
        format!("\"{}\"", "q".repeat(256)),
        "1".to_owned(),
    ] {
        invalid(&with(&bad), "auth.scope_qualifier");
    }
    let longest = format!("\"{}\"", "q".repeat(255));
    let config = read(&with(&longest)).unwrap();
    assert_eq!(config.auth.scope_qualifier.unwrap().len(), 255);
    assert!(config.auth.preset_filled.is_empty());
}

#[test]
fn profile_keys_apply_only_to_an_issuer_of_jwt_access_tokens() {
    let introspected = oauth(
        STANDARD,
        "verify = \"introspection\"\nintrospection = { client_id = \"umbel\", client_secret_env = \"UMBEL_INTROSPECTION\" }\n",
    );
    for (name, value) in [
        ("audience", "\"api\""),
        ("token_types", "[\"at+jwt\"]"),
        ("token_id_claim", "\"jti\""),
        ("client_id_claim", "\"azp\""),
        ("scope_claims", "[\"scope\"]"),
    ] {
        let key = format!("auth.issuers.entra.{name}");
        let error = invalid(&format!("{introspected}{name} = {value}\n"), &key);
        assert!(
            error.message().contains("applies only to verify = \"jwt\""),
            "{error}"
        );
        // An issuer serving only a person login (another issuer takes the access tokens).
        let login_only = oauth_v(
            9,
            STANDARD,
            &format!("{name} = {value}\n"),
            "[auth.issuers.api]\nissuer = \"https://api.example.com\"\nnamespace = \"work\"\n",
        )
        .replace("access_tokens = true", "access_tokens = false");
        let error = invalid(&login_only, &key);
        assert!(
            error
                .message()
                .contains("applies only to an issuer whose access tokens are accepted"),
            "{error}"
        );
        // Mode gateway accepts no access token, so it refuses them as well.
        let error = invalid(&gateway(STANDARD, &format!("{name} = {value}\n")), &key);
        assert!(
            error
                .message()
                .contains("applies only to an issuer whose access tokens are accepted"),
            "{error}"
        );
    }
    // `preset` itself is allowed on such an issuer; it fills no profile there.
    read(&format!("{introspected}preset = \"better-auth\"\n")).unwrap();
}

#[test]
fn the_id_token_guard_holds_at_open() {
    // JWT needs an audience of the API's own.
    let error = invalid(
        &oauth(STANDARD, "token_types = [\"JWT\"]\n"),
        "auth.issuers.entra.audience",
    );
    assert!(error.message().contains("JWT"), "{error}");
    invalid(
        &oauth(STANDARD, "token_types = [\"at+jwt\", \"JWT\"]\n"),
        "auth.issuers.entra.audience",
    );
    // An audience that is the person login's client id.
    let error = invalid(
        &oauth(
            STANDARD,
            &format!("token_types = [\"JWT\"]\naudience = \"{PAGE}\"\n"),
        ),
        "auth.issuers.entra.audience",
    );
    assert!(
        error.message().contains(
            "is the person login's client id, so an ID token issued to it could pass as an access token; register the API apart from the person login"
        ),
        "{error}"
    );
    // Apart, it opens.
    read(&oauth(
        STANDARD,
        &format!("token_types = [\"JWT\"]\naudience = \"{API}\"\n"),
    ))
    .unwrap();
}

// ── 5 and 6.1: the person login ────────────────────────────────────────────────────────────────

#[test]
fn a_person_logins_request_keys_land_and_are_checked() {
    let config = read(&oauth(
        &format!(
            "{STANDARD}scopes = [\"openid\", \"profile\", \"offline_access\"]\nclaims_supported_check = \"warn\"\n"
        ),
        "",
    ))
    .unwrap();
    let person = config.auth.namespaces[0].person.as_ref().unwrap();
    assert_eq!(person.scopes, ["openid", "profile", "offline_access"]);
    assert_eq!(person.claims_supported_check, ClaimsSupportedCheck::Warn);
    let key = "auth.namespaces.work.person.scopes";
    for bad in [
        "scopes = []",
        "scopes = [\"profile\"]",
        "scopes = [\"openid\", \"openid\"]",
        "scopes = [\"openid\", \"a b\"]",
        "scopes = [\"openid\", \"a\\\"b\"]",
        "scopes = [\"openid\", \"a\\\\b\"]",
        "scopes = [\"openid\", \"\"]",
        "scopes = [\"openid\", \"a\", \"b\", \"c\", \"d\", \"e\", \"f\", \"g\", \"h\"]",
        "scopes = \"openid\"",
    ] {
        invalid(&oauth(&format!("{STANDARD}{bad}\n"), ""), key);
    }
    read(&oauth(
        &format!(
            "{STANDARD}scopes = [\"openid\", \"a\", \"b\", \"c\", \"d\", \"e\", \"f\", \"g\"]\n"
        ),
        "",
    ))
    .unwrap();
    for bad in ["\"maybe\"", "\"Fail\"", "false"] {
        invalid(
            &oauth(&format!("{STANDARD}claims_supported_check = {bad}\n"), ""),
            "auth.namespaces.work.person.claims_supported_check",
        );
    }
}

const PASSKEY: &str = "[[auth.namespaces.work.person.assurance]]\nname = \"entra-passkey\"\nacr_claim = \"acrs\"\nacr_values = [\"c1\"]\namr_all = [\"fido\", \"mfa\"]\n";

/// A login with `standard` (its rule keys, possibly none) and then the declared rules `rules`.
fn declared(standard: &str, rules: &str) -> String {
    // The array of tables must follow every key of the login's table, so it is appended after
    // the issuer.
    format!("{}\n{rules}", oauth(standard, ""))
}

#[test]
fn declared_rules_land_in_file_order() {
    let config = read(&declared(
        "",
        &format!(
            "{PASSKEY}\n[[auth.namespaces.work.person.assurance]]\nname = \"any-key\"\nacr_values = [\"c1\", \"c2\"]\namr_any = [\"hwk\", \"swk\"]\n"
        ),
    ))
    .unwrap();
    let person = config.auth.namespaces[0].person.as_ref().unwrap();
    assert!(!person.has_standard_rule());
    assert!(person.acr_values.is_empty() && person.uv_amr.is_empty());
    let names: Vec<&str> = person.assurance.iter().map(|r| r.name.as_str()).collect();
    assert_eq!(names, ["entra-passkey", "any-key"]);
    let passkey = &person.assurance[0];
    assert_eq!(passkey.acr_claim, AcrClaim::Acrs);
    assert_eq!(passkey.acr_values, ["c1"]);
    assert_eq!(passkey.amr_all, ["fido", "mfa"]);
    assert!(passkey.amr_any.is_empty());
    let any = &person.assurance[1];
    assert_eq!(any.acr_claim, AcrClaim::Acr, "acr_claim defaults to acr");
    assert_eq!(any.amr_any, ["hwk", "swk"]);
    // Both rules together.
    let both = read(&declared(STANDARD, PASSKEY)).unwrap();
    let person = both.auth.namespaces[0].person.as_ref().unwrap();
    assert!(person.has_standard_rule());
    assert_eq!(person.assurance.len(), 1);
}

#[test]
fn each_declared_rule_is_checked_naming_its_key() {
    let rule = |body: &str| format!("[[auth.namespaces.work.person.assurance]]\n{body}");
    let at = |name: &str| format!("auth.namespaces.work.person.assurance.{name}");
    let ok = "acr_values = [\"c1\"]\namr_all = [\"mfa\"]\n";
    for (body, key) in [
        (ok.to_owned(), at("name")),
        (format!("name = \"Passkey\"\n{ok}"), at("name")),
        (format!("name = \"1st\"\n{ok}"), at("name")),
        (format!("name = \"{}\"\n{ok}", "a".repeat(33)), at("name")),
        (format!("name = \"standard\"\n{ok}"), at("name")),
        ("name = \"r\"\namr_all = [\"mfa\"]\n".to_owned(), at("acr_values")),
        ("name = \"r\"\nacr_values = []\namr_all = [\"mfa\"]\n".to_owned(), at("acr_values")),
        (
            "name = \"r\"\nacr_values = [\"a\", \"b\", \"c\", \"d\", \"e\", \"f\", \"g\", \"h\", \"i\"]\namr_all = [\"mfa\"]\n".to_owned(),
            at("acr_values"),
        ),
        (format!("name = \"r\"\nacr_values = [\"{}\"]\namr_all = [\"mfa\"]\n", "c".repeat(65)), at("acr_values")),
        ("name = \"r\"\nacr_values = [\"c 1\"]\namr_all = [\"mfa\"]\n".to_owned(), at("acr_values")),
        ("name = \"r\"\nacr_values = [\"c1\", \"c1\"]\namr_all = [\"mfa\"]\n".to_owned(), at("acr_values")),
        (format!("name = \"r\"\nacr_claim = \"amr\"\n{ok}"), at("acr_claim")),
        ("name = \"r\"\nacr_values = [\"c1\"]\n".to_owned(), at("amr_all")),
        ("name = \"r\"\nacr_values = [\"c1\"]\namr_all = []\namr_any = []\n".to_owned(), at("amr_all")),
        ("name = \"r\"\nacr_values = [\"c1\"]\namr_all = [\"a.b\"]\n".to_owned(), at("amr_all")),
        (format!("name = \"r\"\nacr_values = [\"c1\"]\namr_any = [\"{}\"]\n", "m".repeat(33)), at("amr_any")),
        ("name = \"r\"\nacr_values = [\"c1\"]\namr_any = [\"mfa\", \"mfa\"]\n".to_owned(), at("amr_any")),
        (
            "name = \"r\"\nacr_values = [\"c1\"]\namr_all = [\"a\", \"b\", \"c\", \"d\", \"e\", \"f\", \"g\", \"h\", \"i\"]\n".to_owned(),
            at("amr_all"),
        ),
        (format!("name = \"r\"\n{ok}prompt = \"none\"\n"), at("prompt")),
    ] {
        invalid(&declared(STANDARD, &rule(&body)), &key);
    }
    // Names are unique in the login.
    invalid(
        &declared(STANDARD, &format!("{PASSKEY}\n{PASSKEY}")),
        "auth.namespaces.work.person.assurance.name",
    );
    // At most eight rules.
    let nine: String = (0..9)
        .map(|i| rule(&format!("name = \"r{i}\"\n{ok}\n")))
        .collect();
    invalid(
        &declared(STANDARD, &nine),
        "auth.namespaces.work.person.assurance",
    );
    let eight: String = (0..8)
        .map(|i| rule(&format!("name = \"r{i}\"\n{ok}\n")))
        .collect();
    read(&declared(STANDARD, &eight)).unwrap();
    // Not an array of tables.
    invalid(
        &oauth(&format!("{STANDARD}assurance = \"strong\"\n"), ""),
        "auth.namespaces.work.person.assurance",
    );
}

#[test]
fn the_standard_rule_is_both_keys_or_neither() {
    let error = invalid(
        &declared("acr_values = [\"phr\"]\n", PASSKEY),
        "auth.namespaces.work.person.acr_values",
    );
    assert!(error.message().contains("is set without uv_amr"), "{error}");
    let error = invalid(
        &declared("uv_amr = [\"pin\"]\n", PASSKEY),
        "auth.namespaces.work.person.uv_amr",
    );
    assert!(
        error.message().contains("is set without acr_values"),
        "{error}"
    );
    // Beside declared rules, the standard rule is checked as before (D181).
    invalid(
        &declared("acr_values = [\"urn:x:uv\"]\nuv_amr = [\"mfa\"]\n", PASSKEY),
        "auth.namespaces.work.person.uv_amr",
    );
    // A login with neither the standard rule nor a declared one is refused with the message
    // for a missing acr_values, as before version 9; an empty `assurance` is no rule.
    for person in ["", "assurance = []\n"] {
        let error = invalid(&oauth(person, ""), "auth.namespaces.work.person.acr_values");
        assert!(error.message().contains("is required"), "{error}");
    }
}

#[test]
fn mode_gateway_refuses_declared_rules() {
    let text = format!("{}\n{PASSKEY}", gateway(STANDARD, ""));
    let error = invalid(&text, "auth.namespaces.work.person.assurance");
    assert!(
        error.message().contains(
            "is not served in mode gateway, where every login must report a phishing-resistant acr"
        ),
        "{error}"
    );
    // The standard rule alone still opens there.
    let config = read(&gateway(STANDARD, "")).unwrap();
    assert_eq!(config.auth.mode, AuthMode::Gateway);
    // An entra login issuer's preset would fill declared rules there, so it is refused too
    // unless the file sets the standard rule.
    let error = invalid(
        &gateway("", "preset = \"entra\"\n"),
        "auth.namespaces.work.person.assurance",
    );
    assert!(
        error.message().contains("the entra preset filled it"),
        "{error}"
    );
    read(&gateway(
        "acr_values = [\"phr\"]\nuv_amr = [\"mfa\"]\n",
        "preset = \"entra\"\n",
    ))
    .unwrap();
}

// ── 7: presets ─────────────────────────────────────────────────────────────────────────────────

#[test]
fn better_auth_fills_todays_rules() {
    let config = read(&oauth("", "preset = \"better-auth\"\n")).unwrap();
    let auth = &config.auth;
    let issuer = auth.issuer("entra").unwrap();
    assert_eq!(issuer.preset, Some(Preset::BetterAuth));
    assert_eq!(issuer.algorithms, ["EdDSA"]);
    assert_eq!(issuer.subject_claim, "sub");
    assert_eq!(issuer.profile, ClaimProfileConfig::default());
    assert_eq!(issuer.services, None);
    assert_eq!(
        issuer.preset_filled,
        [
            "auth.issuers.entra.subject_claim",
            "auth.issuers.entra.algorithms",
            "auth.issuers.entra.token_types",
            "auth.issuers.entra.token_id_claim",
            "auth.issuers.entra.client_id_claim",
            "auth.issuers.entra.scope_claims",
        ]
    );
    let person = auth.namespaces[0].person.as_ref().unwrap();
    assert_eq!(person.acr_values, ["phr"]);
    assert_eq!(person.uv_amr, ["mfa"]);
    assert!(person.assurance.is_empty());
    assert_eq!(person.scopes, ["openid"]);
    assert_eq!(person.subject_claim, "sub");
    assert_eq!(person.claims_supported_check, ClaimsSupportedCheck::Fail);
    assert_eq!(
        person.preset_filled,
        [
            "auth.namespaces.work.person.subject_claim",
            "auth.namespaces.work.person.scopes",
            "auth.namespaces.work.person.claims_supported_check",
            "auth.namespaces.work.person.acr_values",
            "auth.namespaces.work.person.uv_amr",
        ]
    );
    assert_eq!(auth.scope_qualifier, None);
    assert_eq!(auth.max_token_lifetime_s, 3600);
}

#[test]
fn entra_fills_its_profile_its_logins_and_the_qualifier() {
    let config = read(&oauth(
        "",
        &format!("preset = \"entra\"\naudience = \"{API}\"\n"),
    ))
    .unwrap();
    let auth = &config.auth;
    let issuer = auth.issuer("entra").unwrap();
    assert_eq!(issuer.preset, Some(Preset::Entra));
    assert_eq!(issuer.issuer, ISSUER_URL, "a preset never fills issuer");
    assert_eq!(issuer.algorithms, ["RS256"]);
    assert_eq!(issuer.subject_claim, "oid");
    assert_eq!(issuer.profile.token_types, [TokenType::Jwt]);
    assert_eq!(issuer.profile.audience.as_deref(), Some(API));
    assert_eq!(issuer.profile.token_id_claim, TokenIdClaim::Uti);
    assert_eq!(issuer.profile.client_id_claim, ClientIdClaim::Azp);
    assert_eq!(
        issuer.profile.scope_claims,
        [ScopeClaim::Scp, ScopeClaim::Roles]
    );
    let claim = issuer.services.as_ref().unwrap().claim.as_ref().unwrap();
    assert_eq!(
        (claim.name.as_str(), claim.value.as_str()),
        ("idtyp", "app")
    );
    assert!(
        issuer
            .preset_filled
            .contains(&"auth.issuers.entra.services".to_owned())
    );
    assert!(
        !issuer
            .preset_filled
            .iter()
            .any(|key| key.ends_with(".audience"))
    );
    let person = auth.namespaces[0].person.as_ref().unwrap();
    assert_eq!(person.scopes, ["openid", "profile"]);
    assert_eq!(person.subject_claim, "oid");
    assert_eq!(person.claims_supported_check, ClaimsSupportedCheck::Warn);
    assert!(!person.has_standard_rule());
    let rules: Vec<(&str, AcrClaim, &[String], &[String])> = person
        .assurance
        .iter()
        .map(|r| {
            (
                r.name.as_str(),
                r.acr_claim,
                r.acr_values.as_slice(),
                r.amr_all.as_slice(),
            )
        })
        .collect();
    assert_eq!(rules.len(), 2);
    assert_eq!(rules[0].0, "entra-passkey");
    assert_eq!(rules[0].1, AcrClaim::Acrs);
    assert_eq!(rules[0].2, ["c1"]);
    assert_eq!(rules[0].3, ["fido", "mfa"]);
    assert_eq!(rules[1].0, "entra-hello");
    assert_eq!(rules[1].3, ["hwk", "ngcmfa", "mfa"]);
    assert!(
        person
            .preset_filled
            .contains(&"auth.namespaces.work.person.assurance".to_owned())
    );
    // [auth] scope_qualifier: http.public_url followed by /.
    assert_eq!(
        auth.scope_qualifier.as_deref(),
        Some("https://umbel.example.com/mcp/")
    );
    assert_eq!(auth.preset_filled, ["auth.scope_qualifier"]);
    // D203: the preset leaves max_token_lifetime_s at 3600.
    assert_eq!(auth.max_token_lifetime_s, 3600);
}

#[test]
fn a_file_value_wins_over_a_preset() {
    let text = oauth(
        "subject_claim = \"sub\"\nscopes = [\"openid\"]\nclaims_supported_check = \"fail\"\nacr_values = [\"phr\"]\nuv_amr = [\"mfa\"]\n",
        &format!(
            "preset = \"entra\"\naudience = \"{API}\"\nalgorithms = [\"PS256\"]\nsubject_claim = \"sub\"\ntoken_types = [\"at+jwt\", \"JWT\"]\ntoken_id_claim = \"jti\"\nclient_id_claim = \"client_id\"\nscope_claims = [\"scope\"]\nservices = {{ clients = [\"bot\"] }}\n"
        ),
    )
    .replace(
        "mode = \"oauth\"\n",
        "mode = \"oauth\"\nmax_token_lifetime_s = 5400\nscope_qualifier = \"api://umbel/\"\n",
    );
    let config = read(&text).unwrap();
    let auth = &config.auth;
    let issuer = auth.issuer("entra").unwrap();
    assert!(
        issuer.preset_filled.is_empty(),
        "{:?}",
        issuer.preset_filled
    );
    assert_eq!(issuer.algorithms, ["PS256"]);
    assert_eq!(issuer.subject_claim, "sub");
    assert_eq!(
        issuer.profile.token_types,
        [TokenType::AtJwt, TokenType::Jwt]
    );
    assert_eq!(issuer.profile.token_id_claim, TokenIdClaim::Jti);
    assert_eq!(issuer.profile.client_id_claim, ClientIdClaim::ClientId);
    assert_eq!(issuer.profile.scope_claims, [ScopeClaim::Scope]);
    let services = issuer.services.as_ref().unwrap();
    assert_eq!(services.clients, ["bot"]);
    assert_eq!(services.claim, None);
    let person = auth.namespaces[0].person.as_ref().unwrap();
    assert!(
        person.preset_filled.is_empty(),
        "{:?}",
        person.preset_filled
    );
    assert!(person.has_standard_rule() && person.assurance.is_empty());
    assert_eq!(auth.scope_qualifier.as_deref(), Some("api://umbel/"));
    assert!(auth.preset_filled.is_empty());
    assert_eq!(auth.max_token_lifetime_s, 5400);
    // Setting any one rule key keeps the preset's rules out: here a declared rule alone.
    let config = read(&declared("", PASSKEY).replace(
        "access_tokens = true\n",
        &format!("access_tokens = true\npreset = \"entra\"\naudience = \"{API}\"\n"),
    ))
    .unwrap();
    let person = config.auth.namespaces[0].person.as_ref().unwrap();
    let names: Vec<&str> = person.assurance.iter().map(|r| r.name.as_str()).collect();
    assert_eq!(names, ["entra-passkey"]);
    assert!(
        !person
            .preset_filled
            .iter()
            .any(|key| key.ends_with(".assurance"))
    );
}

#[test]
fn entra_needs_the_api_apps_audience_on_an_access_token_issuer() {
    let error = invalid(
        &oauth("", "preset = \"entra\"\n"),
        "auth.issuers.entra.audience",
    );
    assert!(
        error
            .message()
            .contains("the entra preset needs the API app's application (client) ID"),
        "{error}"
    );
    // A login-only entra issuer takes no profile, so it needs no audience; its login still
    // takes the preset's rules, and no qualifier is made, since no access-token issuer has it.
    let config = read(
        &oauth_v(
            9,
            "",
            "preset = \"entra\"\n",
            "[auth.issuers.api]\nissuer = \"https://api.example.com\"\nnamespace = \"work\"\n",
        )
        .replace("access_tokens = true", "access_tokens = false"),
    )
    .unwrap();
    let issuer = config.auth.issuer("entra").unwrap();
    assert_eq!(issuer.profile, ClaimProfileConfig::default());
    assert_eq!(issuer.services, None);
    assert_eq!(issuer.subject_claim, "oid");
    let person = config.auth.namespaces[0].person.as_ref().unwrap();
    assert_eq!(person.assurance.len(), 2);
    assert_eq!(config.auth.scope_qualifier, None);
}

#[test]
fn the_v9_entra_example_opens() {
    let example: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("schemas/examples/workspace-config.v9.entra.json"),
        )
        .unwrap(),
    )
    .unwrap();
    let text = toml::to_string(&toml::Value::try_from(&example).unwrap()).unwrap();
    let config = read(&text).unwrap();
    let issuer = config.auth.issuer("entra").unwrap();
    assert_eq!(issuer.preset, Some(Preset::Entra));
    assert_eq!(
        config.auth.scope_qualifier.as_deref(),
        Some("https://umbel.example.com/mcp/")
    );
    assert_eq!(config.auth.max_token_lifetime_s, 5400);
}

// ── Review fixes ───────────────────────────────────────────────────────────────────────────────

#[test]
fn verified_levels_takes_declared_from_version_9_only() {
    let text = |version: u32| {
        format!(
            "config_version = {version}\n[spaces.garden]\nverified_levels = [\"verified\", \"declared\"]\n"
        )
    };
    for version in [7, 8] {
        let error = invalid(&text(version), "spaces.garden.verified_levels");
        assert!(
            error.message().contains("needs config_version = 9"),
            "{error}"
        );
    }
    let config = read(&text(9)).unwrap();
    assert_eq!(
        config.spaces[0].verified_levels,
        [AssuranceLevel::Verified, AssuranceLevel::Declared]
    );
}

#[test]
fn the_id_token_guard_compares_the_audience_only_when_jwt_is_admitted() {
    let same = format!("audience = \"{PAGE}\"\n");
    // JWT admitted: the login's client id as the audience is refused.
    invalid(
        &oauth(STANDARD, &format!("token_types = [\"JWT\"]\n{same}")),
        "auth.issuers.entra.audience",
    );
    // at+jwt only, set or by default: an ID token cannot pass, so the same audience opens.
    for issuer in [same.clone(), format!("token_types = [\"at+jwt\"]\n{same}")] {
        let config = read(&oauth(STANDARD, &issuer)).unwrap();
        assert_eq!(
            config
                .auth
                .issuer("entra")
                .unwrap()
                .profile
                .audience
                .as_deref(),
            Some(PAGE)
        );
    }
}

#[test]
fn a_preset_fills_services_and_the_qualifier_on_an_introspected_issuer() {
    let config = read(&oauth(
        STANDARD,
        "verify = \"introspection\"\nintrospection = { client_id = \"umbel\", client_secret_env = \"UMBEL_INTROSPECTION\" }\npreset = \"entra\"\n",
    ))
    .unwrap();
    let issuer = config.auth.issuer("entra").unwrap();
    // No claim profile on an introspected issuer, so no audience is required either.
    assert_eq!(issuer.profile, ClaimProfileConfig::default());
    let claim = issuer.services.as_ref().unwrap().claim.as_ref().unwrap();
    assert_eq!(
        (claim.name.as_str(), claim.value.as_str()),
        ("idtyp", "app")
    );
    assert!(
        issuer
            .preset_filled
            .contains(&"auth.issuers.entra.services".to_owned())
    );
    assert!(
        !issuer
            .preset_filled
            .iter()
            .any(|key| key.ends_with(".token_types"))
    );
    assert_eq!(
        config.auth.scope_qualifier.as_deref(),
        Some("https://umbel.example.com/mcp/")
    );
    assert_eq!(config.auth.preset_filled, ["auth.scope_qualifier"]);
}

#[test]
fn a_filled_scope_qualifier_past_255_characters_is_refused() {
    let path = format!("/{}", "p".repeat(240));
    let text = oauth(
        STANDARD,
        &format!("preset = \"entra\"\naudience = \"{API}\"\n"),
    )
    .replace(
        "public_url = \"https://umbel.example.com/mcp\"\n",
        &format!("path = \"{path}\"\npublic_url = \"https://umbel.example.com{path}\"\n"),
    );
    let error = invalid(&text, "auth.scope_qualifier");
    assert!(
        error
            .message()
            .contains("the entra preset's default, http.public_url followed by /"),
        "{error}"
    );
    // Setting it opens.
    read(&text.replace(
        "mode = \"oauth\"\n",
        "mode = \"oauth\"\nscope_qualifier = \"api://umbel/\"\n",
    ))
    .unwrap();
}

#[test]
fn no_scope_qualifier_is_made_without_an_access_token_entra_issuer() {
    // better-auth on the access-token issuer qualifies nothing.
    let config = read(&oauth(STANDARD, "preset = \"better-auth\"\n")).unwrap();
    assert_eq!(config.auth.scope_qualifier, None);
    assert!(config.auth.preset_filled.is_empty());
    // No preset at all.
    let config = read(&oauth(STANDARD, "")).unwrap();
    assert_eq!(config.auth.scope_qualifier, None);
    // A hosted mode cannot open without http.public_url: it is refused there, never at the
    // qualifier, so no qualifier is made from a missing URL.
    let error = read(
        &oauth(
            STANDARD,
            &format!("preset = \"entra\"\naudience = \"{API}\"\n"),
        )
        .replace("public_url = \"https://umbel.example.com/mcp\"\n", ""),
    )
    .expect_err("no public_url");
    assert_ne!(error.key(), Some("auth.scope_qualifier"), "{error}");
}

#[test]
fn mode_gateway_refuses_a_profiled_issuer_that_leaves_access_tokens_out() {
    for issuer in [
        "preset = \"entra\"\n".to_owned(),
        "preset = \"better-auth\"\n".to_owned(),
        "token_types = [\"JWT\"]\n".to_owned(),
        format!("audience = \"{API}\"\n"),
    ] {
        let text = gateway(STANDARD, &issuer).replace("access_tokens = false\n", "");
        let error = invalid(&text, "auth.issuers.entra.access_tokens");
        assert!(
            error
                .message()
                .contains("must be false in auth.mode = \"gateway\""),
            "{issuer}: {error}"
        );
    }
}

#[test]
fn a_person_scope_has_no_length_cap() {
    let long = "s".repeat(1000);
    let config = read(&oauth(
        &format!("{STANDARD}scopes = [\"openid\", \"{long}\"]\n"),
        "",
    ))
    .unwrap();
    let person = config.auth.namespaces[0].person.as_ref().unwrap();
    assert_eq!(person.scopes[1].len(), 1000);
}
