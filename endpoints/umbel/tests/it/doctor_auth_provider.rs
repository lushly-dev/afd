//! The doctor and the auth profiles (the auth profiles specification, 6.2 and 7.4; step U4), run
//! by `umbel workspace doctor` against `umbel-testkit-idp`: `auth.person`'s warning per declared
//! assurance rule, with and without its single-factor sentence; `auth.provider`'s notes (each
//! value a preset filled, the provider's checklist, the host-wide scope qualifier and the token
//! lifetime), its warnings (a provisional preset, an issuer reading `scope` under a qualifier, an
//! audience that is not the resource) and its pass.
use crate::support;
use std::path::Path;

use serde_json::{Value, json};
use support::hosted::PUBLIC_URL;
use support::oauth::Setup;
use support::{Scripted, cli_with};
use umbel_testkit_idp::TestIdp;

/// The person login's secret, as the test seam gives it.
const PERSON_SECRET: &str = "person-secret-canary-4d2a91";
/// An Entra API app's application (client) ID.
const API: &str = "66666666-7777-8888-9999-000000000000";
/// The person login `support::oauth::config` writes.
const DEFAULT_PERSON: &str = "person = { issuer = \"idp\", client_id = \"umbel-person-page\", client_secret_env = \"UMBEL_TEST_PERSON_SECRET\", acr_values = [\"phr\"], uv_amr = [\"pin\"] }";
/// The identity provider's `claims_supported` with `acrs`, so a rule reading it passes there.
fn with_acrs() -> Value {
    json!({ "claims_supported": ["iss", "sub", "aud", "exp", "iat", "auth_time", "nonce", "acr", "acrs", "amr"] })
}

/// A configuration version 9 `oauth` workspace over the kit (`support::oauth::config`), with
/// `person` in place of the default person login and `idp` added to the identity provider's
/// issuer table.
fn workspace(
    kit: &TestIdp,
    setup: &Setup<'_>,
    person: Option<&str>,
    idp: &str,
) -> tempfile::TempDir {
    let mut text =
        support::oauth::config(kit, setup).replace("config_version = 5", "config_version = 9");
    if let Some(person) = person {
        assert!(text.contains(DEFAULT_PERSON), "{text}");
        text = text.replace(DEFAULT_PERSON, person);
    }
    let text = text.replace(
        "access_tokens = false\n",
        &format!("access_tokens = false\n{idp}\n"),
    );
    support::workspace(&text)
}

/// One check of the report.
#[derive(Debug)]
struct Found {
    status: String,
    message: String,
    suggestion: Option<String>,
}

/// The report's checks, from `umbel workspace doctor` at the CLI of `dir` with the person login's
/// secret set.
async fn doctor(dir: &Path, kit: &TestIdp) -> Vec<Value> {
    let ca = kit.ca().certificate_pem().as_bytes().to_vec();
    let run = cli_with(
        dir,
        &["workspace", "doctor"],
        Scripted::no_terminal(),
        move |builder| {
            // The workspace's first-class commands, so the host seals and the doctor runs as a
            // sealed host's, with the kit's CA standing in for the platform's roots.
            builder
                .register(support::oauth::whoami())
                .register(support::oauth::touch())
                .with_auth_root_certificate(ca)
                .with_auth_secret("UMBEL_TEST_PERSON_SECRET", PERSON_SECRET)
        },
    )
    .await;
    let value = run.json();
    let data = if value["success"] == json!(true) {
        &value["data"]
    } else {
        &value["error"]["details"]
    };
    data["checks"]
        .as_array()
        .unwrap_or_else(|| panic!("no checks in {}", run.stdout))
        .clone()
}

fn check(checks: &[Value], id: &str) -> Found {
    let check = checks
        .iter()
        .find(|check| check["id"] == id)
        .unwrap_or_else(|| panic!("no check {id} in {checks:?}"));
    Found {
        status: check["status"].as_str().unwrap().to_owned(),
        message: check["message"].as_str().unwrap().to_owned(),
        suggestion: check["suggestion"].as_str().map(str::to_owned),
    }
}

/// Asserts that `id` has `status`, showing it otherwise.
fn expect(checks: &[Value], id: &str, status: &str) -> Found {
    let found = check(checks, id);
    assert_eq!(found.status, status, "{id}: {found:?}");
    found
}

