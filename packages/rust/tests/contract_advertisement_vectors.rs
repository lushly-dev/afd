//! Shared vector suite for `_meta["dev.afd/contract"]`
//! (`spec/vectors/contract-advertisement.json`, #1927).

use std::collections::BTreeMap;
use std::path::PathBuf;

use afd::{
    build_server_contract, parse_server_contract, ServerContractProfile, CONTRACT_META_KEY,
    CONTRACT_VERSION, RUST_SUPPORTED_PROFILES,
};
use serde_json::Value;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn vectors() -> Value {
    let text =
        std::fs::read_to_string(repo_root().join("spec/vectors/contract-advertisement.json"))
            .expect("read spec/vectors/contract-advertisement.json");
    serde_json::from_str(&text).expect("parse contract-advertisement.json")
}

#[test]
fn contract_version_and_supported_profiles_match_registry() {
    assert_eq!(CONTRACT_META_KEY, "dev.afd/contract");
    let spec_version = std::fs::read_to_string(repo_root().join("spec/VERSION"))
        .expect("read spec/VERSION")
        .trim()
        .to_owned();
    assert_eq!(CONTRACT_VERSION, spec_version);
    assert_eq!(
        vectors()["coreVersion"].as_str(),
        Some(spec_version.as_str())
    );

    let registry: Value = serde_json::from_str(
        &std::fs::read_to_string(repo_root().join("spec/registry.json"))
            .expect("read spec/registry.json"),
    )
    .expect("parse registry.json");
    let rust_caps: Value = serde_json::from_str(
        &std::fs::read_to_string(repo_root().join("spec/capabilities/rust.json"))
            .expect("read spec/capabilities/rust.json"),
    )
    .expect("parse rust.json");

    let mut expected: BTreeMap<String, String> = BTreeMap::new();
    for profile in registry["profiles"].as_array().unwrap() {
        let id = profile["id"].as_str().unwrap();
        let ver = profile["version"].as_str().unwrap();
        let statuses: Vec<&str> = profile["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|cap| {
                let status = rust_caps["capabilities"][cap.as_str().unwrap()]["status"]
                    .as_str()
                    .unwrap();
                if status == "na" {
                    None
                } else {
                    Some(status)
                }
            })
            .collect();
        if !statuses.is_empty() && statuses.iter().all(|s| *s == "yes") {
            expected.insert(id.to_owned(), ver.to_owned());
        }
    }

    let actual: BTreeMap<String, String> = RUST_SUPPORTED_PROFILES
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect();
    assert_eq!(actual, expected);
}

#[test]
fn builder_vectors() {
    let data = vectors();
    for case in data["builder"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let version = case["version"].as_str().unwrap();
        let profiles: Vec<(&str, &str)> = case["profiles"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str().unwrap()))
            .collect();
        let built = build_server_contract(profiles, version);
        if let Some(expect_keys) = case.get("expectKeys").and_then(Value::as_array) {
            let actual_keys: Vec<&str> = built.profiles.keys().map(String::as_str).collect();
            let exp_keys: Vec<&str> = expect_keys.iter().map(|v| v.as_str().unwrap()).collect();
            assert_eq!(actual_keys, exp_keys, "case {id}: keys");
        }
        assert_eq!(
            serde_json::to_string(&built).unwrap(),
            case["expectJson"].as_str().unwrap(),
            "case {id}: json"
        );
    }
}

#[test]
fn client_parser_vectors() {
    let data = vectors();
    for case in data["client"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let meta = if case["meta"].is_null() {
            None
        } else {
            Some(&case["meta"])
        };
        let parsed = parse_server_contract(meta);
        if case["expect"].is_null() {
            assert!(parsed.is_none(), "case {id}: expected None, got {parsed:?}");
        } else {
            let contract = parsed.unwrap_or_else(|| panic!("case {id}: expected Some"));
            assert_eq!(
                contract.version,
                case["expect"]["version"].as_str().unwrap(),
                "case {id}: version"
            );
            let mut expected_profiles = BTreeMap::new();
            for (k, v) in case["expect"]["profiles"].as_object().unwrap() {
                expected_profiles.insert(
                    k.clone(),
                    ServerContractProfile {
                        version: v["version"].as_str().unwrap().to_owned(),
                    },
                );
            }
            assert_eq!(contract.profiles, expected_profiles, "case {id}: profiles");
        }
    }
}

