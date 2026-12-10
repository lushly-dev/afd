//! Auth profiles step U2 (the auth profiles specification, sections 3.3, 4 and 10): per-issuer
//! claim profiles and `[auth] scope_qualifier` end to end through the HTTP surface with
//! `umbel-testkit-idp` (`TokenBuilder::header_member`, `claim`, `without_claim`).
//!
//! Covers:
//! - an Entra-shaped token (`typ: "JWT"`, GUID `aud`, `uti`, `azp`, `oid` subject mapping, `scp`
//!   and `roles`, bare and qualified scopes) admitted and mapped by `oid`, plus an app-only
//!   (`idtyp = "app"`) service token;
//! - an explicit claim profile with `appid` and a custom `scope_qualifier`;
//! - ID-token shapes (no scope claim; `roles` with `nonce`, `at_hash` or `c_hash`; wrong
//!   audience) and profile mismatches (`typ`, missing `uti`/`azp`, malformed `roles`) refused;
//! - qualified `scopes_supported` at both well-known paths, qualified 401 and 403 challenges
//!   (both layer 6's `TokenGate` and AFD's pre-dispatch 403), and qualified `INSUFFICIENT_SCOPE`
//!   from Umbel's registry-side `scope_gate`;
//! - an introspected opaque token carrying qualified scopes under `auth.scope_qualifier`;
//! - an issuer without profile settings refusing the same Entra-shaped token exactly as before.

use std::sync::Arc;

use afd::{Actor, ActorKind, Credentials, ManualClock};
use serde_json::{Value, json};
use umbel::{Host, HostBuilder};
use umbel_testkit_idp::{Algorithm, Client as KitClient, TestIdp, TokenBuilder};

use crate::support;
use crate::support::hosted::{Client, METADATA_PATHS, PUBLIC_URL, Reply, Served};
use crate::support::oauth::{modern, now_ms, touch, whoami};

const ENTRA_API_AUDIENCE: &str = "66666666-7777-8888-9999-000000000000";
const ENTRA_QUALIFIER: &str = "https://127.0.0.1/mcp/";

struct ServedHost {
    kit: TestIdp,
    _dir: tempfile::TempDir,
    host: Host,
    _served: Served,
    client: Client,
    clock: ManualClock,
}

impl ServedHost {
    async fn start(
        config_text: impl FnOnce(&TestIdp) -> String,
        configure_kit: impl FnOnce(&TestIdp),
        configure_host: impl FnOnce(HostBuilder) -> HostBuilder,
    ) -> Self {
        let kit = TestIdp::start().await.unwrap();
        configure_kit(&kit);
        let dir = support::workspace(&config_text(&kit));
        let clock = afd::fixed_clock(now_ms());
        let host = configure_host(
            HostBuilder::open(dir.path())
                .unwrap()
                .with_auth_root_certificate(kit.ca().certificate_pem().as_bytes().to_vec())
                .with_auth_clock(clock.clone())
                .register(whoami())
                .register(touch()),
        )
        .seal()
        .unwrap();
        let served = Served::start(&host).await;
        let client = Client::plain(served.address);
        Self {
            kit,
            _dir: dir,
            host,
            _served: served,
            client,
            clock,
        }
    }

    fn now_s(&self) -> i64 {
        afd::Clock::now(&self.clock).div_euclid(1000)
    }

    async fn call(&self, token: Option<&str>, tool: &str, arguments: Value) -> Reply {
        modern(
            &self.client,
            "tools/call",
            json!({ "name": tool, "arguments": arguments }),
            token,
        )
        .await
    }

    async fn result(&self, token: &str, tool: &str, arguments: Value) -> Value {
        let reply = self.call(Some(token), tool, arguments).await;
        assert_eq!(reply.status, 200, "{}", reply.text);
        reply.json()["result"]["structuredContent"].clone()
    }

    async fn whoami(&self, token: &str) -> Value {
        let result = self.result(token, "fixture-whoami", json!({})).await;
        assert_eq!(result["success"], json!(true), "{result}");
        result["data"].clone()
    }
}