/// 6.2's warning for the rule `name` of namespace `corp`, reading `claim` with `values`.
fn rule_warning(name: &str, claim: &str, values: &str) -> String {
    format!(
        "namespace `corp`: assurance rule `{name}` is the deployer's: Umbel cannot check that `{claim}` `{values}` means a phishing-resistant login with user verification (D115, D181). Logins it proves are recorded as level `declared`, which a space's `verified_levels` admits only where it lists `declared`."
    )
}

const SINGLE_FACTOR: &str =
    " It requires no multi-factor or user-verification method, so a single factor may pass.";

const STRICT: &str = "The standard rule (acr_values and uv_amr, without declared assurance rules) is the strict choice";

// ── 6.2: auth.person ────────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn auth_person_warns_once_per_declared_rule_with_the_single_factor_sentence_where_it_applies()
{
    let kit = TestIdp::start().await.unwrap();
    kit.identity_provider()
        .set_metadata_patch(Some(with_acrs()));
    let person = r#"[auth.namespaces.corp.person]
issuer = "idp"
client_id = "umbel-person-page"
client_secret_env = "UMBEL_TEST_PERSON_SECRET"
acr_values = ["phr"]
uv_amr = ["pin"]

[[auth.namespaces.corp.person.assurance]]
name = "entra-passkey"
acr_claim = "acrs"
acr_values = ["c1"]
amr_all = ["fido", "mfa"]

[[auth.namespaces.corp.person.assurance]]
name = "key-only"
acr_values = ["phr", "phrh"]
amr_any = ["hwk", "swk"]

[[auth.namespaces.corp.person.assurance]]
name = "key-with-pin"
acr_values = ["phr"]
amr_all = ["hwk"]
amr_any = ["pin", "fpt"]

[[auth.namespaces.corp.person.assurance]]
name = "pin-or-password"
acr_values = ["phr"]
amr_any = ["pin", "pwd"]
"#;
    let dir = workspace(&kit, &Setup::default(), Some(person), "");
    let checks = doctor(dir.path(), &kit).await;
    let found = expect(&checks, "auth.person", "warn");
    let parts: Vec<&str> = found.message.split("; ").collect();
    // A method that is multi-factor (mfa) or user-verifying (RFC 8176's six) in amr_all, or
    // every method of amr_any one of them: no single-factor sentence.
    for rule in [
        rule_warning("entra-passkey", "acrs", "c1"),
        rule_warning("key-with-pin", "acr", "phr"),
    ] {
        assert!(parts.contains(&rule.as_str()), "{rule}\n{}", found.message);
    }
    // Possession alone, or one weak method enough among amr_any: a single factor may pass.
    for rule in [
        rule_warning("key-only", "acr", "phr, phrh"),
        rule_warning("pin-or-password", "acr", "phr"),
    ] {
        let sentence = format!("{rule}{SINGLE_FACTOR}");
        assert!(
            parts.contains(&sentence.as_str()),
            "{sentence}\n{}",
            found.message
        );
    }
    assert_eq!(
        found.message.matches("assurance rule `").count(),
        4,
        "{}",
        found.message
    );
    assert_eq!(
        found.message.matches(SINGLE_FACTOR.trim()).count(),
        2,
        "{}",
        found.message
    );
    let suggestion = found.suggestion.unwrap();
    assert!(suggestion.contains(STRICT), "{suggestion}");
}

#[tokio::test]
async fn auth_person_with_the_standard_rule_alone_names_no_rule() {
    let kit = TestIdp::start().await.unwrap();
    let dir = workspace(&kit, &Setup::default(), None, "");
    let checks = doctor(dir.path(), &kit).await;
    let found = expect(&checks, "auth.person", "pass");
    assert!(!found.message.contains("assurance rule"), "{found:?}");
}

