//! Specification-authored Server Card profile vectors
//! (`spec/server-card.md`, `spec/vectors/server-card.json`, `spec/schema/server-card.schema.json`).
#![cfg(feature = "server")]

use std::fmt::Write as _;
use std::path::PathBuf;
use std::sync::Arc;

use afd::server::{
    apply_public_cors_headers, compute_etag, etag_matches, etag_matches_bytes, plain_text_error,
    reject_disallowed_host, reject_disallowed_host_strict, reject_oversized_body, HttpOptions,
    McpServer, PublicDocument, ServerCard, ServerCardRepository, ServerError, ServerInstances,
    ToolStrategy, SERVER_CARD_CACHE_CONTROL, SERVER_CARD_MEDIA_TYPE, SERVER_CARD_SCHEMA_URL,
};
use afd::{
    parse_server_contract, success, CommandContext, CommandDefinition, CommandHandler,
    CommandRegistry, CommandResult,
};
use async_trait::async_trait;
use http::header::{
    ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS, ACCESS_CONTROL_ALLOW_ORIGIN,
    ACCESS_CONTROL_EXPOSE_HEADERS, ALLOW, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE, ETAG,
    X_CONTENT_TYPE_OPTIONS,
};
use http_body_util::{BodyExt, Full};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tower::ServiceExt;

mod common;
mod json_schema;
mod spec_vectors;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn vectors() -> Value {
    spec_vectors::load("server-card.json")
}

struct Echo;

#[async_trait]
impl CommandHandler for Echo {
    async fn execute(&self, input: Value, _context: CommandContext) -> CommandResult<Value> {
        success(input)
    }
}

fn base_server() -> McpServer {
    let registry = CommandRegistry::new();
    let mut echo = CommandDefinition::new("item-echo", "Echo text", vec![], Echo);
    echo.expose.mcp = true;
    registry.register(echo).unwrap();
    McpServer::new(Arc::new(registry), "card-vectors", "1.2.3")
        .with_tool_strategy(ToolStrategy::Individual)
        .with_instances(ServerInstances::Single)
}

fn sample_card() -> ServerCard {
    ServerCard::new(
        "io.github.lushly-dev/umbel",
        "Personal MCP host for knowledge, memory and plugins",
        "https://umbel.example.com/mcp",
    )
    .unwrap()
    .with_title("AFD Umbel")
    .unwrap()
    .with_repository(
        ServerCardRepository::new("github", "https://github.com/lushly-dev/afd")
            .unwrap()
            .with_subfolder("endpoints/umbel")
            .unwrap(),
    )
}

fn build_card_from_vector(cfg: &Value) -> Result<ServerCard, ServerError> {
    let mut card = ServerCard::new(
        cfg["name"].as_str().unwrap(),
        cfg["description"].as_str().unwrap(),
        cfg["remoteUrl"].as_str().unwrap(),
    )?;
    if let Some(title) = cfg.get("title").and_then(Value::as_str) {
        card = card.with_title(title)?;
    }
    if let Some(version) = cfg.get("version").and_then(Value::as_str) {
        card = card.with_version(version)?;
    }
    if let Some(website) = cfg.get("websiteUrl").and_then(Value::as_str) {
        card = card.with_website_url(website)?;
    }
    if let Some(repo) = cfg.get("repository").and_then(Value::as_object) {
        let mut r = ServerCardRepository::new(
            repo["source"].as_str().unwrap(),
            repo["url"].as_str().unwrap(),
        )?;
        if let Some(id) = repo.get("id").and_then(Value::as_str) {
            r = r.with_id(id)?;
        }
        if let Some(subfolder) = repo.get("subfolder").and_then(Value::as_str) {
            r = r.with_subfolder(subfolder)?;
        }
        card = card.with_repository(r);
    }
    if let Some(versions) = cfg
        .get("supportedProtocolVersions")
        .and_then(Value::as_array)
    {
        let list: Vec<&str> = versions.iter().map(|v| v.as_str().unwrap()).collect();
        card = card.with_supported_protocol_versions(list)?;
    }
    Ok(card)
}

#[test]
fn vendored_schema_sha256_matches_vectors() {
    let data = vectors();
    let schema_path = repo_root().join("spec/schema/server-card.schema.json");
    let raw = std::fs::read(&schema_path).expect("read spec/schema/server-card.schema.json");
    let digest = Sha256::digest(&raw);
    let mut hex = String::with_capacity(64);
    for b in digest {
        let _ = write!(&mut hex, "{b:02x}");
    }
    assert_eq!(
        hex,
        data["schemaSha256"].as_str().unwrap(),
        "vendored SEP-2127 schema SHA-256 drifted"
    );
    assert_eq!(SERVER_CARD_SCHEMA_URL, data["schemaUrl"].as_str().unwrap());
    assert_eq!(SERVER_CARD_MEDIA_TYPE, data["mediaType"].as_str().unwrap());
    assert_eq!(
        SERVER_CARD_CACHE_CONTROL,
        data["cacheControl"].as_str().unwrap()
    );
}

#[test]
fn validation_vectors_and_schema_conformance() {
    let data = vectors();
    for case in data["validation"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let accepted = case["expect"]["accepted"].as_bool().unwrap();
        let outcome = build_card_from_vector(&case["config"]);
        assert_eq!(outcome.is_ok(), accepted, "case {id}: outcome={outcome:?}");
        if let Ok(card) = outcome {
            if let Some(expected_path) = case["expect"].get("path").and_then(Value::as_str) {
                assert_eq!(card.path(), expected_path, "case {id}: path");
            }
            let doc = card.to_json();
            json_schema::SchemaRegistry::validate_standalone(
                "server-card.schema.json",
                "/$defs/ServerCard",
                &doc,
            )
            .unwrap_or_else(|e| panic!("case {id}: schema validation failed: {e}\ndoc={doc}"));
            // SC2: no private disclosure keys.
            let obj = doc.as_object().unwrap();
            for forbidden in [
                "tools",
                "resources",
                "prompts",
                "commands",
                "spaces",
                "plugins",
            ] {
                assert!(
                    !obj.contains_key(forbidden),
                    "case {id}: card must not contain {forbidden}"
                );
            }
        } else if let Err(err) = outcome {
            assert!(
                matches!(err, ServerError::InvalidServerCard(_)),
                "case {id}: expected InvalidServerCard, got {err:?}"
            );
        }
    }
}