#[cfg(all(feature = "server", feature = "approval"))]
mod server_tests {
    use std::sync::Arc;

    use afd::approval::{create_approval_middleware, ApprovalMiddlewareOptions};
    use afd::server::{
        ConfirmationMode, HttpOptions, McpServer, ResourceContents, ResourceEntry,
        ResourceProvider, ResourceReadError, ServerInstances, TaskOptions, ToolStrategy,
    };
    use afd::{
        success, CommandContext, CommandDefinition, CommandHandler, CommandRegistry, CommandResult,
        ContextConfig, IdempotencyOptions, TaskSupport,
    };
    use async_trait::async_trait;
    use http_body_util::{BodyExt, Full};
    use rmcp::service::ServiceExt as _;
    use serde_json::{json, Value};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tower::ServiceExt;

    use super::*;

    struct Echo;

    #[async_trait]
    impl CommandHandler for Echo {
        async fn execute(&self, input: Value, _context: CommandContext) -> CommandResult<Value> {
            let val = input.get("value").and_then(Value::as_str).unwrap_or("ok");
            success(json!({ "value": val }))
        }
    }

    struct StaticResources;

    #[async_trait]
    impl ResourceProvider for StaticResources {
        fn list(&self) -> Vec<ResourceEntry> {
            vec![ResourceEntry::new("ui://app/home", "home")
                .with_mime_type("text/html;profile=mcp-app")]
        }

        async fn read(&self, _uri: &str) -> Result<ResourceContents, ResourceReadError> {
            Ok(ResourceContents::text("<p>hi</p>"))
        }
    }