#[tokio::test]
async fn a_declared_rule_never_fails_auth_person() {
    // Only declared rules (no standard rule): the warning alone, never a failure.
    let kit = TestIdp::start().await.unwrap();
    kit.identity_provider()
        .set_metadata_patch(Some(with_acrs()));
    let person = r#"[auth.namespaces.corp.person]
issuer = "idp"
client_id = "umbel-person-page"
client_secret_env = "UMBEL_TEST_PERSON_SECRET"

[[auth.namespaces.corp.person.assurance]]
name = "password"
acr_values = ["phr"]
amr_all = ["pwd"]
"#;
    let dir = workspace(&kit, &Setup::default(), Some(person), "");
    let checks = doctor(dir.path(), &kit).await;
    let found = expect(&checks, "auth.person", "warn");
    assert_eq!(
        found.message,
        format!("{}{SINGLE_FACTOR}", rule_warning("password", "acr", "phr"))
    );
}

// ── 7.4: auth.provider ──────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn without_a_preset_auth_provider_follows_auth_issuers_and_passes_with_no_notes() {
    let kit = TestIdp::start().await.unwrap();
    let dir = workspace(&kit, &Setup::default(), None, "");
    let checks = doctor(dir.path(), &kit).await;
    let ids: Vec<&str> = checks.iter().map(|c| c["id"].as_str().unwrap()).collect();
    let at = ids.iter().position(|id| *id == "auth.issuers").unwrap();
    assert_eq!(ids[at + 1], "auth.provider", "{ids:?}");
    let found = expect(&checks, "auth.provider", "pass");
    assert_eq!(found.message, "No issuer names a preset");
    assert_eq!(found.suggestion, None);
}

#[tokio::test]
async fn better_auth_notes_what_it_filled_and_its_checklist_and_warns_that_it_is_provisional() {
    let kit = TestIdp::start().await.unwrap();
    let setup = Setup {
        issuer: "preset = \"better-auth\"",
        ..Setup::default()
    };
    let dir = workspace(&kit, &setup, None, "");
    let checks = doctor(dir.path(), &kit).await;
    let found = expect(&checks, "auth.provider", "warn");
    let message = &found.message;
    assert!(
        message.starts_with("preset better-auth is provisional: passkey acr and amr claims are not yet confirmed against a released Better Auth 1.8+ deployment; "),
        "{message}"
    );
    assert!(
        message.contains("issuer `as`: the better-auth preset filled auth.issuers.as.subject_claim = \"sub\", auth.issuers.as.algorithms = [\"EdDSA\"], auth.issuers.as.token_types = [\"at+jwt\"], auth.issuers.as.token_id_claim = \"jti\", auth.issuers.as.client_id_claim = \"client_id\", auth.issuers.as.scope_claims = [\"scope\"]; "),
        "{message}"
    );
    assert!(
        message.contains("issuer `as`: confirm at Better Auth what Umbel cannot see: (1) version 1.8 or later, whose `authenticationContext` reports `acr` and `amr`; (2) the `jwt()` plugin on and `disableJwtPlugin` unset, so access tokens are JWTs; "),
        "{message}"
    );
    for item in [
        "(3) a `resources` entry for `http.public_url` whose `allowedScopes` are the Umbel scopes, without `openid`, so `aud` has one value",
        "(4) `authenticationContext.acrValuesSupported` listing `phr`, and `resolve` returning `phr` with `amr` `[\"mfa\"]` only for a passkey sign-in whose user verification was checked",
        "(5) the passkey plugin with `authenticatorSelection.userVerification = \"required\"`",
        "(6) `advertisedMetadata.claims_supported` listing `acr`, `amr` and `auth_time`",
        "(7) `pairwiseSecret` unset, so `sub` is public",
        "(8) the person-page client registered as a confidential client with the page's redirect URI",
    ] {
        assert!(message.contains(item), "{item}\n{message}");
    }
    // Neither 4's scope case, an audience, the qualifier nor the lifetime: better-auth fills none.
    for absent in [
        "reads `scope`",
        "audience",
        "scope_qualifier",
        "max_token_lifetime_s",
    ] {
        assert!(!message.contains(absent), "{absent}\n{message}");
    }
    assert_eq!(message.matches("is provisional").count(), 1, "{message}");
}