#[test]
fn etag_vectors() {
    let data = vectors();
    for case in data["etag"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let actual = etag_matches(
            case["ifNoneMatch"].as_str().unwrap(),
            case["etag"].as_str().unwrap(),
        );
        assert_eq!(actual, case["expect"].as_bool().unwrap(), "case {id}");
    }
}

fn assert_http_case(
    id: &str,
    exp: &Value,
    status: u16,
    headers: &http::HeaderMap,
    body: &[u8],
    expected_etag: &str,
) {
    if let Some(code) = exp.get("status").and_then(Value::as_u64) {
        assert_eq!(status, code as u16, "case {id}: status");
    }
    if let Some(allowed) = exp.get("statusIn").and_then(Value::as_array) {
        assert!(
            allowed
                .iter()
                .any(|s| s.as_u64() == Some(u64::from(status))),
            "case {id}: status {status} not in {allowed:?}"
        );
    }
    if let Some(ct) = exp.get("contentType").and_then(Value::as_str) {
        assert_eq!(
            headers.get(CONTENT_TYPE).and_then(|v| v.to_str().ok()),
            Some(ct),
            "case {id}: Content-Type"
        );
    }
    if let Some(cc) = exp.get("cacheControl").and_then(Value::as_str) {
        assert_eq!(
            headers.get(CACHE_CONTROL).and_then(|v| v.to_str().ok()),
            Some(cc),
            "case {id}: Cache-Control"
        );
    }
    if let Some(allow) = exp.get("allow").and_then(Value::as_str) {
        assert_eq!(
            headers.get(ALLOW).and_then(|v| v.to_str().ok()),
            Some(allow),
            "case {id}: Allow"
        );
    }
    if let Some(cors) = exp.get("cors").and_then(Value::as_bool) {
        if cors {
            assert_eq!(
                headers
                    .get(ACCESS_CONTROL_ALLOW_ORIGIN)
                    .and_then(|v| v.to_str().ok()),
                Some("*"),
                "case {id}: ACAO"
            );
            assert_eq!(
                headers
                    .get(ACCESS_CONTROL_ALLOW_METHODS)
                    .and_then(|v| v.to_str().ok()),
                Some("GET, HEAD, OPTIONS"),
                "case {id}: ACAM"
            );
            assert_eq!(
                headers
                    .get(ACCESS_CONTROL_ALLOW_HEADERS)
                    .and_then(|v| v.to_str().ok()),
                Some("Content-Type, If-None-Match"),
                "case {id}: ACAH"
            );
            assert_eq!(
                headers
                    .get(ACCESS_CONTROL_EXPOSE_HEADERS)
                    .and_then(|v| v.to_str().ok()),
                Some("ETag"),
                "case {id}: ACEH"
            );
            assert_eq!(
                headers
                    .get(X_CONTENT_TYPE_OPTIONS)
                    .and_then(|v| v.to_str().ok()),
                Some("nosniff"),
                "case {id}: X-Content-Type-Options"
            );
        } else {
            assert!(
                headers.get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none(),
                "case {id}: must not send Access-Control-Allow-Origin"
            );
        }
    }
    if let Some(has_etag) = exp.get("hasEtag").and_then(Value::as_bool) {
        if has_etag {
            assert_eq!(
                headers.get(ETAG).and_then(|v| v.to_str().ok()),
                Some(expected_etag),
                "case {id}: ETag"
            );
        } else {
            assert!(headers.get(ETAG).is_none(), "case {id}: unexpected ETag");
        }
    }
    if let Some(non_empty) = exp.get("bodyNonEmpty").and_then(Value::as_bool) {
        assert_eq!(!body.is_empty(), non_empty, "case {id}: body non-empty");
        if non_empty {
            assert_eq!(
                headers
                    .get(CONTENT_LENGTH)
                    .and_then(|v| v.to_str().ok())
                    .and_then(|s| s.parse::<usize>().ok()),
                Some(body.len()),
                "case {id}: Content-Length"
            );
            let parsed: Value = serde_json::from_slice(body).expect("valid JSON body");
            json_schema::SchemaRegistry::validate_standalone(
                "server-card.schema.json",
                "/$defs/ServerCard",
                &parsed,
            )
            .unwrap_or_else(|e| panic!("case {id}: response body invalid: {e}"));
            assert_eq!(
                parsed["version"], "1.2.3",
                "case {id}: inherited serverInfo.version"
            );
        }
    }
}

