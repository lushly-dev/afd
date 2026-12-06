//! Specification-authored HTTP profile vectors (`spec/http.md`, `spec/vectors/http.json`).
#![cfg(all(feature = "server", feature = "approval"))]

use std::path::PathBuf;
use std::sync::Arc;

use afd::approval::{
    create_approval_middleware, ApprovalMiddlewareOptions, ApprovalNonceStore, ApprovalRelay,
    ApprovalReplay,
};
use afd::server::{ConfirmationMode, HttpOptions, McpServer, ServerInstances, ToolStrategy};
use afd::{
    success, CommandContext, CommandDefinition, CommandHandler, CommandRegistry, CommandResult,
};
use async_trait::async_trait;
use http_body_util::{BodyExt, Full};
use serde_json::{json, Value};
use tower::ServiceExt;

fn vectors() -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../spec/vectors/http.json");
    let text = std::fs::read_to_string(&path).expect("read spec/vectors/http.json");
    serde_json::from_str(&text).expect("parse spec/vectors/http.json")
}

struct SharedNonceStore;

#[async_trait]
impl ApprovalNonceStore for SharedNonceStore {
    async fn consume(&self, _nonce: &str, _expires_at: i64) -> bool {
        true
    }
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
    registry
        .register_with_schema(
            echo,
            json!({
                "type": "object",
                "properties": { "text": { "type": "string" } },
                "required": ["text"]
            }),
        )
        .unwrap();
    McpServer::new(Arc::new(registry), "http-vectors", "1.0.0")
        .with_tool_strategy(ToolStrategy::Individual)
        .with_instances(ServerInstances::Single)
}

#[tokio::test]
async fn http_header_vectors() {
    let data = vectors();
    for case in data["headers"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let service = base_server()
            .try_streamable_http_service(HttpOptions::default())
            .unwrap();
        let mut req = http::Request::post("/mcp")
            .header("host", "localhost")
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream");
        for (k, v) in case["headers"].as_object().unwrap() {
            req = req.header(k.as_str(), v.as_str().unwrap());
        }
        let req = req
            .body(Full::new(bytes::Bytes::from(case["body"].to_string())))
            .unwrap();
        let res = service.oneshot(req).await.unwrap();
        let status = res.status().as_u16();
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        let text = String::from_utf8_lossy(&bytes).to_string();
        let json: Value = serde_json::from_str(&text).unwrap_or(Value::Null);

        let exp = &case["expect"];
        if let Some(code) = exp.get("status").and_then(Value::as_u64) {
            assert_eq!(status, code as u16, "case {id}: status (body={text})");
        }
        if let Some(allowed) = exp.get("statusIn").and_then(Value::as_array) {
            assert!(
                allowed.iter().any(|s| s.as_u64() == Some(status as u64)),
                "case {id}: status {status} not in {allowed:?} (body={text})"
            );
        }
        if exp
            .get("hasResult")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            assert!(
                json.get("result").is_some(),
                "case {id}: expected result in {json}"
            );
        }
        if let Some(rpc_code) = exp.get("jsonRpcErrorCode").and_then(Value::as_i64) {
            assert_eq!(
                json["error"]["code"].as_i64(),
                Some(rpc_code),
                "case {id}: jsonRpcErrorCode in {json}"
            );
        }
    }
}

#[tokio::test]
async fn http_method_vectors() {
    let data = vectors();
    for case in data["methods"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let service = base_server()
            .try_streamable_http_service(HttpOptions::default())
            .unwrap();
        let method = http::Method::from_bytes(case["method"].as_str().unwrap().as_bytes()).unwrap();
        let mut req = http::Request::builder()
            .method(method)
            .uri("/mcp")
            .header("host", "localhost");
        for (k, v) in case["headers"].as_object().unwrap() {
            req = req.header(k.as_str(), v.as_str().unwrap());
        }
        let req = req.body(Full::new(bytes::Bytes::new())).unwrap();
        let res = service.oneshot(req).await.unwrap();
        assert_eq!(
            res.status().as_u16(),
            case["expect"]["status"].as_u64().unwrap() as u16,
            "case {id}"
        );
    }
}

