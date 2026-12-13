//! Public HTTP discovery routes: `<http.path>/server-card` (SEP-2127) and
//! `/.well-known/ai-catalog.json` (phase 7 specification, sections 4.2, 4.3, and 9.5; D267).
//!
//! Covers:
//! - Both routes are off by default (404, no CORS headers).
//! - Refused at configuration load in `auth.mode = "none"` and `auth.mode = "gateway"` (naming
//!   the mode), and when `discovery.catalog = true` without `discovery.server_card = true`.
//! - Enabled in `auth.mode = "oauth"`: schema-valid against vendored SEP-2127 commit `28db12c9`,
//!   exact headers, `ETag` and `304 Not Modified`, `HEAD`, `OPTIONS` preflight without a token,
//!   `405` without CORS, `allowed_hosts` enforced (403 without CORS), body cap enforced (413),
//!   per-IP rate limit enforced (429), non-default `http.path`, no workspace/space/plugin/command/
//!   person name in bytes, and other routes (`/health`, protected-resource metadata, `/mcp`) carry
//!   no CORS headers and require a token on `OPTIONS /mcp`.

use std::fmt::Write as _;
use std::path::Path;

use afd::server::auth::{JwtIssuer, JwtVerifier, SigningAlgorithm, StaticKeys, TokenRules};
use bytes::Bytes;
use http::Request;
use http_body_util::Full;
use jsonschema::Validator;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use umbel::HostBuilder;
use umbel::workspace::{ConfigFile, codes};
use umbel_testkit_idp::TestIdp;

use crate::support;
use crate::support::hosted::{
    Client, PUBLIC_URL, Recording, Served, kit_verifier, oauth_config, tls_table, write_tls,
};
use crate::support::mcp;

const SERVER_CARD_SCHEMA_SHA256: &str =
    "8d17e2236f975a55d06ec2e6ff38f888fe656d51550e0ee4714ead8c3f610128";

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for byte in digest {
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn header<'a>(reply: &'a mcp::Reply, name: &str) -> Option<&'a str> {
    reply
        .headers
        .get(name)
        .and_then(|value| value.to_str().ok())
}

fn assert_no_cors(reply: &mcp::Reply, context: &str) {
    for name in [
        "access-control-allow-origin",
        "access-control-allow-methods",
        "access-control-allow-headers",
        "access-control-expose-headers",
    ] {
        assert!(
            header(reply, name).is_none(),
            "{context}: unexpected CORS header {name}: {:?}",
            reply.headers
        );
    }
}

fn assert_discovery_cors(reply: &mcp::Reply, context: &str) {
    assert_eq!(
        header(reply, "access-control-allow-origin"),
        Some("*"),
        "{context}"
    );
    assert_eq!(
        header(reply, "access-control-allow-methods"),
        Some("GET, HEAD, OPTIONS"),
        "{context}"
    );
    assert_eq!(
        header(reply, "access-control-allow-headers"),
        Some("Content-Type, If-None-Match"),
        "{context}"
    );
    assert_eq!(
        header(reply, "access-control-expose-headers"),
        Some("ETag"),
        "{context}"
    );
    assert_eq!(
        header(reply, "cache-control"),
        Some("public, max-age=3600"),
        "{context}"
    );
    assert_eq!(
        header(reply, "x-content-type-options"),
        Some("nosniff"),
        "{context}"
    );
}

fn server_card_validator() -> Validator {
    let schema_path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../spec/schema/server-card.schema.json");
    let raw = std::fs::read(&schema_path)
        .unwrap_or_else(|e| panic!("read {}: {e}", schema_path.display()));
    assert_eq!(
        sha256_hex(&raw),
        SERVER_CARD_SCHEMA_SHA256,
        "vendored SEP-2127 server-card.schema.json SHA-256 drifted"
    );
    let mut schema: Value = serde_json::from_slice(&raw).expect("parse server-card schema");
    // SEP-2127 schema defines `$defs.ServerCard` as the root target type.
    schema
        .as_object_mut()
        .expect("schema object")
        .insert("$ref".to_owned(), json!("#/$defs/ServerCard"));
    jsonschema::draft202012::new(&schema).expect("compile server-card schema")
}

struct HostedDiscovery {
    kit: TestIdp,
    _dir: tempfile::TempDir,
    _host: umbel::Host,
    served: Served,
    verifier: Recording,
}