#[tokio::test]
async fn http_vectors_plain_service() {
    let data = vectors();
    let enabled_server = base_server().with_server_card(sample_card()).unwrap();
    let expected_etag = enabled_server.server_card().unwrap().etag();
    let expected_len = enabled_server.server_card().unwrap().to_bytes().len();

    for case in data["http"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let server = if case["enabled"].as_bool().unwrap() {
            enabled_server.clone()
        } else {
            base_server()
        };
        let service = server
            .try_streamable_http_service(HttpOptions::default())
            .unwrap();
        let method = http::Method::from_bytes(case["method"].as_str().unwrap().as_bytes()).unwrap();
        let mut req = http::Request::builder()
            .method(method)
            .uri(case["path"].as_str().unwrap());
        for (k, v) in case["headers"].as_object().unwrap() {
            let val = v.as_str().unwrap().replace("$ETAG", &expected_etag);
            req = req.header(k.as_str(), val);
        }
        let req = req.body(Full::new(bytes::Bytes::new())).unwrap();
        let res = service.oneshot(req).await.unwrap();
        let status = res.status().as_u16();
        let headers = res.headers().clone();
        let body = res.into_body().collect().await.unwrap().to_bytes();

        assert_http_case(id, &case["expect"], status, &headers, &body, &expected_etag);
        if id == "get-200-with-cors-and-etag" {
            // Independently hash the received HTTP body bytes to verify ETag derivation.
            let digest = Sha256::digest(&body);
            let mut independent_etag = String::from("\"");
            for byte in &digest[..16] {
                independent_etag.push_str(&format!("{byte:02x}"));
            }
            independent_etag.push('"');
            assert_eq!(
                headers.get(ETAG).and_then(|v| v.to_str().ok()),
                Some(independent_etag.as_str()),
                "ETag must match independent SHA-256 of received body"
            );
            // Default supportedProtocolVersions must match rmcp::ServerHandler::supported_protocol_versions.
            let json: Value = serde_json::from_slice(&body).unwrap();
            let advertised = json["remotes"][0]["supportedProtocolVersions"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap().to_owned())
                .collect::<Vec<_>>();
            let negotiated = rmcp::ServerHandler::supported_protocol_versions(&enabled_server)
                .iter()
                .map(|v| v.as_str().to_owned())
                .collect::<Vec<_>>();
            assert_eq!(advertised, negotiated);
        }
        if id == "head-200-empty-body" {
            assert_eq!(
                headers
                    .get(CONTENT_LENGTH)
                    .and_then(|v| v.to_str().ok())
                    .and_then(|s| s.parse::<usize>().ok()),
                Some(expected_len),
                "HEAD Content-Length must equal GET byte length"
            );
        }
    }
}

#[tokio::test]
async fn host_validation_vectors() {
    let data = vectors();
    let server = base_server().with_server_card(sample_card()).unwrap();

    for case in data["hostValidation"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let host_value = if let Some(host) = case.get("host").and_then(Value::as_str) {
            host.to_owned()
        } else {
            let parts = case["hostParts"].as_object().unwrap();
            let prefix = parts["prefix"].as_str().unwrap();
            let ch = parts["repeatChar"].as_str().unwrap();
            let count = parts["repeatCount"].as_u64().unwrap() as usize;
            let suffix = parts["suffix"].as_str().unwrap();
            format!("{prefix}{}{suffix}", ch.repeat(count))
        };
        let opts = match case.get("allowedHosts").and_then(Value::as_array) {
            Some(list) => HttpOptions {
                allowed_hosts: list
                    .iter()
                    .map(|v| v.as_str().unwrap().to_owned())
                    .collect(),
                ..Default::default()
            },
            None => HttpOptions::default(),
        };
        let expected_status = case["expect"]
            .get("status")
            .and_then(Value::as_u64)
            .or_else(|| {
                case["expect"]
                    .get("statusByLanguage")
                    .and_then(|m| m.get("rust"))
                    .and_then(Value::as_u64)
            })
            .unwrap_or_else(|| panic!("case {id}: missing expected status"))
            as u16;

        let service = server.try_streamable_http_service(opts).unwrap();
        let req = http::Request::get("/mcp/server-card")
            .header(
                http::header::HOST,
                http::HeaderValue::from_bytes(host_value.as_bytes()).unwrap(),
            )
            .body(Full::new(bytes::Bytes::new()))
            .unwrap();
        let res = service.oneshot(req).await.unwrap();
        assert_eq!(
            res.status().as_u16(),
            expected_status,
            "case {id}: host={:?}",
            if host_value.len() > 64 {
                let prefix: String = host_value.chars().take(32).collect();
                format!("{prefix}...({} bytes)", host_value.len())
            } else {
                host_value.clone()
            }
        );
        if expected_status == 200 {
            assert_eq!(
                res.headers()
                    .get(ACCESS_CONTROL_ALLOW_ORIGIN)
                    .and_then(|v| v.to_str().ok()),
                Some("*"),
                "case {id}: ACAO"
            );
        } else {
            assert!(
                res.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none(),
                "case {id}: must not send Access-Control-Allow-Origin"
            );
            assert!(
                res.headers().get(ETAG).is_none(),
                "case {id}: must not send ETag"
            );
        }
    }
}