/// Build an Entra-shaped JWT access token from `role` (`authorization_server` or
/// `identity_provider`), ready for callers to tweak or sign.
fn entra_token(
    builder: TokenBuilder,
    now_s: i64,
    scp: Option<&str>,
    roles: Option<&[&str]>,
) -> TokenBuilder {
    let mut token = builder
        .algorithm(Algorithm::RS256)
        .header_member("typ", json!("JWT"))
        .issued_at(now_s)
        .lifetime(300)
        .subject("pairwise-sub-ignored-when-oid-is-used")
        .without_claim("jti")
        .without_claim("client_id")
        .without_claim("scope")
        .claim("uti", json!("uti-entra-001"))
        .claim("azp", json!("entra-client-app"))
        .claim("oid", json!("oid-ada-42"));
    if let Some(scp) = scp {
        token = token.claim("scp", json!(scp));
    }
    if let Some(roles) = roles {
        token = token.claim("roles", json!(roles));
    }
    token
}

fn entra_config(kit: &TestIdp, extra_issuers: &str) -> String {
    format!(
        r#"config_version = 10
default_space = "main"

[principal]
local_id = "work/ada"

[mcp]
first_class_tools = ["fixture-whoami", "fixture-touch", "event-list"]

[http]
public_url = "{PUBLIC_URL}"
allowed_hosts = ["127.0.0.1"]

[auth]
mode = "oauth"

[auth.namespaces.work]

[auth.issuers.entra]
preset = "entra"
issuer = "{issuer}"
namespace = "work"
audience = "{ENTRA_API_AUDIENCE}"

{extra_issuers}

[spaces.main]

[spaces.alpha]
readers = ["human:work/oid-ada-42"]
"#,
        issuer = kit.authorization_server().issuer(),
    )
}

fn www_authenticate(reply: &Reply) -> &str {
    reply
        .headers
        .get("www-authenticate")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
}

#[tokio::test]
async fn entra_shaped_person_and_service_tokens_are_admitted_and_mapped() {
    let served = ServedHost::start(|kit| entra_config(kit, ""), |_| {}, |b| b).await;

    // Entra-shaped person token: typ=JWT, GUID aud, uti, azp, oid subject mapping,
    // bare scope in `scp` and qualified + duplicate scope in `roles`.
    let person_token = entra_token(
        served
            .kit
            .authorization_server()
            .access_token(ENTRA_API_AUDIENCE),
        served.now_s(),
        Some("umbel:read"),
        Some(&[
            "https://127.0.0.1/mcp/umbel:read",
            "https://127.0.0.1/mcp/umbel:write:alpha",
        ]),
    )
    .sign();

    let who = served.whoami(&person_token).await;
    assert_eq!(who["actor"]["kind"], json!("agent"));
    assert_eq!(who["actor"]["id"], json!("work/entra-client-app"));
    assert_eq!(who["actor"]["onBehalfOf"], json!("work/oid-ada-42"));
    assert_eq!(
        who["principal"]["actor"]["id"],
        json!("work/entra-client-app")
    );
    assert_eq!(
        who["principal"]["actor"]["onBehalfOf"],
        json!("work/oid-ada-42")
    );
    assert_eq!(who["credentials"]["clientId"], json!("entra-client-app"));
    assert_eq!(who["credentials"]["resource"], json!(PUBLIC_URL));
    assert_eq!(
        who["credentials"]["scopes"],
        json!(["umbel:read", "umbel:write:alpha"])
    );

    // `auth-show` sees the bare scopes after the qualifier is stripped, and space `alpha`
    // reflects the write scope carried in `roles`.
    let shown = served
        .result(
            &person_token,
            "afd-call",
            json!({ "command": "auth-show", "input": {} }),
        )
        .await;
    assert_eq!(shown["success"], json!(true), "{shown}");
    assert_eq!(
        shown["data"]["scopes"],
        json!(["umbel:read", "umbel:write:alpha"])
    );
    assert_eq!(shown["data"]["spaces"]["alpha"], json!(["read", "write"]));

    // Qualified scope in `scp` alone also works and strips the qualifier cleanly.
    let qualified_scp = entra_token(
        served
            .kit
            .authorization_server()
            .access_token(ENTRA_API_AUDIENCE),
        served.now_s(),
        Some("https://127.0.0.1/mcp/umbel:read https://127.0.0.1/mcp/umbel:write:main"),
        None,
    )
    .sign();
    let touched = served
        .result(&qualified_scp, "fixture-touch", json!({}))
        .await;
    assert_eq!(touched["success"], json!(true), "{touched}");

    // App-only service token (preset fills services.claim = { name = "idtyp", value = "app" }),
    // carrying scopes in `roles` only and no `oid`.
    let service_token = entra_token(
        served
            .kit
            .authorization_server()
            .access_token(ENTRA_API_AUDIENCE),
        served.now_s(),
        None,
        Some(&["umbel:read", "umbel:write"]),
    )
    .without_claim("oid")
    .claim("azp", json!("build-service"))
    .claim("idtyp", json!("app"))
    .sign();

    let svc = served.whoami(&service_token).await;
    assert_eq!(svc["actor"]["kind"], json!("service"));
    assert_eq!(svc["actor"]["id"], json!("work/build-service"));
    assert!(svc["actor"]["onBehalfOf"].is_null(), "{svc}");
    assert_eq!(
        svc["credentials"]["scopes"],
        json!(["umbel:read", "umbel:write"])
    );
}