impl HostedDiscovery {
    async fn start(rest: &str) -> Self {
        Self::start_with_http("max_body_bytes = 4096", rest, None).await
    }

    async fn start_with_http(http_extra: &str, rest: &str, identity: Option<(&str, &str)>) -> Self {
        let kit = TestIdp::start().await.unwrap();
        let text = oauth_config(
            &kit,
            http_extra,
            "",
            &format!("{}\n{rest}", tls_table("none")),
        );
        let dir = support::workspace(&text);
        write_tls(dir.path(), &kit);
        let verifier = Recording::new(kit_verifier(&kit, false));
        let mut builder = HostBuilder::open(dir.path())
            .unwrap()
            .with_token_verifier(verifier.clone());
        if let Some((name, version)) = identity {
            builder = builder.with_server_identity(name, version);
        }
        let host = builder.seal().unwrap();
        let served = Served::start(&host).await;
        Self {
            kit,
            _dir: dir,
            _host: host,
            served,
            verifier,
        }
    }

    fn client(&self) -> Client {
        Client::tls(self.served.address, self.kit.ca().certificate_pem(), None)
    }
}

// ─── Configuration validation (section 4.2, 4.3) ─────────────────────────────────────────────

#[test]
fn discovery_defaults_off_and_refuses_none_and_gateway_modes() {
    // Default config leaves both off.
    let default_cfg = ConfigFile::parse("config_version = 10\n")
        .unwrap()
        .into_config(Path::new("."))
        .unwrap();
    assert!(!default_cfg.discovery.server_card);
    assert!(!default_cfg.discovery.catalog);

    // Explicit false in mode `none` is allowed.
    let explicit_false = ConfigFile::parse(
        "config_version = 10\n[discovery]\nserver_card = false\ncatalog = false\n",
    )
    .unwrap()
    .into_config(Path::new("."))
    .unwrap();
    assert!(!explicit_false.discovery.server_card);
    assert!(!explicit_false.discovery.catalog);

    // Mode `none` refuses server_card = true and names "none".
    let err = ConfigFile::parse("config_version = 10\n[discovery]\nserver_card = true\n")
        .unwrap()
        .into_config(Path::new("."))
        .unwrap_err();
    assert_eq!(err.code(), codes::WORKSPACE_CONFIG_INVALID);
    assert!(
        err.to_string().contains("discovery.server_card") && err.to_string().contains("none"),
        "expected refusal naming key and mode `none`, got: {err}"
    );

    // Mode `none` refuses catalog = true and names "none".
    let err = ConfigFile::parse("config_version = 10\n[discovery]\ncatalog = true\n")
        .unwrap()
        .into_config(Path::new("."))
        .unwrap_err();
    assert_eq!(err.code(), codes::WORKSPACE_CONFIG_INVALID);
    assert!(
        err.to_string().contains("discovery.catalog") && err.to_string().contains("none"),
        "expected refusal naming key and mode `none`, got: {err}"
    );

    // Mode `gateway` refuses server_card = true and names "gateway".
    let gateway_base = r#"
config_version = 10
[principal]
local_id = "corp/ada"
[http]
public_url = "https://127.0.0.1/mcp"
allowed_hosts = ["127.0.0.1"]
[auth]
mode = "gateway"
[auth.namespaces.corp]
[auth.gateway]
alias = "edge"
namespace = "corp"
issuer = "https://gateway.example"
keys = "jwks.json"
max_scopes = ["umbel:read"]
"#;
    let err = ConfigFile::parse(&format!(
        "{gateway_base}\n[discovery]\nserver_card = true\n"
    ))
    .unwrap()
    .into_config(Path::new("."))
    .unwrap_err();
    assert_eq!(err.code(), codes::WORKSPACE_CONFIG_INVALID);
    assert!(
        err.to_string().contains("discovery.server_card") && err.to_string().contains("gateway"),
        "expected refusal naming key and mode `gateway`, got: {err}"
    );

    let err = ConfigFile::parse(&format!("{gateway_base}\n[discovery]\ncatalog = true\n"))
        .unwrap()
        .into_config(Path::new("."))
        .unwrap_err();
    assert_eq!(err.code(), codes::WORKSPACE_CONFIG_INVALID);
    assert!(
        err.to_string().contains("discovery.catalog") && err.to_string().contains("gateway"),
        "expected refusal naming key and mode `gateway`, got: {err}"
    );

    // Unknown key in [discovery] is refused.
    let err = ConfigFile::parse("config_version = 10\n[discovery]\nextra = true\n")
        .unwrap()
        .into_config(Path::new("."))
        .unwrap_err();
    assert_eq!(err.code(), codes::WORKSPACE_CONFIG_INVALID);
    assert!(
        err.to_string().contains("discovery.extra"),
        "unexpected error: {err}"
    );
}