#[tokio::test]
async fn nested_mount_and_edge_cases() {
    let server = base_server().with_server_card(sample_card()).unwrap();
    let expected_etag = server.server_card().unwrap().etag();

    // Direct mount MUST NOT serve `/server-card` when card path is `/mcp/server-card`.
    let svc = server
        .try_streamable_http_service(HttpOptions::default())
        .unwrap();
    let req = http::Request::get("/server-card")
        .header("host", "localhost")
        .body(Full::new(bytes::Bytes::new()))
        .unwrap();
    let res = svc.oneshot(req).await.unwrap();
    assert_ne!(res.status(), http::StatusCode::OK);
    assert!(res.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

    // Prefix-stripped nested mount (`/server-card`) works when explicitly opted in.
    let svc = server
        .try_streamable_http_service(HttpOptions::default())
        .unwrap()
        .with_nested_mount();
    let req = http::Request::get("/server-card")
        .header("host", "localhost")
        .body(Full::new(bytes::Bytes::new()))
        .unwrap();
    let res = svc.oneshot(req).await.unwrap();
    assert_eq!(res.status(), http::StatusCode::OK);
    assert_eq!(
        res.headers().get(ETAG).and_then(|v| v.to_str().ok()),
        Some(expected_etag.as_str())
    );

    // Missing Host header -> 400 with no CORS.
    let svc = server
        .try_streamable_http_service(HttpOptions::default())
        .unwrap();
    let req = http::Request::get("/mcp/server-card")
        .body(Full::new(bytes::Bytes::new()))
        .unwrap();
    let res = svc.oneshot(req).await.unwrap();
    assert_eq!(res.status(), http::StatusCode::BAD_REQUEST);
    assert!(res.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

    // Multiple Host headers -> 400 with no CORS.
    let svc = server
        .try_streamable_http_service(HttpOptions::default())
        .unwrap();
    let req = http::Request::get("/mcp/server-card")
        .header("host", "localhost")
        .header("host", "evil.example")
        .body(Full::new(bytes::Bytes::new()))
        .unwrap();
    let res = svc.oneshot(req).await.unwrap();
    assert_eq!(res.status(), http::StatusCode::BAD_REQUEST);
    assert!(res.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

    // Multiple If-None-Match header lines: second matches -> 304.
    let svc = server
        .try_streamable_http_service(HttpOptions::default())
        .unwrap();
    let req = http::Request::get("/mcp/server-card")
        .header("host", "localhost")
        .header("if-none-match", "\"00000000000000000000000000000000\"")
        .header("if-none-match", format!("W/{expected_etag}"))
        .body(Full::new(bytes::Bytes::new()))
        .unwrap();
    let res = svc.oneshot(req).await.unwrap();
    assert_eq!(res.status(), http::StatusCode::NOT_MODIFIED);

    // Enabling ServerCard must NOT relax Origin or add CORS on `/mcp` itself.
    let svc = server
        .try_streamable_http_service(HttpOptions::default())
        .unwrap();
    let body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "server/discover",
        "params": {
            "_meta": {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {}
            }
        }
    });
    let req = http::Request::post("/mcp")
        .header("host", "localhost")
        .header("origin", "https://evil.example")
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2026-07-28")
        .header("mcp-method", "server/discover")
        .body(Full::new(bytes::Bytes::from(body.to_string())))
        .unwrap();
    let res = svc.oneshot(req).await.unwrap();
    assert_eq!(res.status(), http::StatusCode::FORBIDDEN);
    assert!(res.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

    // Host with userinfo or malformed/nonnumeric port -> 400 with no CORS.
    for bad_host in [
        "user@localhost",
        "localhost:abc",
        "localhost:",
        "localhost:99999",
        "[::1]:notaport",
        "[]",
    ] {
        let svc = server
            .try_streamable_http_service(HttpOptions::default())
            .unwrap();
        let req = http::Request::get("/mcp/server-card")
            .header("host", bad_host)
            .body(Full::new(bytes::Bytes::new()))
            .unwrap();
        let res = svc.oneshot(req).await.unwrap();
        assert_eq!(
            res.status(),
            http::StatusCode::BAD_REQUEST,
            "malformed Host {bad_host:?} must return 400"
        );
        assert!(res.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());
    }

    // HTTP/1.1 absolute-form without Host header -> 400 with no CORS (RFC 9112 §3.2).
    let svc = server
        .try_streamable_http_service(HttpOptions::default())
        .unwrap();
    let req = http::Request::builder()
        .method("GET")
        .version(http::Version::HTTP_11)
        .uri("http://localhost/mcp/server-card")
        .body(Full::new(bytes::Bytes::new()))
        .unwrap();
    let res = svc.oneshot(req).await.unwrap();
    assert_eq!(res.status(), http::StatusCode::BAD_REQUEST);
    assert!(res.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

    // Conflicting Host header vs target authority -> 400 with no CORS.
    let svc = server
        .try_streamable_http_service(HttpOptions::default())
        .unwrap();
    let req = http::Request::builder()
        .method("GET")
        .version(http::Version::HTTP_11)
        .uri("http://evil.example/mcp/server-card")
        .header("host", "localhost")
        .body(Full::new(bytes::Bytes::new()))
        .unwrap();
    let res = svc.oneshot(req).await.unwrap();
    assert_eq!(res.status(), http::StatusCode::BAD_REQUEST);
    assert!(res.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

    // HTTP/2 request using `:authority` without Host header -> allowed/disallowed per allowlist.
    let svc = server
        .try_streamable_http_service(HttpOptions::default())
        .unwrap();
    let req = http::Request::builder()
        .method("GET")
        .version(http::Version::HTTP_2)
        .uri("https://localhost/mcp/server-card")
        .body(Full::new(bytes::Bytes::new()))
        .unwrap();
    let res = svc.oneshot(req).await.unwrap();
    assert_eq!(res.status(), http::StatusCode::OK);

    let svc = server
        .try_streamable_http_service(HttpOptions::default())
        .unwrap();
    let req = http::Request::builder()
        .method("GET")
        .version(http::Version::HTTP_2)
        .uri("https://evil.example/mcp/server-card")
        .body(Full::new(bytes::Bytes::new()))
        .unwrap();
    let res = svc.oneshot(req).await.unwrap();
    assert_eq!(res.status(), http::StatusCode::FORBIDDEN);
    assert!(res.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

    // If-None-Match containing a non-ASCII obs-text tag alongside the matching tag -> 304.
    let svc = server
        .try_streamable_http_service(HttpOptions::default())
        .unwrap();
    let mut raw_inm = Vec::from(&b"\"\x80\xff\", "[..]);
    raw_inm.extend_from_slice(expected_etag.as_bytes());
    let req = http::Request::get("/mcp/server-card")
        .header("host", "localhost")
        .header(
            "if-none-match",
            http::HeaderValue::from_bytes(&raw_inm).unwrap(),
        )
        .body(Full::new(bytes::Bytes::new()))
        .unwrap();
    let res = svc.oneshot(req).await.unwrap();
    assert_eq!(res.status(), http::StatusCode::NOT_MODIFIED);

    // Oversized streamed body (no Content-Length) on card route -> 413 with no CORS.
    let small_opts = HttpOptions {
        max_body_bytes: 8,
        ..Default::default()
    };
    let svc = server.try_streamable_http_service(small_opts).unwrap();
    let req = http::Request::get("/mcp/server-card")
        .header("host", "localhost")
        .body(ChunkedBody::from_chunks(&[b"12345", b"67890"]))
        .unwrap();
    let res = svc.oneshot(req).await.unwrap();
    assert_eq!(res.status(), http::StatusCode::PAYLOAD_TOO_LARGE);
    assert!(res.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

    // Prerelease label containing `x` is valid (not a version range like `1.x`).
    let prerelease = sample_card().with_version("1.0.0-x").unwrap();
    assert_eq!(prerelease.version(), Some("1.0.0-x"));

    // Invalid fallback server version (a range) is rejected when card omits explicit version.
    let bad_server = McpServer::new(Arc::new(CommandRegistry::new()), "bad", "^1.0.0");
    let err = bad_server.with_server_card(sample_card()).err().unwrap();
    assert!(matches!(err, ServerError::InvalidServerCard(_)));
}

/// Streamed body whose `size_hint` carries no upper bound (simulating chunked transfer without
/// `Content-Length`), proving body-cap enforcement on streamed requests.
struct ChunkedBody {
    chunks: std::collections::VecDeque<bytes::Bytes>,
}

impl ChunkedBody {
    fn from_chunks(chunks: &[&'static [u8]]) -> Self {
        Self {
            chunks: chunks
                .iter()
                .map(|c| bytes::Bytes::from_static(c))
                .collect(),
        }
    }
}

impl http_body::Body for ChunkedBody {
    type Data = bytes::Bytes;
    type Error = std::convert::Infallible;

    fn poll_frame(
        mut self: std::pin::Pin<&mut Self>,
        _cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Result<http_body::Frame<Self::Data>, Self::Error>>> {
        std::task::Poll::Ready(
            self.chunks
                .pop_front()
                .map(|b| Ok(http_body::Frame::data(b))),
        )
    }
}

#[tokio::test]
async fn contract_advertisement_sc7() {
    let discover_body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "server/discover",
        "params": {
            "_meta": {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {}
            }
        }
    });

    // HTTP with ServerCard -> advertises server-card 1.0.
    let svc = base_server()
        .with_server_card(sample_card())
        .unwrap()
        .try_streamable_http_service(HttpOptions::default())
        .unwrap();
    let req = http::Request::post("/mcp")
        .header("host", "localhost")
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2026-07-28")
        .header("mcp-method", "server/discover")
        .body(Full::new(bytes::Bytes::from(discover_body.to_string())))
        .unwrap();
    let res = svc.oneshot(req).await.unwrap();
    assert_eq!(res.status(), http::StatusCode::OK);
    let body: Value =
        serde_json::from_slice(&res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let contract = parse_server_contract(body["result"].get("_meta")).unwrap();
    assert_eq!(
        contract
            .profiles
            .get("server-card")
            .map(|p| p.version.as_str()),
        Some("1.0")
    );

    // HTTP without ServerCard -> server-card absent.
    let svc = base_server()
        .try_streamable_http_service(HttpOptions::default())
        .unwrap();
    let req = http::Request::post("/mcp")
        .header("host", "localhost")
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2026-07-28")
        .header("mcp-method", "server/discover")
        .body(Full::new(bytes::Bytes::from(discover_body.to_string())))
        .unwrap();
    let res = svc.oneshot(req).await.unwrap();
    let body: Value =
        serde_json::from_slice(&res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let contract = parse_server_contract(body["result"].get("_meta")).unwrap();
    assert!(!contract.profiles.contains_key("server-card"));

    // Stdio with ServerCard -> server-card absent (HTTP-only profile).
    let server = base_server().with_server_card(sample_card()).unwrap();
    let mut stdio = common::Stdio::connect_modern(server);
    let reply = stdio
        .request(
            "server/discover",
            json!({
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                    "io.modelcontextprotocol/clientCapabilities": {}
                }
            }),
        )
        .await;
    let contract = parse_server_contract(reply["result"].get("_meta")).unwrap();
    assert!(!contract.profiles.contains_key("server-card"));
    drop(stdio);
}

#[cfg(feature = "server-auth")]
mod authorized_tests {
    use super::*;
    use afd::server::auth::{
        AuthRefusal, Authorization, Credentials, ProtectedResource, RuleCode, TokenVerifier,
    };

    struct RejectAll;

    #[async_trait]
    impl TokenVerifier for RejectAll {
        async fn verify(
            &self,
            _token: &str,
            _request: &http::request::Parts,
        ) -> Result<Credentials, AuthRefusal> {
            Err(AuthRefusal::new(RuleCode::Signature))
        }
    }

    fn auth_server(with_card: bool) -> McpServer {
        let metadata = ProtectedResource::new(
            "https://umbel.example.com/mcp",
            ["https://auth.example.com"],
        )
        .unwrap();
        let auth = Authorization::new(metadata, RejectAll).unwrap();
        let mut server = base_server().with_authorization(auth);
        if with_card {
            server = server.with_server_card(sample_card()).unwrap();
        }
        server
    }

    #[tokio::test]
    async fn authorized_service_serves_card_without_token_and_enforces_host() {
        let data = vectors();
        let enabled_server = auth_server(true);
        let expected_etag = enabled_server.server_card().unwrap().etag();
        let opts = || HttpOptions {
            allowed_hosts: vec!["localhost".to_owned(), "umbel.example.com".to_owned()],
            ..Default::default()
        };

        for case in data["http"].as_array().unwrap() {
            let id = case["id"].as_str().unwrap();
            let enabled = case["enabled"].as_bool().unwrap();
            let server = if enabled {
                enabled_server.clone()
            } else {
                auth_server(false)
            };
            let service = server.authorized_http_service(opts()).unwrap();
            let method =
                http::Method::from_bytes(case["method"].as_str().unwrap().as_bytes()).unwrap();
            let mut req = http::Request::builder()
                .method(method)
                .uri(case["path"].as_str().unwrap());
            for (k, v) in case["headers"].as_object().unwrap() {
                let val = v.as_str().unwrap().replace("$ETAG", &expected_etag);
                req = req.header(k.as_str(), val);
            }
            let req = req.body(Full::new(bytes::Bytes::new())).unwrap();
            let res = service.oneshot(req).await.unwrap();
            let status = res.status().as_u16();
            let headers = res.headers().clone();
            let body = res.into_body().collect().await.unwrap().to_bytes();

            if !enabled {
                // Behind BearerLayer, an unconfigured card path requires a bearer token (401)
                // and never sends CORS headers.
                assert_eq!(status, 401, "case {id}: disabled card behind auth -> 401");
                assert!(headers.get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());
            } else {
                assert_http_case(id, &case["expect"], status, &headers, &body, &expected_etag);
            }
        }

        // `/mcp` itself still requires a bearer token (401) and sends no CORS headers.
        let service = enabled_server.authorized_http_service(opts()).unwrap();
        let req = http::Request::post("/mcp")
            .header("host", "umbel.example.com")
            .body(Full::new(bytes::Bytes::from_static(b"{}")))
            .unwrap();
        let res = service.oneshot(req).await.unwrap();
        assert_eq!(res.status(), http::StatusCode::UNAUTHORIZED);
        assert!(res.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

        // Standalone BearerLayer without `with_allowed_hosts` fails closed to loopback:
        // missing Host -> 400, disallowed Host -> 403, both without CORS.
        let inner = enabled_server.try_streamable_http_service(opts()).unwrap();
        let layer = enabled_server.bearer_layer().unwrap();
        let service = tower_layer::Layer::layer(&layer, inner.clone());
        let req = http::Request::get("/mcp/server-card")
            .body(Full::new(bytes::Bytes::new()))
            .unwrap();
        let res = service.oneshot(req).await.unwrap();
        assert_eq!(res.status(), http::StatusCode::BAD_REQUEST);
        assert!(res.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

        let service = tower_layer::Layer::layer(&layer, inner);
        let req = http::Request::get("/mcp/server-card")
            .header("host", "evil.example.net")
            .body(Full::new(bytes::Bytes::new()))
            .unwrap();
        let res = service.oneshot(req).await.unwrap();
        assert_eq!(res.status(), http::StatusCode::FORBIDDEN);
        assert!(res.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

        // Oversized streamed body when Authorization cap is smaller -> 413 with no CORS.
        let metadata = ProtectedResource::new(
            "https://umbel.example.com/mcp",
            ["https://auth.example.com"],
        )
        .unwrap();
        let small_auth = Authorization::new(metadata, RejectAll)
            .unwrap()
            .with_max_body_bytes(8);
        let small_server = base_server()
            .with_authorization(small_auth)
            .with_server_card(sample_card())
            .unwrap();
        let service = small_server.authorized_http_service(opts()).unwrap();
        let req = http::Request::get("/mcp/server-card")
            .header("host", "umbel.example.com")
            .body(ChunkedBody::from_chunks(&[b"12345", b"67890"]))
            .unwrap();
        let res = service.oneshot(req).await.unwrap();
        assert_eq!(res.status(), http::StatusCode::PAYLOAD_TOO_LARGE);
        assert!(res.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

        // Oversized streamed body when HttpOptions cap is smaller than Authorization's default
        // 1 MiB cap -> 413 with no CORS.
        let small_http_opts = HttpOptions {
            max_body_bytes: 8,
            ..opts()
        };
        let service = enabled_server
            .authorized_http_service(small_http_opts)
            .unwrap();
        let req = http::Request::get("/mcp/server-card")
            .header("host", "umbel.example.com")
            .body(ChunkedBody::from_chunks(&[b"12345", b"67890"]))
            .unwrap();
        let res = service.oneshot(req).await.unwrap();
        assert_eq!(res.status(), http::StatusCode::PAYLOAD_TOO_LARGE);
        assert!(res.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

        // Nested mount behind a prefix-stripping router with BearerLayer:
        // without `BearerLayer::with_nested_mount()`, `/server-card` is rejected with 401;
        // with `with_nested_mount()`, anonymous GET `/server-card` succeeds with 200 and ETag.
        let nested_inner = enabled_server
            .try_streamable_http_service(opts())
            .unwrap()
            .with_nested_mount();
        let unnested_layer = enabled_server
            .bearer_layer()
            .unwrap()
            .with_allowed_hosts(["umbel.example.com"]);
        let service = tower_layer::Layer::layer(&unnested_layer, nested_inner.clone());
        let req = http::Request::get("/server-card")
            .header("host", "umbel.example.com")
            .body(Full::new(bytes::Bytes::new()))
            .unwrap();
        let res = service.oneshot(req).await.unwrap();
        assert_eq!(res.status(), http::StatusCode::UNAUTHORIZED);
        assert!(res.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

        let nested_layer = unnested_layer.with_nested_mount();
        let service = tower_layer::Layer::layer(&nested_layer, nested_inner);
        let req = http::Request::get("/server-card")
            .header("host", "umbel.example.com")
            .body(Full::new(bytes::Bytes::new()))
            .unwrap();
        let res = service.oneshot(req).await.unwrap();
        assert_eq!(res.status(), http::StatusCode::OK);
        assert_eq!(
            res.headers().get(ETAG).and_then(|v| v.to_str().ok()),
            Some(expected_etag.as_str())
        );
    }
}

#[test]
fn shared_host_helpers_cover_strict_empty_allowlist_bare_ipv6_and_ports() {
    let allowlist = vec!["[::1]".to_owned(), "Example.Test:8443".to_owned()];
    let rel_uri: http::Uri = "/.well-known/ai-catalog.json".parse().unwrap();

    // Valid IPv6 normalization and case-insensitive port-pinned allowlist entries.
    for host in ["[::1]", "[0:0:0:0:0:0:0:1]:9443", "example.test:8443"] {
        let mut headers = http::HeaderMap::new();
        headers.insert(
            http::header::HOST,
            http::HeaderValue::from_str(host).unwrap(),
        );
        assert!(
            reject_disallowed_host(http::Version::HTTP_11, &rel_uri, &headers, &allowlist)
                .is_none()
        );
        assert!(reject_disallowed_host_strict(
            http::Version::HTTP_11,
            &rel_uri,
            &headers,
            &allowlist
        )
        .is_none());
    }

    // Bare (unbracketed) IPv6 allowlist entry admits bracketed IPv6 requests.
    let bare_ipv6 = vec!["::1".to_owned()];
    let mut headers = http::HeaderMap::new();
    headers.insert(
        http::header::HOST,
        http::HeaderValue::from_static("[::1]:443"),
    );
    assert!(
        reject_disallowed_host_strict(http::Version::HTTP_11, &rel_uri, &headers, &bare_ipv6)
            .is_none()
    );

    // Wrong or missing port on a port-pinned allowlist entry -> 403, no CORS.
    for host in ["example.test:9443", "example.test"] {
        let mut headers = http::HeaderMap::new();
        headers.insert(
            http::header::HOST,
            http::HeaderValue::from_str(host).unwrap(),
        );
        let err =
            reject_disallowed_host_strict(http::Version::HTTP_11, &rel_uri, &headers, &allowlist)
                .expect("wrong port must be rejected");
        assert_eq!(err.status(), http::StatusCode::FORBIDDEN);
        assert!(err.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());
    }

    // Empty allowlist: `reject_disallowed_host` admits valid hosts, while
    // `reject_disallowed_host_strict` fails closed with 403 (and still returns 400 on bad syntax).
    let mut valid_host = http::HeaderMap::new();
    valid_host.insert(
        http::header::HOST,
        http::HeaderValue::from_static("127.0.0.1"),
    );
    assert!(reject_disallowed_host(http::Version::HTTP_11, &rel_uri, &valid_host, &[]).is_none());
    let strict_empty =
        reject_disallowed_host_strict(http::Version::HTTP_11, &rel_uri, &valid_host, &[])
            .expect("strict helper must reject empty allowlist");
    assert_eq!(strict_empty.status(), http::StatusCode::FORBIDDEN);
    assert!(strict_empty
        .headers()
        .get(ACCESS_CONTROL_ALLOW_ORIGIN)
        .is_none());

    let empty_headers = http::HeaderMap::new();
    let missing_strict =
        reject_disallowed_host_strict(http::Version::HTTP_11, &rel_uri, &empty_headers, &[])
            .expect("missing Host must return 400 before empty-allowlist 403");
    assert_eq!(missing_strict.status(), http::StatusCode::BAD_REQUEST);
    assert!(missing_strict
        .headers()
        .get(ACCESS_CONTROL_ALLOW_ORIGIN)
        .is_none());

    // HTTP/2 `:authority` without Host header obeys strict empty-allowlist fail-closed rule.
    let abs_uri: http::Uri = "https://example.test:8443/.well-known/ai-catalog.json"
        .parse()
        .unwrap();
    assert!(reject_disallowed_host_strict(
        http::Version::HTTP_2,
        &abs_uri,
        &empty_headers,
        &allowlist
    )
    .is_none());
    let h2_empty =
        reject_disallowed_host_strict(http::Version::HTTP_2, &abs_uri, &empty_headers, &[])
            .unwrap();
    assert_eq!(h2_empty.status(), http::StatusCode::FORBIDDEN);

    // Non-ASCII Host header bytes -> 400, no CORS.
    let mut non_ascii = http::HeaderMap::new();
    non_ascii.insert(
        http::header::HOST,
        http::HeaderValue::from_bytes(b"bad\xffhost").unwrap(),
    );
    let err =
        reject_disallowed_host_strict(http::Version::HTTP_11, &rel_uri, &non_ascii, &allowlist)
            .unwrap();
    assert_eq!(err.status(), http::StatusCode::BAD_REQUEST);
    assert!(err.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());
}

struct FailingBody;

impl http_body::Body for FailingBody {
    type Data = bytes::Bytes;
    type Error = std::io::Error;

    fn poll_frame(
        self: std::pin::Pin<&mut Self>,
        _cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Result<http_body::Frame<Self::Data>, Self::Error>>> {
        std::task::Poll::Ready(Some(Err(std::io::Error::other("stream broken"))))
    }
}

#[tokio::test]
async fn shared_public_document_etag_cors_and_body_cap_helpers() {
    // Strong ETag matches SHA-256 first 16 bytes lowercase hex quoted.
    let payload = br#"{"specVersion":"0.9","entries":[]}"#;
    let etag = compute_etag(payload);
    let digest = Sha256::digest(payload);
    let mut expected = String::from("\"");
    for byte in &digest[..16] {
        let _ = write!(&mut expected, "{byte:02x}");
    }
    expected.push('"');
    assert_eq!(etag, expected);

    // Raw-byte If-None-Match preserves valid matches alongside non-ASCII obs-text bytes.
    let mut raw_header = b"\"obs-\xff-tag\", W/".to_vec();
    raw_header.extend_from_slice(etag.as_bytes());
    assert!(etag_matches_bytes(&raw_header, &etag));
    assert!(!etag_matches_bytes(b"\"obs-\xff-tag\"", &etag));

    // CORS helper writes the exact four public discovery headers.
    let mut cors_headers = http::HeaderMap::new();
    apply_public_cors_headers(&mut cors_headers);
    assert_eq!(
        cors_headers
            .get(ACCESS_CONTROL_ALLOW_ORIGIN)
            .and_then(|v| v.to_str().ok()),
        Some("*")
    );
    assert_eq!(
        cors_headers
            .get(ACCESS_CONTROL_ALLOW_METHODS)
            .and_then(|v| v.to_str().ok()),
        Some("GET, HEAD, OPTIONS")
    );
    assert_eq!(
        cors_headers
            .get(ACCESS_CONTROL_ALLOW_HEADERS)
            .and_then(|v| v.to_str().ok()),
        Some("Content-Type, If-None-Match")
    );
    assert_eq!(
        cors_headers
            .get(ACCESS_CONTROL_EXPOSE_HEADERS)
            .and_then(|v| v.to_str().ok()),
        Some("ETag")
    );

    // plain_text_error sets text/plain, no-store, nosniff, and no CORS.
    let err_resp = plain_text_error(http::StatusCode::FORBIDDEN, "Forbidden\n");
    assert_eq!(err_resp.status(), http::StatusCode::FORBIDDEN);
    assert_eq!(
        err_resp
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("text/plain; charset=utf-8")
    );
    assert_eq!(
        err_resp
            .headers()
            .get(CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    assert_eq!(
        err_resp
            .headers()
            .get(X_CONTENT_TYPE_OPTIONS)
            .and_then(|v| v.to_str().ok()),
        Some("nosniff")
    );
    assert!(err_resp
        .headers()
        .get(ACCESS_CONTROL_ALLOW_ORIGIN)
        .is_none());

    // PublicDocument rejects empty, whitespace-padded, and header-injected values.
    for bad in [
        "",
        "   ",
        " application/json",
        "application/json\r\nX-Evil: 1",
    ] {
        assert!(
            matches!(
                PublicDocument::new(payload.to_vec(), bad),
                Err(ServerError::InvalidPublicDocument(_))
            ),
            "PublicDocument::new must reject {bad:?}"
        );
    }
    let doc = PublicDocument::new(payload.to_vec(), "application/ai-catalog+json").unwrap();
    assert_eq!(doc.etag(), etag);
    assert_eq!(doc.media_type(), "application/ai-catalog+json");
    assert_eq!(doc.cache_control(), SERVER_CARD_CACHE_CONTROL);
    assert_eq!(doc.bytes().as_ref(), payload);
    for bad in ["", "public\r\nX-Evil: 1"] {
        assert!(
            matches!(
                doc.clone().with_cache_control(bad),
                Err(ServerError::InvalidPublicDocument(_))
            ),
            "with_cache_control must reject {bad:?}"
        );
    }

    // Custom Cache-Control propagates to GET, HEAD, OPTIONS, and 304 while 405 stays no-store.
    let custom_cc = "public, max-age=60";
    let custom_doc = doc.with_cache_control(custom_cc).unwrap();
    assert_eq!(custom_doc.cache_control(), custom_cc);

    let empty_headers = http::HeaderMap::new();
    let get = custom_doc.respond(&http::Method::GET, &empty_headers);
    assert_eq!(get.status(), http::StatusCode::OK);
    assert_eq!(
        get.headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("application/ai-catalog+json")
    );
    assert_eq!(
        get.headers()
            .get(CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some(custom_cc)
    );
    assert_eq!(
        get.headers().get(ETAG).and_then(|v| v.to_str().ok()),
        Some(etag.as_str())
    );
    assert_eq!(
        get.headers()
            .get(ACCESS_CONTROL_ALLOW_ORIGIN)
            .and_then(|v| v.to_str().ok()),
        Some("*")
    );
    assert_eq!(
        get.into_body().collect().await.unwrap().to_bytes().as_ref(),
        payload
    );

    let head = custom_doc.respond(&http::Method::HEAD, &empty_headers);
    assert_eq!(head.status(), http::StatusCode::OK);
    assert_eq!(
        head.headers()
            .get(CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok()),
        Some(payload.len().to_string().as_str())
    );
    assert!(head
        .into_body()
        .collect()
        .await
        .unwrap()
        .to_bytes()
        .is_empty());

    let mut obs_inm = http::HeaderMap::new();
    obs_inm.insert(
        http::header::IF_NONE_MATCH,
        http::HeaderValue::from_bytes(&raw_header).unwrap(),
    );
    let not_mod = custom_doc.respond(&http::Method::GET, &obs_inm);
    assert_eq!(not_mod.status(), http::StatusCode::NOT_MODIFIED);
    assert_eq!(
        not_mod
            .headers()
            .get(CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some(custom_cc)
    );
    assert_eq!(
        not_mod
            .headers()
            .get(ACCESS_CONTROL_ALLOW_ORIGIN)
            .and_then(|v| v.to_str().ok()),
        Some("*")
    );

    let opts = custom_doc.respond(&http::Method::OPTIONS, &empty_headers);
    assert_eq!(opts.status(), http::StatusCode::NO_CONTENT);
    assert_eq!(
        opts.headers()
            .get(CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some(custom_cc)
    );
    assert_eq!(
        opts.headers()
            .get(ACCESS_CONTROL_ALLOW_ORIGIN)
            .and_then(|v| v.to_str().ok()),
        Some("*")
    );

    let post = custom_doc.respond(&http::Method::POST, &empty_headers);
    assert_eq!(post.status(), http::StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(
        post.headers().get(ALLOW).and_then(|v| v.to_str().ok()),
        Some("GET, HEAD, OPTIONS")
    );
    assert_eq!(
        post.headers()
            .get(CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    assert!(post.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

    // reject_oversized_body enforces Content-Length, streamed cap, and unreadable stream errors.
    let mut big_cl = http::HeaderMap::new();
    big_cl.insert(CONTENT_LENGTH, http::HeaderValue::from_static("64"));
    let err = reject_oversized_body(&big_cl, Full::new(bytes::Bytes::new()), 16)
        .await
        .expect("Content-Length > cap must return 413");
    assert_eq!(err.status(), http::StatusCode::PAYLOAD_TOO_LARGE);
    assert!(err.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

    let unreadable = reject_oversized_body(&empty_headers, FailingBody, 16)
        .await
        .expect("unreadable body stream must return 400");
    assert_eq!(unreadable.status(), http::StatusCode::BAD_REQUEST);
    assert!(unreadable
        .headers()
        .get(ACCESS_CONTROL_ALLOW_ORIGIN)
        .is_none());

    assert!(
        reject_oversized_body(&empty_headers, ChunkedBody::from_chunks(&[b"12345"]), 16)
            .await
            .is_none()
    );
}

#[test]
fn public_document_rejects_non_ascii_header_values() {
    assert!(matches!(
        PublicDocument::new(b"{}\n".as_slice(), "application/js\u{00f6}n"),
        Err(ServerError::InvalidPublicDocument(_))
    ));
    let doc = PublicDocument::new(b"{}\n".as_slice(), "application/json").unwrap();
    assert!(matches!(
        doc.with_cache_control("public, max-age=\u{00f6}"),
        Err(ServerError::InvalidPublicDocument(_))
    ));
}