#[tokio::test]
async fn explicit_profile_supports_appid_both_token_types_and_custom_qualifier() {
    let served = ServedHost::start(
        |kit| {
            format!(
                r#"config_version = 10
default_space = "main"

[principal]
local_id = "corp/ada"

[mcp]
first_class_tools = ["fixture-whoami", "fixture-touch", "event-list"]

[http]
public_url = "{PUBLIC_URL}"
allowed_hosts = ["127.0.0.1"]

[auth]
mode = "oauth"
scope_qualifier = "api://umbel/"

[auth.namespaces.corp]

[auth.issuers.custom]
issuer = "{issuer}"
namespace = "corp"
algorithms = ["ES256"]
token_types = ["at+jwt", "JWT"]
audience = "api://umbel-v1"
token_id_claim = "uti"
client_id_claim = "appid"
scope_claims = ["scp"]

[spaces.main]
"#,
                issuer = kit.authorization_server().issuer(),
            )
        },
        |_| {},
        |b| b,
    )
    .await;

    for typ in ["JWT", "at+jwt"] {
        let token = served
            .kit
            .authorization_server()
            .access_token("api://umbel-v1")
            .algorithm(Algorithm::ES256)
            .header_member("typ", json!(typ))
            .issued_at(served.now_s())
            .lifetime(300)
            .subject("ada")
            .without_claim("jti")
            .without_claim("client_id")
            .without_claim("scope")
            .claim("uti", json!("uti-v1-1"))
            .claim("appid", json!("v1-app-id"))
            .claim("scp", json!("api://umbel/umbel:read"))
            .sign();
        let who = served.whoami(&token).await;
        assert_eq!(who["actor"]["id"], json!("corp/v1-app-id"), "typ={typ}");
        assert_eq!(who["actor"]["onBehalfOf"], json!("corp/ada"), "typ={typ}");
        assert_eq!(who["credentials"]["clientId"], json!("v1-app-id"));
        assert_eq!(who["credentials"]["scopes"], json!(["umbel:read"]));
    }
}