    fn build_server(features: &Value, is_http: bool) -> McpServer {
        let registry = CommandRegistry::new();
        let mut echo = CommandDefinition::new("item-echo", "Echo value", vec![], Echo);
        echo.expose.mcp = true;
        if features.get("tasks").and_then(Value::as_bool) == Some(true) {
            echo = echo.with_task(TaskSupport::Optional);
        }
        registry
            .register_with_schema(
                echo,
                json!({
                    "type": "object",
                    "properties": { "value": { "type": "string" } }
                }),
            )
            .unwrap();
        if features.get("approvals").and_then(Value::as_bool) == Some(true) {
            let mw = create_approval_middleware(ApprovalMiddlewareOptions::from_secret(
                b"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            ))
            .unwrap();
            registry.add_middleware(mw);
        }
        if features.get("idempotency").and_then(Value::as_bool) == Some(true) {
            registry
                .set_idempotency(IdempotencyOptions::default())
                .unwrap();
        }

        let mut server = McpServer::new(Arc::new(registry), "contract-vectors", "1.0.0")
            .with_tool_strategy(ToolStrategy::Individual)
            .with_instances(ServerInstances::Single);

        if features.get("confirmations").and_then(Value::as_bool) == Some(true) {
            server = server.with_confirmations(ConfirmationMode::Enforce);
        }
        if features.get("contexts").and_then(Value::as_bool) == Some(true) {
            server = server
                .with_contexts(vec![ContextConfig::new("work")])
                .unwrap();
        }
        if features.get("resourcesAndSkills").and_then(Value::as_bool) == Some(true) {
            server = server.with_resources(StaticResources);
        }
        if is_http && features.get("tasks").and_then(Value::as_bool) == Some(true) {
            server = server
                .with_context_hook(|_req, ctx| async move { Ok(ctx) })
                .with_task_options(TaskOptions::default().with_callers_identified_by_hook());
        }
        server
    }

    async fn query_stdio_contract(server: McpServer, era: &str) -> Value {
        let (client_io, server_io) = tokio::io::duplex(64 * 1024);
        let handle = tokio::spawn(async move {
            let _ = server.serve(server_io).await;
        });

        let (reader, mut writer) = tokio::io::split(client_io);
        let mut lines = BufReader::new(reader).lines();

        let req = if era == "modern" {
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "server/discover",
                "params": {
                    "_meta": {
                        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                        "io.modelcontextprotocol/clientCapabilities": {},
                        "io.modelcontextprotocol/clientInfo": { "name": "test", "version": "0" }
                    }
                }
            })
        } else {
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2025-11-25",
                    "capabilities": {},
                    "clientInfo": { "name": "test", "version": "0" }
                }
            })
        };

        let mut line = serde_json::to_string(&req).unwrap();
        line.push('\n');
        writer.write_all(line.as_bytes()).await.unwrap();
        writer.flush().await.unwrap();

        let raw = lines.next_line().await.unwrap().expect("response line");
        drop(writer);
        handle.abort();

        let resp: Value = serde_json::from_str(&raw).expect("parse JSON-RPC response");
        resp["result"]["_meta"][CONTRACT_META_KEY].clone()
    }

    async fn query_http_contract(server: McpServer, era: &str) -> Value {
        let svc = server.streamable_http_service(HttpOptions::default());
        let (req, is_modern) = if era == "modern" {
            let body = serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "server/discover",
                "params": {
                    "_meta": {
                        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                        "io.modelcontextprotocol/clientCapabilities": {},
                        "io.modelcontextprotocol/clientInfo": { "name": "test", "version": "0" }
                    }
                }
            }))
            .unwrap();
            let r = http::Request::builder()
                .method("POST")
                .uri("/mcp")
                .header("host", "127.0.0.1:8080")
                .header("content-type", "application/json")
                .header("accept", "application/json, text/event-stream")
                .header("mcp-protocol-version", "2026-07-28")
                .header("mcp-method", "server/discover")
                .body(Full::new(bytes::Bytes::from(body)))
                .unwrap();
            (r, true)
        } else {
            let body = serde_json::to_vec(&json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2025-11-25",
                    "capabilities": {},
                    "clientInfo": { "name": "test", "version": "0" }
                }
            }))
            .unwrap();
            let r = http::Request::builder()
                .method("POST")
                .uri("/mcp")
                .header("host", "127.0.0.1:8080")
                .header("content-type", "application/json")
                .header("accept", "application/json, text/event-stream")
                .body(Full::new(bytes::Bytes::from(body)))
                .unwrap();
            (r, false)
        };

        let resp = svc.oneshot(req).await.unwrap();
        assert_eq!(resp.status().as_u16(), 200);
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let text = String::from_utf8(bytes.to_vec()).unwrap();
        let json_str = if !is_modern {
            text.lines()
                .find_map(|l| l.strip_prefix("data: "))
                .unwrap_or(&text)
        } else {
            &text
        };
        let payload: Value = serde_json::from_str(json_str).expect("parse HTTP JSON-RPC response");
        payload["result"]["_meta"][CONTRACT_META_KEY].clone()
    }

    #[tokio::test]
    async fn server_vectors() {
        let data = vectors();
        let supported: BTreeMap<&str, &str> = RUST_SUPPORTED_PROFILES.iter().copied().collect();

        for case in data["server"].as_array().unwrap() {
            let id = case["id"].as_str().unwrap();
            let transport = case["transport"].as_str().unwrap();
            let features = &case["features"];
            let wants_auth = features.get("authorization").and_then(Value::as_bool) == Some(true);
            // Skip authorization-only assertion if server-auth is not enabled in this test build.
            for era in ["modern", "legacy"] {
                let server = build_server(features, transport == "http");
                let contract = if transport == "http" {
                    query_http_contract(server, era).await
                } else {
                    query_stdio_contract(server, era).await
                };
                assert_eq!(
                    contract["version"].as_str(),
                    Some(CONTRACT_VERSION),
                    "case {id} ({era}): version"
                );
                let profiles = contract["profiles"].as_object().expect("profiles object");
                let keys: Vec<&str> = profiles.keys().map(String::as_str).collect();
                let mut sorted = keys.clone();
                sorted.sort();
                assert_eq!(keys, sorted, "case {id} ({era}): key order");

                if let Some(present) = case.get("expectPresent").and_then(Value::as_array) {
                    for p in present {
                        let pid = p.as_str().unwrap();
                        assert_eq!(
                            profiles.get(pid),
                            Some(&json!({ "version": supported[pid] })),
                            "case {id} ({era}): expected {pid}"
                        );
                    }
                }
                if let Some(if_sup) = case.get("expectIfSupported").and_then(Value::as_array) {
                    for p in if_sup {
                        let pid = p.as_str().unwrap();
                        if pid == "authorization" && wants_auth {
                            // Tested in `tests/server_auth.rs` (`contract_advertises_authorization_on_http_only`).
                            continue;
                        }
                        if let Some(ver) = supported.get(pid) {
                            assert_eq!(
                                profiles.get(pid),
                                Some(&json!({ "version": ver })),
                                "case {id} ({era}): expected {pid}"
                            );
                        } else {
                            assert!(
                                !profiles.contains_key(pid),
                                "case {id} ({era}): unexpected unsupported {pid}"
                            );
                        }
                    }
                }
                if let Some(absent) = case.get("expectAbsent").and_then(Value::as_array) {
                    for p in absent {
                        let pid = p.as_str().unwrap();
                        assert!(
                            !profiles.contains_key(pid),
                            "case {id} ({era}): expected {pid} absent"
                        );
                    }
                }
            }
        }
    }

    #[tokio::test]
    async fn ignored_vectors() {
        let data = vectors();
        for case in data["ignored"].as_array().unwrap() {
            let era = case["era"].as_str().unwrap();
            let server = build_server(&json!({}), true);
            let svc = server.streamable_http_service(HttpOptions::default());

            // Handshake succeeds with contract metadata present.
            let contract = query_http_contract(build_server(&json!({}), true), era).await;
            assert_eq!(contract["version"].as_str(), Some(CONTRACT_VERSION));

            // Subsequent tools/list and tools/call succeed as usual.
            let list_req = http::Request::builder()
                .method("POST")
                .uri("/mcp")
                .header("host", "127.0.0.1:8080")
                .header("content-type", "application/json")
                .header("accept", "application/json, text/event-stream")
                .header("mcp-protocol-version", "2026-07-28")
                .header("mcp-method", "tools/list")
                .body(Full::new(bytes::Bytes::from(
                    serde_json::to_vec(&json!({
                        "jsonrpc": "2.0",
                        "id": 2,
                        "method": "tools/list",
                        "params": {
                            "_meta": {
                                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                                "io.modelcontextprotocol/clientCapabilities": {},
                                "io.modelcontextprotocol/clientInfo": { "name": "plain", "version": "0" }
                            }
                        }
                    }))
                    .unwrap(),
                )))
                .unwrap();
            let list_resp = svc.clone().oneshot(list_req).await.unwrap();
            assert_eq!(list_resp.status().as_u16(), 200);
            let list_json: Value =
                serde_json::from_slice(&list_resp.into_body().collect().await.unwrap().to_bytes())
                    .unwrap();
            assert!(list_json["result"]["tools"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["name"] == "item-echo"));

            let call_req = http::Request::builder()
                .method("POST")
                .uri("/mcp")
                .header("host", "127.0.0.1:8080")
                .header("content-type", "application/json")
                .header("accept", "application/json, text/event-stream")
                .header("mcp-protocol-version", "2026-07-28")
                .header("mcp-method", "tools/call")
                .header("mcp-name", "item-echo")
                .body(Full::new(bytes::Bytes::from(
                    serde_json::to_vec(&json!({
                        "jsonrpc": "2.0",
                        "id": 3,
                        "method": "tools/call",
                        "params": {
                            "name": "item-echo",
                            "arguments": { "value": "hello" },
                            "_meta": {
                                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                                "io.modelcontextprotocol/clientCapabilities": {},
                                "io.modelcontextprotocol/clientInfo": { "name": "plain", "version": "0" }
                            }
                        }
                    }))
                    .unwrap(),
                )))
                .unwrap();
            let call_resp = svc.oneshot(call_req).await.unwrap();
            assert_eq!(call_resp.status().as_u16(), 200);
            let call_json: Value =
                serde_json::from_slice(&call_resp.into_body().collect().await.unwrap().to_bytes())
                    .unwrap();
            let text = call_json["result"]["content"][0]["text"].as_str().unwrap();
            let cmd_res: Value = serde_json::from_str(text).unwrap();
            assert_eq!(cmd_res["success"], json!(true));
            assert_eq!(cmd_res["data"]["value"], json!("hello"));
        }
    }
}