#[tokio::test]
async fn catalog_requires_server_card_in_oauth_mode() {
    let kit = TestIdp::start().await.unwrap();
    let text = oauth_config(
        &kit,
        "",
        "",
        &format!("{}\n[discovery]\ncatalog = true\n", tls_table("none")),
    );
    let err = ConfigFile::parse(&text)
        .unwrap()
        .into_config(Path::new("."))
        .unwrap_err();
    assert_eq!(err.code(), codes::WORKSPACE_CONFIG_INVALID);
    assert!(
        err.to_string().contains("discovery.catalog")
            && err.to_string().contains("discovery.server_card"),
        "expected catalog-requires-server_card refusal, got: {err}"
    );
}

// ─── HTTP behavior in mode `oauth` (section 4.2, 4.3, 9.5) ───────────────────────────────────

#[tokio::test]
async fn discovery_routes_return_404_without_cors_when_disabled() {
    let hosted = HostedDiscovery::start("").await;
    let client = hosted.client();

    for (method, path) in [
        ("GET", "/mcp/server-card"),
        ("OPTIONS", "/mcp/server-card"),
        ("GET", "/.well-known/ai-catalog.json"),
        ("OPTIONS", "/.well-known/ai-catalog.json"),
    ] {
        let reply = client.send(client.request(method, path, &[], "")).await;
        assert_eq!(reply.status, 404, "{method} {path}");
        assert_no_cors(&reply, &format!("{method} {path} when disabled"));
    }
    assert_eq!(hosted.verifier.calls(), 0);
}