#[tokio::test]
async fn entra_notes_its_logins_the_qualifier_and_the_lifetime_and_warns_for_its_audience() {
    let kit = TestIdp::start().await.unwrap();
    let issuer = format!("preset = \"entra\"\naudience = \"{API}\"");
    let setup = Setup {
        issuer: &issuer,
        ..Setup::default()
    };
    // The person login sets no rule, so the identity provider's entra preset fills its rules.
    let person = "person = { issuer = \"idp\", client_id = \"umbel-person-page\", client_secret_env = \"UMBEL_TEST_PERSON_SECRET\" }";
    let dir = workspace(&kit, &setup, Some(person), "preset = \"entra\"");
    let checks = doctor(dir.path(), &kit).await;
    let found = expect(&checks, "auth.provider", "warn");
    let message = &found.message;
    // Warnings first, in issuer order: the provisional preset (once for two issuers, at `idp`,
    // the first), then the audience of `as`.
    assert!(
        message.starts_with(&format!(
            "preset entra is provisional: section 9 of the auth profiles specification lists what is not yet confirmed against a real tenant; issuer `as`'s tokens are for audience `{API}`, not the resource; the binding to this resource holds only while that API registration serves this resource alone; "
        )),
        "{message}"
    );
    assert_eq!(message.matches("is provisional").count(), 1, "{message}");
    // `as` reads scp and roles, as entra fills: no scope warning.
    assert!(!message.contains("reads `scope`"), "{message}");
    // What each issuer's preset filled, the person login's with its issuer's.
    assert!(
        message.contains("issuer `idp`: the entra preset filled auth.issuers.idp.subject_claim = \"oid\", auth.issuers.idp.algorithms = [\"RS256\"], auth.namespaces.corp.person.subject_claim = \"oid\", auth.namespaces.corp.person.scopes = [\"openid\", \"profile\"], auth.namespaces.corp.person.claims_supported_check = \"warn\", auth.namespaces.corp.person.assurance = [{ name = \"entra-passkey\", acr_claim = \"acrs\", acr_values = [\"c1\"], amr_all = [\"fido\", \"mfa\"] }, { name = \"entra-hello\", acr_claim = \"acrs\", acr_values = [\"c1\"], amr_all = [\"hwk\", \"ngcmfa\", \"mfa\"] }]; "),
        "{message}"
    );
    assert!(
        message.contains("issuer `as`: the entra preset filled auth.issuers.as.subject_claim = \"oid\", auth.issuers.as.algorithms = [\"RS256\"], auth.issuers.as.services = { claim = { name = \"idtyp\", value = \"app\" } }, auth.issuers.as.token_types = [\"JWT\"], auth.issuers.as.token_id_claim = \"uti\", auth.issuers.as.client_id_claim = \"azp\", auth.issuers.as.scope_claims = [\"scp\", \"roles\"]; "),
        "{message}"
    );
    assert!(
        !message.contains(".audience ="),
        "a preset never fills audience: {message}"
    );
    for alias in ["as", "idp"] {
        assert!(
            message.contains(&format!("issuer `{alias}`: confirm at Microsoft Entra ID what Umbel cannot see: (1) the API app registration: `requestedAccessTokenVersion = 2`; Application ID URI equal to `http.public_url`, with no trailing slash and a verified domain; one exposed scope per Umbel scope; the optional claim `idtyp`; (2) the person-login app: a separate registration (3.2); optional claims `auth_time` and `amr`; ")),
            "{alias}\n{message}"
        );
    }
    for item in [
        "(3) a Conditional Access authentication context (`c1` by default) whose policy requires the built-in Phishing-resistant MFA strength, with sign-in frequency \"every time\"",
        "(4) passkeys (FIDO2) enabled with user verification required",
        "(5) the API app has no redirect URIs, so no ID token is issued to it (2.1, rule 7)",
        "(6) MCP clients pre-registered or pre-authorised (Entra offers neither dynamic registration nor client metadata documents)",
        "(7) set `[auth] max_token_lifetime_s = 5400` explicitly in `umbel.toml` when Entra's 60 to 90 minute tokens are used (D203: the `entra` preset no longer raises the host-wide limit on its own)",
        "(8) no continuous access evaluation (`xms_cc`) on the API app, whose long-lived tokens exceed `max_token_lifetime_s`",
    ] {
        assert_eq!(message.matches(item).count(), 2, "{item}\n{message}");
    }
    // 7.2: the qualifier the preset filled applies to every issuer; D203: the lifetime stays.
    assert!(
        message.contains(&format!(
            "the entra (issuer `as`) preset filled auth.scope_qualifier = \"{PUBLIC_URL}/\", http.public_url followed by /; it applies to every issuer, so every scope Umbel publishes is qualified by it"
        )),
        "{message}"
    );
    assert!(
        message.ends_with("; auth.max_token_lifetime_s is 3600: the entra preset does not raise it (D203), and Entra's tokens live 60 to 90 minutes, so one living longer than 3600 seconds is refused; set it to 5400 explicitly to admit the full range"),
        "{message}"
    );
    // 6.2 for the rules the preset filled: each requires mfa, so no single-factor sentence.
    let found = check(&checks, "auth.person");
    for rule in ["entra-passkey", "entra-hello"] {
        let warning = rule_warning(rule, "acrs", "c1");
        assert!(
            found.message.split("; ").any(|part| part == warning),
            "{warning}\n{found:?}"
        );
    }
    assert!(!found.message.contains(SINGLE_FACTOR.trim()), "{found:?}");
}