#[tokio::test]
async fn id_token_shapes_and_profile_mismatches_are_refused() {
    let served = ServedHost::start(|kit| entra_config(kit, ""), |_| {}, |b| b).await;
    let base = || {
        entra_token(
            served
                .kit
                .authorization_server()
                .access_token(ENTRA_API_AUDIENCE),
            served.now_s(),
            Some("umbel:read"),
            Some(&["umbel:write"]),
        )
    };

    // Positive baseline: the unmutated helper token is admitted so each 401 below is caused by
    // its single mutation.
    let baseline = served.whoami(&base().sign()).await;
    assert_eq!(baseline["actor"]["onBehalfOf"], json!("work/oid-ada-42"));

    let cases: [(&str, String); 10] = [
        // ID token with no scope claim at all (neither `scp` nor `roles`).
        (
            "id-token-no-scopes",
            entra_token(
                served
                    .kit
                    .authorization_server()
                    .access_token(ENTRA_API_AUDIENCE),
                served.now_s(),
                None,
                None,
            )
            .sign(),
        ),
        // ID token carrying `roles` plus `nonce`, `at_hash` or `c_hash`.
        (
            "id-token-roles-with-nonce",
            entra_token(
                served
                    .kit
                    .authorization_server()
                    .access_token(ENTRA_API_AUDIENCE),
                served.now_s(),
                None,
                Some(&["umbel:read"]),
            )
            .claim("nonce", json!("login-nonce-1"))
            .sign(),
        ),
        (
            "id-token-roles-with-at-hash",
            entra_token(
                served
                    .kit
                    .authorization_server()
                    .access_token(ENTRA_API_AUDIENCE),
                served.now_s(),
                None,
                Some(&["umbel:read"]),
            )
            .claim("at_hash", json!("at-hash-value"))
            .sign(),
        ),
        (
            "id-token-roles-with-c-hash",
            entra_token(
                served
                    .kit
                    .authorization_server()
                    .access_token(ENTRA_API_AUDIENCE),
                served.now_s(),
                None,
                Some(&["umbel:read"]),
            )
            .claim("c_hash", json!("c-hash-value"))
            .sign(),
        ),
        // Wrong audience (e.g. `PUBLIC_URL` or the person-login app's client id).
        (
            "wrong-audience-public-url",
            entra_token(
                served.kit.authorization_server().access_token(PUBLIC_URL),
                served.now_s(),
                Some("umbel:read"),
                None,
            )
            .sign(),
        ),
        // Wrong typ (`at+jwt` when `token_types = ["JWT"]`).
        (
            "wrong-typ-at-jwt",
            base().header_member("typ", json!("at+jwt")).sign(),
        ),
        // Missing `uti`, even when `jti` is present.
        (
            "missing-uti-with-jti",
            base()
                .without_claim("uti")
                .claim("jti", json!("jti-ignored"))
                .sign(),
        ),
        // Missing `azp`, even when `client_id` is present.
        (
            "missing-azp-with-client-id",
            base()
                .without_claim("azp")
                .claim("client_id", json!("client-ignored"))
                .sign(),
        ),
        // Malformed `roles` (string instead of array of strings).
        (
            "malformed-roles-string",
            base().claim("roles", json!("umbel:read")).sign(),
        ),
        // Person token without `oid` (subject_claim filled by `entra` preset).
        ("missing-oid-subject", base().without_claim("oid").sign()),
    ];

    for (label, token) in cases {
        let reply = served.call(Some(&token), "fixture-whoami", json!({})).await;
        assert_eq!(reply.status, 401, "{label}: {}", reply.text);
        let challenge = www_authenticate(&reply);
        assert!(
            challenge.contains("error=\"invalid_token\""),
            "{label}: {challenge}"
        );
        assert!(
            challenge.contains(&format!("scope=\"{ENTRA_QUALIFIER}umbel:read\"")),
            "{label}: {challenge}"
        );
    }
}

#[tokio::test]
async fn metadata_challenges_and_insufficient_scope_are_qualified() {
    let served = ServedHost::start(|kit| entra_config(kit, ""), |_| {}, |b| b).await;
    let qualified_read = format!("{ENTRA_QUALIFIER}umbel:read");
    let qualified_write_main = format!("{ENTRA_QUALIFIER}umbel:write:main");

    // Both well-known protected-resource metadata paths publish qualified scopes_supported.
    for path in METADATA_PATHS {
        let reply = served.client.get(path, &[]).await;
        assert_eq!(reply.status, 200, "{path}: {}", reply.text);
        let doc = reply.json();
        assert_eq!(doc["resource"], json!(PUBLIC_URL), "{path}: {doc}");
        assert_eq!(
            doc["scopes_supported"],
            json!([qualified_read]),
            "{path}: {doc}"
        );
    }

    // 401 without a token names the qualified read scope.
    let unauth = served.call(None, "fixture-whoami", json!({})).await;
    assert_eq!(unauth.status, 401, "{}", unauth.text);
    assert!(
        www_authenticate(&unauth).contains(&format!("scope=\"{qualified_read}\"")),
        "{}",
        www_authenticate(&unauth)
    );

    // Layer 6 TokenGate 403 (`tools/list` bypasses AFD's per-command pre-dispatch check and hits
    // `TokenGate` directly for a valid Entra-shaped token with empty `scp`, so no Umbel scope).
    let no_umbel_scope = entra_token(
        served
            .kit
            .authorization_server()
            .access_token(ENTRA_API_AUDIENCE),
        served.now_s(),
        Some(""),
        None,
    )
    .sign();
    let gate_403 = modern(
        &served.client,
        "tools/list",
        json!({}),
        Some(&no_umbel_scope),
    )
    .await;
    assert_eq!(gate_403.status, 403, "{}", gate_403.text);
    let gate_challenge = www_authenticate(&gate_403);
    assert!(
        gate_challenge.contains("error=\"insufficient_scope\""),
        "{gate_challenge}"
    );
    assert!(
        gate_challenge.contains(&format!("scope=\"{qualified_read}\"")),
        "{gate_challenge}"
    );
    let gate_body = gate_403.json();
    assert_eq!(gate_body["error"], json!("INSUFFICIENT_SCOPE"));
    assert!(
        gate_body["suggestion"]
            .as_str()
            .unwrap()
            .contains(&qualified_read),
        "{gate_body}"
    );

    // AFD pre-dispatch 403 (read-only token calling a mutation in `main`).
    let read_only = entra_token(
        served
            .kit
            .authorization_server()
            .access_token(ENTRA_API_AUDIENCE),
        served.now_s(),
        Some("umbel:read"),
        None,
    )
    .sign();
    let pre_403 = served
        .call(Some(&read_only), "fixture-touch", json!({}))
        .await;
    assert_eq!(pre_403.status, 403, "{}", pre_403.text);
    let pre_challenge = www_authenticate(&pre_403);
    assert!(
        pre_challenge.contains("error=\"insufficient_scope\""),
        "{pre_challenge}"
    );
    assert!(
        pre_challenge.contains(&format!("scope=\"{qualified_write_main}\"")),
        "{pre_challenge}"
    );
    let pre_body = pre_403.json();
    assert_eq!(pre_body["error"], json!("INSUFFICIENT_SCOPE"));
    assert!(
        pre_body["suggestion"]
            .as_str()
            .unwrap()
            .contains(&qualified_write_main),
        "{pre_body}"
    );

    // Registry-side `scope_gate` INSUFFICIENT_SCOPE carries qualified `details.scopes` and suggestion.
    let mut context = served.host.context(
        Actor::new(ActorKind::Agent)
            .with_id("work/entra-client-app")
            .with_on_behalf_of("work/oid-ada-42"),
    );
    context.credentials = Some(Arc::new(
        Credentials::new(
            served.kit.authorization_server().issuer(),
            "pairwise-sub",
            "entra-client-app",
            PUBLIC_URL,
            1,
            i64::MAX,
        )
        .with_scopes(["umbel:read"]),
    ));
    let held = served
        .host
        .registry()
        .execute("fixture-touch", json!({}), Some(context))
        .await;
    let error = held.error.unwrap();
    assert_eq!(error.code, "INSUFFICIENT_SCOPE");
    assert_eq!(
        error.details.unwrap()["scopes"],
        json!([qualified_write_main])
    );
    assert!(
        error.suggestion.unwrap().contains(&qualified_write_main),
        "scope_gate suggestion must name the qualified scope"
    );
}