#[tokio::test]
async fn server_card_and_catalog_match_sep2127_headers_caching_and_isolation() {
    let kit = TestIdp::start().await.unwrap();
    let base = oauth_config(
        &kit,
        "max_body_bytes = 4096",
        "",
        &format!(
            "{}\n[spaces.main]\ntitle = \"Confidential Research Space\"\n[discovery]\nserver_card = true\ncatalog = true\n",
            tls_table("none")
        ),
    );
    let text = base.replacen(
        "config_version = 10\n",
        "config_version = 10\nname = \"secret-workspace-alpha\"\n",
        1,
    );
    let dir = support::workspace(&text);
    write_tls(dir.path(), &kit);
    let verifier = Recording::new(kit_verifier(&kit, false));
    let host = HostBuilder::open(dir.path())
        .unwrap()
        .with_token_verifier(verifier.clone())
        .with_server_identity("umbel-first-party", "0.1.0-preview.0")
        .seal()
        .unwrap();
    let served = Served::start(&host).await;
    let hosted = HostedDiscovery {
        kit,
        _dir: dir,
        _host: host,
        served,
        verifier,
    };
    let client = hosted.client();

    // 1. GET /mcp/server-card without bearer token.
    let card_reply = client
        .send(client.request("GET", "/mcp/server-card", &[], ""))
        .await;
    assert_eq!(card_reply.status, 200, "body: {}", card_reply.text);
    assert_eq!(
        header(&card_reply, "content-type"),
        Some("application/mcp-server-card+json")
    );
    assert_discovery_cors(&card_reply, "GET /mcp/server-card");
    let card_etag = header(&card_reply, "etag")
        .expect("server card ETag")
        .to_owned();
    assert!(card_etag.starts_with('"') && card_etag.ends_with('"'));
    assert_eq!(
        header(&card_reply, "content-length"),
        Some(card_reply.text.len().to_string().as_str())
    );

    // Validate against vendored SEP-2127 schema (commit 28db12c9).
    let card_json: Value = serde_json::from_str(&card_reply.text).expect("card JSON");
    let validator = server_card_validator();
    let errors: Vec<String> = validator
        .iter_errors(&card_json)
        .map(|e| e.to_string())
        .collect();
    assert!(
        errors.is_empty(),
        "Server Card failed SEP-2127 schema validation: {errors:?}\ncard: {card_json}"
    );

    // Assert exact field values and agreement with serverInfo / Containerfile.
    assert_eq!(
        card_json["$schema"],
        "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json"
    );
    assert_eq!(card_json["name"], "io.github.lushly-dev/umbel");
    assert_eq!(card_json["title"], "AFD Umbel");
    assert_eq!(card_json["version"], "0.1.0-preview.0");
    assert_eq!(
        card_json["description"],
        "AFD Umbel first-party binary with the seven first-party plugins compiled in"
    );
    assert_eq!(card_json["repository"]["source"], "github");
    assert_eq!(
        card_json["repository"]["url"],
        "https://github.com/lushly-dev/afd"
    );
    assert_eq!(card_json["repository"]["subfolder"], "endpoints/umbel");
    let remotes = card_json["remotes"].as_array().expect("remotes array");
    assert_eq!(remotes.len(), 1);
    assert_eq!(remotes[0]["type"], "streamable-http");
    assert_eq!(remotes[0]["url"], PUBLIC_URL);
    let proto_versions = remotes[0]["supportedProtocolVersions"]
        .as_array()
        .expect("supportedProtocolVersions");
    assert!(
        !proto_versions.is_empty(),
        "supportedProtocolVersions must list negotiated MCP versions"
    );

    // Must never leak workspace name, space title, plugin id, command name, or person principal.
    for forbidden in [
        "secret-workspace-alpha",
        "Confidential Research Space",
        "workspace-show",
        "event-list",
        "corp/ada",
        "human:",
        "tools",
    ] {
        assert!(
            !card_reply.text.contains(forbidden),
            "Server Card leaked forbidden string {forbidden:?}: {}",
            card_reply.text
        );
    }

    // 2. HEAD /mcp/server-card.
    let head_card = client
        .send(client.request("HEAD", "/mcp/server-card", &[], ""))
        .await;
    assert_eq!(head_card.status, 200);
    assert!(head_card.text.is_empty());
    assert_eq!(header(&head_card, "etag"), Some(card_etag.as_str()));
    assert_eq!(
        header(&head_card, "content-length"),
        Some(card_reply.text.len().to_string().as_str())
    );
    assert_discovery_cors(&head_card, "HEAD /mcp/server-card");

    // 3. ETag + 304 Not Modified on /mcp/server-card.
    let not_mod = client
        .send(client.request(
            "GET",
            "/mcp/server-card",
            &[("if-none-match", &card_etag)],
            "",
        ))
        .await;
    assert_eq!(not_mod.status, 304);
    assert!(not_mod.text.is_empty());
    assert_eq!(header(&not_mod, "etag"), Some(card_etag.as_str()));
    assert_discovery_cors(&not_mod, "304 /mcp/server-card");

    // 4. OPTIONS /mcp/server-card without a token -> 204 with CORS headers.
    let opt_card = client
        .send(client.request("OPTIONS", "/mcp/server-card", &[], ""))
        .await;
    assert_eq!(opt_card.status, 204);
    assert!(opt_card.text.is_empty());
    assert_discovery_cors(&opt_card, "OPTIONS /mcp/server-card");

    // 5. POST /mcp/server-card -> 405 without CORS.
    let post_card = client
        .send(client.request("POST", "/mcp/server-card", &[], "{}"))
        .await;
    assert_eq!(post_card.status, 405);
    assert_eq!(header(&post_card, "allow"), Some("GET, HEAD, OPTIONS"));
    assert_no_cors(&post_card, "POST /mcp/server-card");

    // 6. GET /.well-known/ai-catalog.json without bearer token.
    let cat_reply = client
        .send(client.request("GET", "/.well-known/ai-catalog.json", &[], ""))
        .await;
    assert_eq!(cat_reply.status, 200, "body: {}", cat_reply.text);
    assert_eq!(
        header(&cat_reply, "content-type"),
        Some("application/ai-catalog+json")
    );
    assert_discovery_cors(&cat_reply, "GET /.well-known/ai-catalog.json");
    let cat_etag = header(&cat_reply, "etag").expect("catalog ETag").to_owned();
    assert_eq!(
        header(&cat_reply, "content-length"),
        Some(cat_reply.text.len().to_string().as_str())
    );

    let cat_json: Value = serde_json::from_str(&cat_reply.text).expect("catalog JSON");
    assert_eq!(
        cat_json,
        json!({
            "specVersion": "0.9",
            "entries": [
                {
                    "identifier": "urn:air:lushly-dev:umbel:mcp",
                    "type": "application/mcp-server-card+json",
                    "url": format!("{PUBLIC_URL}/server-card"),
                }
            ]
        })
    );
    for forbidden in [
        "secret-workspace-alpha",
        "Confidential Research Space",
        "workspace-show",
        "corp/ada",
    ] {
        assert!(
            !cat_reply.text.contains(forbidden),
            "AI Catalog leaked forbidden string {forbidden:?}: {}",
            cat_reply.text
        );
    }

    // 7. HEAD, 304, OPTIONS, and 405 on /.well-known/ai-catalog.json.
    let head_cat = client
        .send(client.request("HEAD", "/.well-known/ai-catalog.json", &[], ""))
        .await;
    assert_eq!(head_cat.status, 200);
    assert!(head_cat.text.is_empty());
    assert_eq!(header(&head_cat, "etag"), Some(cat_etag.as_str()));
    assert_discovery_cors(&head_cat, "HEAD /.well-known/ai-catalog.json");

    let cat_304 = client
        .send(client.request(
            "GET",
            "/.well-known/ai-catalog.json",
            &[("if-none-match", &cat_etag)],
            "",
        ))
        .await;
    assert_eq!(cat_304.status, 304);
    assert!(cat_304.text.is_empty());
    assert_eq!(header(&cat_304, "etag"), Some(cat_etag.as_str()));
    assert_discovery_cors(&cat_304, "304 /.well-known/ai-catalog.json");

    let opt_cat = client
        .send(client.request("OPTIONS", "/.well-known/ai-catalog.json", &[], ""))
        .await;
    assert_eq!(opt_cat.status, 204);
    assert_discovery_cors(&opt_cat, "OPTIONS /.well-known/ai-catalog.json");

    let post_cat = client
        .send(client.request("POST", "/.well-known/ai-catalog.json", &[], "{}"))
        .await;
    assert_eq!(post_cat.status, 405);
    assert_eq!(header(&post_cat, "allow"), Some("GET, HEAD, OPTIONS"));
    assert_no_cors(&post_cat, "POST /.well-known/ai-catalog.json");

    // 8. Other routes keep no CORS headers and OPTIONS /mcp still requires a token (D220 U1).
    let health = client.send(client.request("GET", "/health", &[], "")).await;
    assert_eq!(health.status, 200);
    assert_no_cors(&health, "GET /health");

    let prm = client
        .send(client.request("GET", "/.well-known/oauth-protected-resource/mcp", &[], ""))
        .await;
    assert_eq!(prm.status, 200);
    assert_no_cors(&prm, "GET protected-resource metadata");

    let opt_mcp = client
        .send(client.request("OPTIONS", "/mcp", &[], ""))
        .await;
    assert_eq!(opt_mcp.status, 401);
    assert_no_cors(&opt_mcp, "OPTIONS /mcp");

    // None of the public discovery calls touched the token verifier.
    assert_eq!(hosted.verifier.calls(), 0);
}