#[tokio::test]
async fn http_security_vectors() {
    let data = vectors();
    for case in data["security"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let allowed_origins: Vec<String> = case["allowedOrigins"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect();
        let opts = HttpOptions {
            allowed_origins,
            ..Default::default()
        };
        let service = base_server().try_streamable_http_service(opts).unwrap();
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
        let hdrs = case["headers"].as_object().unwrap();
        let host = hdrs
            .get("Host")
            .and_then(Value::as_str)
            .unwrap_or("localhost");
        let mut req = http::Request::post("/mcp")
            .header("host", host)
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", "2026-07-28")
            .header("mcp-method", "server/discover");
        for (k, v) in hdrs {
            if !k.eq_ignore_ascii_case("host") {
                req = req.header(k.as_str(), v.as_str().unwrap());
            }
        }
        let req = req
            .body(Full::new(bytes::Bytes::from(body.to_string())))
            .unwrap();
        let res = service.oneshot(req).await.unwrap();
        let status = res.status().as_u16();
        let allowed = case["expect"]["statusIn"].as_array().unwrap();
        assert!(
            allowed.iter().any(|s| s.as_u64() == Some(status as u64)),
            "case {id}: status {status} not in {allowed:?}"
        );
    }
}

#[tokio::test]
async fn http_body_cap_vectors() {
    let data = vectors();
    let cap = data["bodyCap"]["maxBodyBytes"].as_u64().unwrap() as usize;
    for case in data["bodyCap"]["cases"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let opts = HttpOptions {
            max_body_bytes: cap,
            ..Default::default()
        };
        let service = base_server().try_streamable_http_service(opts).unwrap();
        let text = "a".repeat(case["textLength"].as_u64().unwrap() as usize);
        let body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "item-echo",
                "arguments": { "text": text },
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                    "io.modelcontextprotocol/clientCapabilities": {}
                }
            }
        });
        let req = http::Request::post("/mcp")
            .header("host", "localhost")
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", "2026-07-28")
            .header("mcp-method", "tools/call")
            .header("mcp-name", "item-echo")
            .body(Full::new(bytes::Bytes::from(body.to_string())))
            .unwrap();
        let res = service.oneshot(req).await.unwrap();
        assert_eq!(
            res.status().as_u16(),
            case["expect"]["status"].as_u64().unwrap() as u16,
            "case {id}"
        );
    }
}

#[test]
fn http_instances_vectors() {
    let data = vectors();
    for case in data["instances"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let cfg = &case["config"];
        let registry = CommandRegistry::new();
        let mut echo = CommandDefinition::new("item-echo", "Echo", vec![], Echo);
        echo.expose.mcp = true;
        registry.register(echo).unwrap();

        if let Some(approval_cfg) = cfg["approval"].as_object() {
            let mut opts = ApprovalMiddlewareOptions::from_secret("a".repeat(32));
            if approval_cfg["replay"].as_str() == Some("within-ttl") {
                opts = opts.with_replay(ApprovalReplay::WithinTtl);
            }
            if approval_cfg["hasNonceStore"].as_bool() == Some(true) {
                opts = opts.with_nonce_store(SharedNonceStore);
            }
            if approval_cfg["relay"].as_str() == Some("mcp-elicitation") {
                opts = opts.with_relay(ApprovalRelay::McpElicitation);
            }
            registry.add_middleware(create_approval_middleware(opts).unwrap());
        }

        let instances = match cfg["instances"].as_str().unwrap() {
            "single" => ServerInstances::Single,
            "multiple" => ServerInstances::Multiple,
            other => panic!("unknown instances: {other}"),
        };
        let confirmations = match cfg["confirmations"].as_str().unwrap() {
            "off" => ConfirmationMode::Off,
            "enforce" => ConfirmationMode::Enforce,
            "require-human" => ConfirmationMode::RequireHuman,
            other => panic!("unknown confirmations: {other}"),
        };

        let server = McpServer::new(Arc::new(registry), "http-vectors", "1.0.0")
            .with_instances(instances)
            .with_confirmations(confirmations);

        let key_result: Result<McpServer, afd::server::ServerError> =
            if let Some(n) = cfg.get("confirmationKeyBytes").and_then(Value::as_u64) {
                server.with_confirmation_key(vec![b'k'; n as usize])
            } else {
                Ok(server)
            };

        let outcome = key_result.and_then(|s| s.validate());
        assert_eq!(
            outcome.is_ok(),
            case["expect"]["accepted"].as_bool().unwrap(),
            "case {id}: outcome={outcome:?}"
        );
    }
}