#[tokio::test]
async fn introspection_strips_scope_qualifier_from_opaque_tokens() {
    let secret = "introspection-test-secret";
    let served = ServedHost::start(
        |kit| {
            format!(
                r#"config_version = 10
default_space = "main"

[principal]
local_id = "corp/ada"

[mcp]
first_class_tools = ["fixture-whoami", "fixture-touch", "event-list"]

[http]
public_url = "{PUBLIC_URL}"
allowed_hosts = ["127.0.0.1"]

[auth]
mode = "oauth"
scope_qualifier = "https://127.0.0.1/mcp/"

[auth.namespaces.corp]

[auth.issuers.as]
issuer = "{issuer}"
namespace = "corp"
verify = "introspection"
introspection = {{ client_id = "umbel-rs", client_secret_env = "UMBEL_TEST_INTRO_SECRET" }}

[spaces.main]
"#,
                issuer = kit.authorization_server().issuer(),
            )
        },
        |kit| {
            kit.authorization_server()
                .register_client(KitClient::confidential("umbel-rs", secret).introspection());
        },
        |builder| builder.with_auth_secret("UMBEL_TEST_INTRO_SECRET", secret),
    )
    .await;

    let opaque = served
        .kit
        .authorization_server()
        .opaque_token(PUBLIC_URL)
        .issued_at(served.now_s())
        .lifetime(300)
        .subject("ada")
        .scopes(["https://127.0.0.1/mcp/umbel:read"])
        .sign();
    let who = served.whoami(&opaque).await;
    assert_eq!(who["actor"]["onBehalfOf"], json!("corp/ada"));
    assert_eq!(who["credentials"]["scopes"], json!(["umbel:read"]));
}