#[tokio::test]
async fn catalog_stays_404_when_only_server_card_is_enabled() {
    let hosted = HostedDiscovery::start("[discovery]\nserver_card = true\n").await;
    let client = hosted.client();

    let card = client
        .send(client.request("GET", "/mcp/server-card", &[], ""))
        .await;
    assert_eq!(card.status, 200);

    let cat = client
        .send(client.request("GET", "/.well-known/ai-catalog.json", &[], ""))
        .await;
    assert_eq!(cat.status, 404);
    assert_no_cors(&cat, "disabled catalog");
}

#[tokio::test]
async fn allowed_hosts_body_limit_and_ip_limit_guard_both_discovery_routes() {
    let hosted = HostedDiscovery::start(
        "[discovery]\nserver_card = true\ncatalog = true\n[limits]\nip_requests_per_minute = 5\n",
    )
    .await;
    let client = hosted.client();

    // 1. Oversized Content-Length (layer 2) -> 413 before per-IP count, no CORS.
    for path in ["/mcp/server-card", "/.well-known/ai-catalog.json"] {
        let oversized = client
            .send(client.request("GET", path, &[("content-length", "8192")], ""))
            .await;
        assert_eq!(oversized.status, 413, "oversized body on {path}");
        assert_no_cors(&oversized, &format!("oversized {path}"));
    }

    // 2. Disallowed Host header -> 403, no CORS (consumes 2 of 5 IP tokens).
    for path in ["/mcp/server-card", "/.well-known/ai-catalog.json"] {
        let req = Request::builder()
            .method("GET")
            .uri(path)
            .header("host", "evil.example")
            .body(Full::new(Bytes::new()))
            .unwrap();
        let reply = client.send(req).await;
        assert_eq!(
            reply.status, 403,
            "disallowed Host on {path}: {}",
            reply.text
        );
        assert_no_cors(&reply, &format!("disallowed Host on {path}"));
    }

    // 3. Three allowed requests exhaust the remaining 3 of 5 IP tokens; the 6th hits 429.
    for _ in 0..3 {
        let ok = client
            .send(client.request("GET", "/mcp/server-card", &[], ""))
            .await;
        assert_eq!(ok.status, 200);
    }
    let limited_card = client
        .send(client.request("GET", "/mcp/server-card", &[], ""))
        .await;
    assert_eq!(limited_card.status, 429);
    assert_no_cors(&limited_card, "rate-limited server card");

    let limited_cat = client
        .send(client.request("GET", "/.well-known/ai-catalog.json", &[], ""))
        .await;
    assert_eq!(limited_cat.status, 429);
    assert_no_cors(&limited_cat, "rate-limited catalog");
}