#[tokio::test]
async fn a_scope_qualifier_warns_for_an_issuer_reading_scope_and_passes_once_it_reads_scp() {
    let kit = TestIdp::start().await.unwrap();
    let setup = Setup {
        auth: "scope_qualifier = \"api://umbel/\"",
        ..Setup::default()
    };
    let dir = workspace(&kit, &setup, None, "");
    let checks = doctor(dir.path(), &kit).await;
    let found = expect(&checks, "auth.provider", "warn");
    // 4's case holds without a preset; the login-only identity provider reads no access token.
    assert_eq!(
        found.message,
        "issuer `as` reads `scope`; clients now request qualified scopes, so its tokens must carry qualified or bare Umbel scopes"
    );
    assert!(found.suggestion.is_some());

    // Reading scp, with an audience that is the resource itself: nothing to warn.
    let issuer = format!(
        "algorithms = [\"ES256\", \"RS256\"]\nscope_claims = [\"scp\"]\naudience = \"{PUBLIC_URL}\""
    );
    let setup = Setup {
        auth: "scope_qualifier = \"api://umbel/\"",
        issuer: &issuer,
        ..Setup::default()
    };
    let dir = workspace(&kit, &setup, None, "");
    let checks = doctor(dir.path(), &kit).await;
    let found = expect(&checks, "auth.provider", "pass");
    assert_eq!(found.message, "No issuer names a preset");
}

#[tokio::test]
async fn an_entra_issuer_setting_every_key_reports_only_the_qualifier_its_preset_filled() {
    let kit = TestIdp::start().await.unwrap();
    // `as` sets each key the entra preset fills, so the preset fills only `auth.scope_qualifier`.
    let issuer = format!(
        "preset = \"entra\"\naudience = \"{API}\"\nsubject_claim = \"oid\"\nalgorithms = [\"RS256\"]\nservices = {{ claim = {{ name = \"idtyp\", value = \"app\" }} }}\ntoken_types = [\"JWT\"]\ntoken_id_claim = \"uti\"\nclient_id_claim = \"azp\"\nscope_claims = [\"scp\", \"roles\"]"
    );
    let setup = Setup {
        issuer: &issuer,
        ..Setup::default()
    };
    let dir = workspace(&kit, &setup, None, "");
    let checks = doctor(dir.path(), &kit).await;
    let message = expect(&checks, "auth.provider", "warn").message;
    assert!(
        message.contains("issuer `as`: the entra preset filled none of this issuer's or its person logins' keys, since the file sets each; "),
        "{message}"
    );
    assert!(
        message.contains(&format!(
            "the entra (issuer `as`) preset filled auth.scope_qualifier = \"{PUBLIC_URL}/\""
        )),
        "{message}"
    );
}

#[tokio::test]
async fn an_issuer_without_a_preset_is_warned_for_an_audience_that_is_not_the_resource() {
    let kit = TestIdp::start().await.unwrap();
    let issuer = "algorithms = [\"ES256\", \"RS256\"]\naudience = \"api://another\"";
    let setup = Setup {
        issuer,
        ..Setup::default()
    };
    let dir = workspace(&kit, &setup, None, "");
    let checks = doctor(dir.path(), &kit).await;
    let found = expect(&checks, "auth.provider", "warn");
    assert_eq!(
        found.message,
        "issuer `as`'s tokens are for audience `api://another`, not the resource; the binding to this resource holds only while that API registration serves this resource alone"
    );
}