#[tokio::test]
async fn an_issuer_without_profile_settings_refuses_the_entra_shaped_token_as_before() {
    // 1. Standalone default issuer (no profile settings, no scope_qualifier).
    let default_host = ServedHost::start(
        |kit| {
            format!(
                r#"config_version = 10
default_space = "main"

[principal]
local_id = "corp/ada"

[mcp]
first_class_tools = ["fixture-whoami", "fixture-touch", "event-list"]

[http]
public_url = "{PUBLIC_URL}"
allowed_hosts = ["127.0.0.1"]

[auth]
mode = "oauth"

[auth.namespaces.corp]

[auth.issuers.as]
issuer = "{issuer}"
namespace = "corp"
algorithms = ["RS256", "ES256"]

[spaces.main]
"#,
                issuer = kit.authorization_server().issuer(),
            )
        },
        |_| {},
        |b| b,
    )
    .await;

    let entra_shaped = entra_token(
        default_host
            .kit
            .authorization_server()
            .access_token(ENTRA_API_AUDIENCE),
        default_host.now_s(),
        Some("umbel:read"),
        None,
    )
    .sign();
    let refused = default_host
        .call(Some(&entra_shaped), "fixture-whoami", json!({}))
        .await;
    assert_eq!(refused.status, 401, "{}", refused.text);
    // Metadata and 401 challenge remain bare.
    assert!(
        www_authenticate(&refused).contains("scope=\"umbel:read\""),
        "{}",
        www_authenticate(&refused)
    );
    let doc = default_host.client.get(METADATA_PATHS[0], &[]).await.json();
    assert_eq!(doc["scopes_supported"], json!(["umbel:read"]));

    // Standard RFC 9068 token still works on the default issuer.
    let standard = default_host
        .kit
        .authorization_server()
        .access_token(PUBLIC_URL)
        .issued_at(default_host.now_s())
        .lifetime(300)
        .subject("ada")
        .scopes(["umbel:read"])
        .sign();
    assert_eq!(
        default_host.whoami(&standard).await["actor"]["onBehalfOf"],
        json!("corp/ada")
    );

    // 2. Multi-issuer host: an `entra` issuer beside a default-profile issuer.
    // The Entra profile applies only to the `entra` issuer; the default-profile issuer still
    // refuses an Entra-shaped token, while accepting its own RFC 9068 tokens (bare or qualified).
    let mixed = ServedHost::start(
        |kit| {
            let extra = format!(
                r#"[auth.issuers.plain]
issuer = "{idp}"
namespace = "work"
algorithms = ["RS256", "ES256"]
"#,
                idp = kit.identity_provider().issuer(),
            );
            entra_config(kit, &extra)
        },
        |_| {},
        |b| b,
    )
    .await;

    let entra_from_entra = entra_token(
        mixed
            .kit
            .authorization_server()
            .access_token(ENTRA_API_AUDIENCE),
        mixed.now_s(),
        Some("umbel:read"),
        None,
    )
    .sign();
    let entra_who = mixed.whoami(&entra_from_entra).await;
    assert_eq!(entra_who["actor"]["onBehalfOf"], json!("work/oid-ada-42"));
    assert_eq!(entra_who["credentials"]["scopes"], json!(["umbel:read"]));

    let entra_from_plain = entra_token(
        mixed
            .kit
            .identity_provider()
            .access_token(ENTRA_API_AUDIENCE),
        mixed.now_s(),
        Some("umbel:read"),
        None,
    )
    .sign();
    let refused_plain = mixed
        .call(Some(&entra_from_plain), "fixture-whoami", json!({}))
        .await;
    assert_eq!(refused_plain.status, 401, "{}", refused_plain.text);

    // Standard RFC 9068 token from the default-profile issuer works with both qualified and bare
    // `scope` tokens when `auth.scope_qualifier` is set.
    let qualified_standard = mixed
        .kit
        .identity_provider()
        .access_token(PUBLIC_URL)
        .issued_at(mixed.now_s())
        .lifetime(300)
        .subject("plain-ada")
        .scopes(["https://127.0.0.1/mcp/umbel:read"])
        .sign();
    let who = mixed.whoami(&qualified_standard).await;
    assert_eq!(who["actor"]["onBehalfOf"], json!("work/plain-ada"));
    assert_eq!(who["credentials"]["scopes"], json!(["umbel:read"]));
}

#[tokio::test]
async fn injected_verifier_qualifier_mismatch_names_scope_qualifier() {
    let kit = TestIdp::start().await.unwrap();
    let dir = support::workspace(&entra_config(&kit, ""));
    let verifier = support::hosted::kit_verifier(&kit, false);
    let host = HostBuilder::open(dir.path())
        .unwrap()
        .with_token_verifier(verifier)
        .register(whoami())
        .register(touch())
        .seal()
        .unwrap();
    let err = host.http_server().unwrap_err().to_command_error();
    assert_eq!(err.code, "WORKSPACE_CONFIG_INVALID");
    assert_eq!(
        err.details.as_ref().unwrap()["key"],
        json!("auth.scope_qualifier"),
        "{err:?}"
    );
}