#[tokio::test]
async fn custom_http_path_places_server_card_under_that_path_and_updates_catalog_url() {
    let kit = TestIdp::start().await.unwrap();
    let custom_url = "https://127.0.0.1/api/v1/mcp";
    let text = format!(
        r#"
config_version = 10
[principal]
local_id = "corp/ada"
[http]
bind = "127.0.0.1:0"
path = "/api/v1/mcp"
public_url = "{custom_url}"
allowed_hosts = ["127.0.0.1"]
{}
[auth]
mode = "oauth"
[auth.namespaces.corp]
[auth.issuers.as]
namespace = "corp"
issuer = "{}"
algorithms = ["ES256", "RS256"]
[discovery]
server_card = true
catalog = true
"#,
        tls_table("none"),
        kit.authorization_server().issuer(),
    );
    let dir = support::workspace(&text);
    write_tls(dir.path(), &kit);
    let keys = StaticKeys::from_jwks(&kit.authorization_server().keys().published_jwks()).unwrap();
    let issuer = JwtIssuer::new(
        "as",
        kit.authorization_server().issuer(),
        [SigningAlgorithm::ES256, SigningAlgorithm::RS256],
        keys,
    )
    .unwrap();
    let rules = TokenRules::new(custom_url).unwrap();
    let verifier = Recording::new(JwtVerifier::new(rules, vec![issuer]).unwrap());
    let host = HostBuilder::open(dir.path())
        .unwrap()
        .with_token_verifier(verifier)
        .seal()
        .unwrap();
    let served = Served::start(&host).await;
    let client = Client::tls(served.address, kit.ca().certificate_pem(), None);

    // Default /mcp/server-card is 404; custom /api/v1/mcp/server-card is 200.
    let wrong_path = client
        .send(client.request("GET", "/mcp/server-card", &[], ""))
        .await;
    assert_eq!(wrong_path.status, 404);

    let card = client
        .send(client.request("GET", "/api/v1/mcp/server-card", &[], ""))
        .await;
    assert_eq!(card.status, 200);
    let card_json: Value = serde_json::from_str(&card.text).unwrap();
    assert_eq!(card_json["remotes"][0]["url"], custom_url);

    let cat = client
        .send(client.request("GET", "/.well-known/ai-catalog.json", &[], ""))
        .await;
    assert_eq!(cat.status, 200);
    let cat_json: Value = serde_json::from_str(&cat.text).unwrap();
    assert_eq!(
        cat_json["entries"][0]["url"],
        format!("{custom_url}/server-card")
    );
}

// ─── MCP Registry server.json contract (section 4.1, 9.4) ────────────────────────────────────

