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

mod spec_vectors;

fn vectors() -> Value {
    spec_vectors::load("contract-advertisement.json")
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
mod common;

#[cfg(all(feature = "server", feature = "approval"))]
mod server_tests {
    use std::sync::Arc;

    use afd::approval::{create_approval_middleware, ApprovalMiddlewareOptions};
    use afd::server::{
        ConfirmationMode, McpServer, ResourceContents, ResourceEntry, ResourceProvider,
        ResourceReadError, ServerInstances, TaskOptions, ToolStrategy,
    };
    use afd::{
        success, CommandContext, CommandDefinition, CommandHandler, CommandRegistry, CommandResult,
        ContextConfig, IdempotencyOptions, TaskSupport,
    };
    use async_trait::async_trait;
    use serde_json::{json, Value};

    use super::common::{self, Stdio};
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
        if features.get("tasks").and_then(Value::as_bool) == Some(true) {
            // `features.tasksInput` absent leaves the default (asking a person in a task on).
            let mut options = TaskOptions::default();
            if features.get("tasksInput").and_then(Value::as_bool) == Some(false) {
                options = options.with_allow_input(false);
            }
            if is_http {
                options = options.with_callers_identified_by_hook();
                server = server.with_context_hook(|_req, ctx| async move { Ok(ctx) });
            }
            server = server.with_task_options(options);
        }
        server
    }

    /// The client's `_meta` on a 2026-07-28 request.
    fn client_meta(client: &str) -> Value {
        json!({
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { "name": client, "version": "0" }
        })
    }

    /// The opening request of `era`: `server/discover` (modern) or `initialize` (legacy).
    fn opening(era: &str) -> (&'static str, Value) {
        if era == "modern" {
            ("server/discover", json!({ "_meta": client_meta("test") }))
        } else {
            (
                "initialize",
                json!({
                    "protocolVersion": "2025-11-25",
                    "capabilities": {},
                    "clientInfo": { "name": "test", "version": "0" }
                }),
            )
        }
    }

    async fn query_stdio_contract(server: McpServer, era: &str) -> Value {
        let (method, params) = opening(era);
        let resp = Stdio::connect_modern(server).request(method, params).await;
        resp["result"]["_meta"][CONTRACT_META_KEY].clone()
    }

    async fn query_http_contract(server: McpServer, era: &str) -> Value {
        let (method, params) = opening(era);
        let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
        let headers: &[(&str, &str)] = if era == "modern" {
            &[
                ("mcp-protocol-version", "2026-07-28"),
                ("mcp-method", "server/discover"),
            ]
        } else {
            &[]
        };
        let (status, payload) = common::http_post(&server, body, headers).await;
        assert_eq!(status, 200);
        payload["result"]["_meta"][CONTRACT_META_KEY].clone()
    }

    /// The version `case` expects for `pid`: its `expectVersions` entry, else what Rust supports.
    fn expected_version<'a>(case: &'a Value, pid: &str, supported: &'a str) -> &'a str {
        case.get("expectVersions")
            .and_then(|versions| versions.get(pid))
            .and_then(Value::as_str)
            .unwrap_or(supported)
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
                            Some(
                                &json!({ "version": expected_version(case, pid, supported[pid]) })
                            ),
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
                                Some(&json!({ "version": expected_version(case, pid, ver) })),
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
                if let Some(versions) = case.get("expectVersions").and_then(Value::as_object) {
                    for (pid, ver) in versions {
                        if !supported.contains_key(pid.as_str()) {
                            continue;
                        }
                        assert_eq!(
                            profiles.get(pid),
                            Some(&json!({ "version": ver })),
                            "case {id} ({era}): expected {pid} at {ver}"
                        );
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

            // Handshake succeeds with contract metadata present.
            let contract = query_http_contract(build_server(&json!({}), true), era).await;
            assert_eq!(contract["version"].as_str(), Some(CONTRACT_VERSION));

            // Subsequent tools/list and tools/call succeed as usual.
            let list_json = common::modern_post_with_meta(
                &server,
                "tools/list",
                json!({}),
                client_meta("plain"),
                &[],
            )
            .await;
            assert!(list_json["result"]["tools"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["name"] == "item-echo"));

            let call_json = common::modern_post_with_meta(
                &server,
                "tools/call",
                json!({ "name": "item-echo", "arguments": { "value": "hello" } }),
                client_meta("plain"),
                &[],
            )
            .await;
            let cmd_res = common::command_result(&call_json);
            assert_eq!(cmd_res["success"], json!(true));
            assert_eq!(cmd_res["data"]["value"], json!("hello"));
        }
    }
}