const SERVER_JSON_SCHEMA_SHA256: &str =
    "3fba09590c99f61735d234822279f4223fab9e300c0a81e81c91ab62a4114de0";

#[test]
fn first_party_server_json_validates_and_agrees_with_inventory_containerfile_and_card() {
    let umbel_root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let repo_root = umbel_root.join("../..");

    // 1. Verify vendored 2025-12-11 schema SHA-256.
    let schema_path = umbel_root.join("first-party/tests/fixtures/server.schema.2025-12-11.json");
    let schema_raw = std::fs::read(&schema_path)
        .unwrap_or_else(|e| panic!("read {}: {e}", schema_path.display()));
    assert_eq!(
        sha256_hex(&schema_raw),
        SERVER_JSON_SCHEMA_SHA256,
        "vendored MCP Registry 2025-12-11 schema SHA-256 drifted"
    );
    let schema: Value = serde_json::from_slice(&schema_raw).expect("parse server.schema.json");
    let validator = jsonschema::draft7::new(&schema).expect("compile server.schema.json");

    // 2. Validate endpoints/umbel/first-party/server.json against the vendored schema.
    let server_json_path = umbel_root.join("first-party/server.json");
    let server_json: Value = serde_json::from_str(
        &std::fs::read_to_string(&server_json_path).expect("read first-party/server.json"),
    )
    .expect("parse first-party/server.json");
    let errors: Vec<String> = validator
        .iter_errors(&server_json)
        .map(|e| e.to_string())
        .collect();
    assert!(
        errors.is_empty(),
        "first-party/server.json failed 2025-12-11 schema validation: {errors:?}"
    );

    // 3. Cross-check against first-party/Cargo.toml, Containerfile, inventory.json, and umbel-targets.json.
    let cargo_toml: toml::Value = toml::from_str(
        &std::fs::read_to_string(umbel_root.join("first-party/Cargo.toml"))
            .expect("read first-party/Cargo.toml"),
    )
    .expect("parse first-party/Cargo.toml");
    let crate_version = cargo_toml["package"]["version"]
        .as_str()
        .expect("first-party package.version");

    let containerfile = std::fs::read_to_string(umbel_root.join("first-party/Containerfile"))
        .expect("read Containerfile");
    let inventory: Value = serde_json::from_str(
        &std::fs::read_to_string(repo_root.join("scripts/release/inventory.json"))
            .expect("read inventory.json"),
    )
    .expect("parse inventory.json");
    let targets: Value = serde_json::from_str(
        &std::fs::read_to_string(repo_root.join("scripts/release/umbel-targets.json"))
            .expect("read umbel-targets.json"),
    )
    .expect("parse umbel-targets.json");

    let unit = inventory["units"]
        .as_array()
        .expect("inventory units")
        .iter()
        .find(|u| u["id"] == "umbel-first-party")
        .expect("umbel-first-party inventory unit");
    assert_eq!(
        unit["distributions"][0]["manifest"],
        "endpoints/umbel/first-party/Cargo.toml"
    );

    let image_repo = targets["image"]["repository"]
        .as_str()
        .expect("image.repository");
    let label_name = targets["image"]["labels"]["io.modelcontextprotocol.server.name"]
        .as_str()
        .expect("image.labels server name");

    assert_eq!(
        server_json["$schema"],
        "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json"
    );
    assert_eq!(server_json["name"], label_name);
    assert_eq!(server_json["name"], "io.github.lushly-dev/umbel");
    assert_eq!(server_json["title"], "AFD Umbel");
    assert_eq!(server_json["version"], crate_version);

    let description = server_json["description"]
        .as_str()
        .expect("server.json description");
    assert!(
        containerfile.contains(&format!(
            "org.opencontainers.image.description=\"{description}\""
        )),
        "server.json description must match Containerfile label"
    );
    assert!(
        containerfile.contains(&format!(
            "io.modelcontextprotocol.server.name=\"{label_name}\""
        )),
        "Containerfile must carry io.modelcontextprotocol.server.name label"
    );

    assert_eq!(server_json["repository"]["source"], "github");
    assert_eq!(
        server_json["repository"]["url"],
        "https://github.com/lushly-dev/afd"
    );
    assert_eq!(server_json["repository"]["subfolder"], "endpoints/umbel");
    assert!(
        server_json.get("remotes").is_none(),
        "server.json describes the artifact, never a private deployment"
    );

    let packages = server_json["packages"].as_array().expect("packages array");
    assert_eq!(
        packages.len(),
        1,
        "only OCI package while MCPB bundle is unpublished (section 4.4)"
    );
    let oci = &packages[0];
    assert_eq!(oci["registryType"], "oci");
    assert_eq!(oci["identifier"], format!("{image_repo}:{crate_version}"));
    assert_eq!(oci["runtimeHint"], "docker");
    assert_eq!(oci["transport"]["type"], "stdio");

    let runtime_args = oci["runtimeArguments"]
        .as_array()
        .expect("runtimeArguments");
    assert!(
        runtime_args.iter().any(|arg| arg["type"] == "named"
            && arg["name"] == "-v"
            && arg["value"] == "umbel-data:/data"),
        "OCI package must mount named volume -v umbel-data:/data: {runtime_args:?}"
    );
    let pkg_args: Vec<&str> = oci["packageArguments"]
        .as_array()
        .expect("packageArguments")
        .iter()
        .map(|arg| {
            assert_eq!(arg["type"], "positional");
            arg["value"].as_str().expect("positional value")
        })
        .collect();
    assert_eq!(pkg_args, vec!["serve", "--stdio", "--init-if-empty"]);
}

const MCPB_SCHEMA_SHA256: &str = "3a0ac9d845711a1b9b17dfa5a52f8b60628239d6a86a9db417206a9efc78592d";

#[test]
fn vendored_mcpb_0_3_schema_validates_umbel_manifest_and_rejects_bad_types() {
    let umbel_root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let schema_path = umbel_root.join("first-party/tests/fixtures/mcpb-manifest-v0.3.schema.json");
    let schema_raw = std::fs::read(&schema_path)
        .unwrap_or_else(|e| panic!("read {}: {e}", schema_path.display()));
    assert_eq!(
        sha256_hex(&schema_raw),
        MCPB_SCHEMA_SHA256,
        "vendored MCPB 0.3 schema SHA-256 drifted"
    );
    let schema: Value = serde_json::from_slice(&schema_raw).expect("parse mcpb schema");
    let validator = jsonschema::draft7::new(&schema).expect("compile mcpb schema");

    let valid_manifest = json!({
        "manifest_version": "0.3",
        "name": "umbel",
        "display_name": "AFD Umbel",
        "version": "0.1.0-preview.0",
        "description": "AFD Umbel first-party binary with the seven first-party plugins compiled in",
        "author": {
            "name": "Lushly",
            "url": "https://github.com/lushly-dev/afd"
        },
        "repository": {
            "type": "git",
            "url": "https://github.com/lushly-dev/afd"
        },
        "homepage": "https://github.com/lushly-dev/afd/tree/main/endpoints/umbel",
        "documentation": "https://github.com/lushly-dev/afd/tree/main/endpoints/umbel/docs/guides",
        "license": "MIT",
        "server": {
            "type": "binary",
            "entry_point": "bin/umbel-first-party",
            "mcp_config": {
                "command": "${__dirname}/bin/umbel-first-party",
                "args": ["--workspace", "${user_config.workspace}", "serve", "--stdio", "--init-if-empty"],
                "platform_overrides": {
                    "darwin": { "command": "${__dirname}/bin/umbel-first-party" }
                }
            }
        },
        "compatibility": { "platforms": ["darwin"] },
        "user_config": {
            "workspace": {
                "type": "directory",
                "title": "Workspace directory",
                "description": "Directory holding your Umbel workspace (initialized automatically if empty)",
                "required": true
            }
        }
    });
    let errors: Vec<String> = validator
        .iter_errors(&valid_manifest)
        .map(|e| e.to_string())
        .collect();
    assert!(errors.is_empty(), "valid MCPB manifest failed: {errors:?}");

    let mut invalid = valid_manifest;
    invalid["server"]["entry_point"] = json!(5);
    invalid["server"]["mcp_config"]["platform_overrides"]["darwin"]["command"] = json!(7);
    invalid["user_config"]["workspace"]["required"] = json!("yes");
    assert!(
        !validator.is_valid(&invalid),
        "invalid MCPB manifest must fail Draft-07 validation"
    );
}
