use super::*;
use crate::app::{self, Approvals};
use crate::store::TodoStore;
use afd::{success, CommandContext, CommandDefinition, CommandHandler, CommandResult};
use async_trait::async_trait;
use axum::body::Body;
use axum::http::HeaderMap;
use axum::http::Request as HttpRequest;
use http_body_util::BodyExt;
use tower::ServiceExt;

const METHOD_NOT_FOUND: i64 = -32601;
const INVALID_PARAMS: i64 = -32602;

/// A command registered without MCP exposure (the default).
struct Internal;

#[async_trait]
impl CommandHandler for Internal {
    async fn execute(&self, _input: Value, _context: CommandContext) -> CommandResult<Value> {
        success(json!({ "ran": true }))
    }
}

fn config(vars: &[(&str, &str)]) -> ServerConfig {
    ServerConfig::from_env(|name| {
        vars.iter()
            .find(|(key, _)| *key == name)
            .map(|(_, value)| (*value).to_string())
    })
    .expect("valid configuration")
}

const SECRET: &[u8] = b"a test approval secret of 32 bytes or more";

/// The registry as the binary builds it, plus a command without MCP exposure.
fn todo_registry(approvals: Approvals) -> Arc<CommandRegistry> {
    let registry =
        app::registry(Arc::new(TodoStore::new()), approvals, SECRET).expect("commands register");
    registry
        .register(CommandDefinition::new(
            "admin-reset",
            "Internal only",
            vec![],
            Internal,
        ))
        .expect("internal command registers");
    registry
}

fn app_from(config: &ServerConfig, max_body_bytes: usize) -> Router {
    let state = AppState {
        mcp: mcp_server(todo_registry(config.approvals), config).expect("the server builds"),
        policy: config.policy.clone(),
    };
    router(Arc::new(state), max_body_bytes).expect("router builds")
}

fn app_with(max_body_bytes: usize) -> Router {
    app_from(&config(&[]), max_body_bytes)
}

fn app() -> Router {
    app_with(1024 * 1024)
}

struct Reply {
    status: StatusCode,
    headers: HeaderMap,
    body: Value,
}

async fn send(app: Router, request: HttpRequest<Body>) -> Reply {
    let response = app
        .oneshot(request)
        .await
        .expect("the router is infallible");
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("body reads")
        .to_bytes();
    let body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    Reply {
        status,
        headers,
        body,
    }
}

fn post() -> axum::http::request::Builder {
    HttpRequest::builder()
        .method("POST")
        .uri("/mcp")
        .header("host", "127.0.0.1:3100")
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
}

async fn rpc(app: Router, message: Value) -> Reply {
    let request = post()
        .body(Body::from(message.to_string()))
        .expect("request builds");
    send(app, request).await
}

async fn call(app: Router, name: &str, arguments: Value) -> (Value, Value) {
    let reply = rpc(
        app,
        json!({
            "jsonrpc": "2.0", "id": 7, "method": "tools/call",
            "params": { "name": name, "arguments": arguments }
        }),
    )
    .await;
    let text = reply.body["result"]["content"][0]["text"]
        .as_str()
        .expect("tools/call returns text content")
        .to_string();
    let result: Value = serde_json::from_str(&text).expect("the text is a CommandResult");
    (reply.body, result)
}

// ─── JSON-RPC and MCP ────────────────────────────────────────────────────────

#[tokio::test]
async fn initialize_negotiates_the_protocol_version() {
    let reply = rpc(
        app(),
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize",
                "params": { "protocolVersion": "2025-03-26", "capabilities": {},
                            "clientInfo": { "name": "test", "version": "0" } } }),
    )
    .await;
    assert_eq!(reply.status, StatusCode::OK);
    assert_eq!(reply.body["result"]["protocolVersion"], "2025-03-26");
    assert!(reply.body["result"]["capabilities"]["tools"].is_object());
    assert!(reply.body.get("error").is_none(), "no \"error\": null");

    let unknown = rpc(
        app(),
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize",
                "params": { "protocolVersion": "1999-01-01", "capabilities": {},
                            "clientInfo": { "name": "test", "version": "0" } } }),
    )
    .await;
    // An unknown requested version gets one the server supports.
    let offered = unknown.body["result"]["protocolVersion"]
        .as_str()
        .expect("a protocol version is offered");
    assert_ne!(offered, "1999-01-01");
}

#[tokio::test]
async fn serves_mcp_2026_07_28_statelessly() {
    let meta = json!({
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {}
    });
    let request = |method: &str, name: Option<&str>, params: Value| {
        let mut builder = post()
            .header("mcp-protocol-version", "2026-07-28")
            .header("mcp-method", method);
        if let Some(name) = name {
            builder = builder.header("mcp-name", name);
        }
        let mut params = params;
        params["_meta"] = meta.clone();
        builder
            .body(Body::from(
                json!({ "jsonrpc": "2.0", "id": 9, "method": method, "params": params })
                    .to_string(),
            ))
            .expect("request builds")
    };

    let discover = send(app(), request("server/discover", None, json!({}))).await;
    assert_eq!(discover.status, StatusCode::OK);
    assert_eq!(discover.body["result"]["resultType"], "complete");
    assert!(discover.body["result"]["supportedVersions"]
        .as_array()
        .expect("versions")
        .contains(&json!("2026-07-28")));

    let created = send(
        app(),
        request(
            "tools/call",
            Some("todo-create"),
            json!({ "name": "todo-create", "arguments": { "title": "Modern" } }),
        ),
    )
    .await;
    assert_eq!(created.body["result"]["resultType"], "complete");
    assert_eq!(created.body["result"]["isError"], false);

    let mismatch = send(
        app(),
        request(
            "tools/call",
            Some("todo-list"),
            json!({ "name": "todo-create", "arguments": {} }),
        ),
    )
    .await;
    assert_eq!(mismatch.status, StatusCode::BAD_REQUEST);
    assert_eq!(mismatch.body["error"]["code"], -32020);
}

#[tokio::test]
async fn tools_list_shows_only_exposed_commands_with_their_schemas() {
    let reply = rpc(
        app(),
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
    )
    .await;
    let tools = reply.body["result"]["tools"]
        .as_array()
        .expect("tools array");
    let names: Vec<&str> = tools.iter().filter_map(|t| t["name"].as_str()).collect();

    // The backend's default, grouped, as the TypeScript backend lists: the meta-tools, one `todo`
    // tool whose actions are the exposed commands, and one `bootstrap` tool for the bootstrap
    // and context commands.
    assert_eq!(
        names,
        [
            "afd-discover",
            "afd-detail",
            "afd-call",
            "afd-batch",
            "afd-pipe",
            "todo",
            "bootstrap"
        ]
    );
    let commands_of = |tool: &Value| -> Vec<String> {
        tool["_meta"]["actions"]
            .as_array()
            .expect("actions")
            .iter()
            .filter_map(|action| action["command"].as_str().map(str::to_string))
            .collect()
    };
    // The context commands, then the bootstrap commands, as TypeScript orders them.
    assert_eq!(
        commands_of(&tools[6]),
        [
            "afd-context-list",
            "afd-context-enter",
            "afd-context-exit",
            "afd-help",
            "afd-docs",
            "afd-schema",
        ]
    );
    let actions = tools[5]["_meta"]["actions"].as_array().expect("actions");
    let commands: Vec<&str> = actions
        .iter()
        .filter_map(|action| action["command"].as_str())
        .collect();
    assert_eq!(commands.len(), 13);
    assert!(!commands.contains(&"admin-reset"));
    for batch in [
        "todo-create-batch",
        "todo-delete-batch",
        "todo-toggle-batch",
    ] {
        assert!(commands.contains(&batch), "{batch} is listed");
    }
    let create = actions
        .iter()
        .find(|action| action["command"] == "todo-create")
        .expect("todo-create is listed");
    assert_eq!(
        create["inputSchema"]["properties"]["title"]["maxLength"],
        200
    );
    assert_eq!(create["inputSchema"]["required"], json!(["title"]));
}

#[tokio::test]
async fn tools_call_returns_a_command_result() {
    let (envelope, result) = call(app(), "todo-create", json!({ "title": "From MCP" })).await;
    assert_eq!(envelope["result"]["isError"], false);
    assert!(envelope.get("error").is_none());
    assert_eq!(result["success"], true);
    assert_eq!(result["data"]["title"], "From MCP");
}

#[tokio::test]
async fn tools_call_reports_failures_with_is_error() {
    let (envelope, result) = call(app(), "todo-create", json!({ "title": "" })).await;
    assert_eq!(envelope["result"]["isError"], true);
    assert_eq!(result["error"]["code"], "VALIDATION_ERROR");
    assert!(result["error"]["suggestion"].is_string());
}

#[tokio::test]
async fn unexposed_commands_cannot_be_called() {
    let (envelope, result) = call(app(), "admin-reset", json!({})).await;
    assert_eq!(envelope["result"]["isError"], true);
    assert_eq!(result["error"]["code"], "COMMAND_NOT_FOUND");
    assert!(result.get("data").is_none());
}

#[tokio::test]
async fn protocol_errors_are_json_rpc_errors() {
    // The MCP SDK owns these protocol edges; the tests pin what an agent sees.
    let unknown = rpc(
        app(),
        json!({ "jsonrpc": "2.0", "id": 3, "method": "nope/nope" }),
    )
    .await;
    assert_eq!(unknown.body["error"]["code"], METHOD_NOT_FOUND);
    assert!(unknown.body.get("result").is_none());

    // A tools/call without a name is refused before any command runs.
    let no_name = rpc(
        app(),
        json!({ "jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {} }),
    )
    .await;
    let code = no_name.body["error"]["code"]
        .as_i64()
        .expect("a JSON-RPC error");
    assert!([METHOD_NOT_FOUND, INVALID_PARAMS].contains(&code), "{code}");
    assert!(no_name.body.get("result").is_none());

    // A body that is not JSON is refused without a JSON-RPC envelope.
    let not_json = post().body(Body::from("{")).expect("request builds");
    let reply = send(app(), not_json).await;
    assert!(reply.status.is_client_error(), "{}", reply.status);
    assert!(reply.body.get("result").is_none());
}

#[tokio::test]
async fn notifications_get_202_and_no_body() {
    let reply = rpc(
        app(),
        json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
    )
    .await;
    assert_eq!(reply.status, StatusCode::ACCEPTED);
    assert_eq!(reply.body, Value::Null);
}

#[tokio::test]
async fn get_on_the_endpoint_is_405() {
    let request = HttpRequest::builder()
        .uri("/mcp")
        .header("host", "localhost:3100")
        .body(Body::empty())
        .expect("request builds");
    assert_eq!(
        send(app(), request).await.status,
        StatusCode::METHOD_NOT_ALLOWED
    );
}

// ─── HTTP security ───────────────────────────────────────────────────────────

#[tokio::test]
async fn rejects_other_host_names() {
    let request = HttpRequest::builder()
        .uri("/health")
        .header("host", "rebind.evil.example:3100")
        .body(Body::empty())
        .expect("request builds");
    assert_eq!(send(app(), request).await.status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn allows_the_dev_frontends_and_nothing_else() {
    let message = json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" });
    let with_origin = |origin: &str| {
        post()
            .header("origin", origin)
            .body(Body::from(message.to_string()))
            .expect("request builds")
    };

    let allowed = send(app(), with_origin("http://localhost:5173")).await;
    assert_eq!(allowed.status, StatusCode::OK);
    assert_eq!(
        allowed.headers.get("access-control-allow-origin"),
        Some(&HeaderValue::from_static("http://localhost:5173"))
    );

    for origin in [
        "https://evil.example",
        "null",
        "http://localhost:5173.evil.example",
    ] {
        let denied = send(app(), with_origin(origin)).await;
        assert_eq!(denied.status, StatusCode::FORBIDDEN, "{origin}");
        assert!(denied.headers.get("access-control-allow-origin").is_none());
    }
}

#[tokio::test]
async fn answers_preflights_only_for_allowed_origins() {
    let preflight = |origin: &str| {
        HttpRequest::builder()
            .method("OPTIONS")
            .uri("/message")
            .header("host", "localhost:3100")
            .header("origin", origin)
            .header("access-control-request-method", "POST")
            .header("access-control-request-headers", "content-type")
            .body(Body::empty())
            .expect("request builds")
    };
    let allowed = send(app(), preflight("http://localhost:5173")).await;
    assert_eq!(allowed.status, StatusCode::OK);
    assert!(allowed.headers.get("access-control-allow-origin").is_some());

    let denied = send(app(), preflight("https://evil.example")).await;
    assert_eq!(denied.status, StatusCode::FORBIDDEN);

    // No dev frontend serves on 3000 any more, so it is not allowed by default.
    let retired = send(app(), preflight("http://localhost:3000")).await;
    assert_eq!(retired.status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn rejects_cross_site_requests_without_origin() {
    let request = HttpRequest::builder()
        .uri("/health")
        .header("host", "localhost:3100")
        .header("sec-fetch-site", "cross-site")
        .body(Body::empty())
        .expect("request builds");
    assert_eq!(send(app(), request).await.status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn caps_the_body_and_requires_json() {
    let big = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                      "params": { "name": "todo-create", "arguments": { "title": "x".repeat(4096) } } });
    let request = post()
        .body(Body::from(big.to_string()))
        .expect("request builds");
    assert_eq!(
        send(app_with(1024), request).await.status,
        StatusCode::PAYLOAD_TOO_LARGE
    );

    let text = HttpRequest::builder()
        .method("POST")
        .uri("/mcp")
        .header("host", "localhost:3100")
        .header("content-type", "text/plain")
        .header("accept", "application/json, text/event-stream")
        .body(Body::from("{}"))
        .expect("request builds");
    assert_eq!(
        send(app(), text).await.status,
        StatusCode::UNSUPPORTED_MEDIA_TYPE
    );
}

// ─── Configuration ───────────────────────────────────────────────────────────

#[test]
fn binds_loopback_by_default() {
    let config = config(&[]);
    assert_eq!(config.host, "127.0.0.1");
    assert_eq!(config.port, 3100);
    assert!(config
        .policy
        .allowed_origins
        .contains(&"http://127.0.0.1:5174".to_string()));
}

#[test]
fn reads_overrides() {
    let config = config(&[
        ("HOST", "0.0.0.0"),
        ("PORT", "4000"),
        ("ALLOWED_ORIGINS", "https://todo.example.com"),
        ("ALLOWED_HOSTS", "todo.example.com"),
    ]);
    assert_eq!(config.port, 4000);
    assert!(config
        .policy
        .allowed_origins
        .contains(&"https://todo.example.com".to_string()));
    assert!(config.policy.host_allowed(Some("todo.example.com")));
    assert!(config.policy.host_allowed(Some("0.0.0.0:4000")));
}

#[test]
fn refuses_wildcard_null_and_url_origins() {
    for origin in ["*", "null", "localhost:3000", "http://localhost:3000/app"] {
        let result =
            ServerConfig::from_env(|name| (name == "ALLOWED_ORIGINS").then(|| origin.to_string()));
        assert!(result.is_err(), "{origin}");
    }
    assert!(ServerConfig::from_env(|name| (name == "PORT").then(|| "99999".to_string())).is_err());
}

#[test]
fn the_tool_strategy_is_grouped_unless_individual_is_asked_for() {
    assert_eq!(config(&[]).strategy, ToolStrategy::Grouped);
    assert_eq!(
        config(&[("TOOL_STRATEGY", "individual")]).strategy,
        ToolStrategy::Individual
    );
    assert!(
        ServerConfig::from_env(|name| (name == "TOOL_STRATEGY").then(|| "lazy".to_string()))
            .is_err()
    );
}

#[tokio::test]
async fn the_individual_strategy_lists_one_tool_per_command_with_its_metadata() {
    let app = app_from(&config(&[("TOOL_STRATEGY", "individual")]), 1024 * 1024);
    let reply = rpc(
        app,
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
    )
    .await;
    let tools = reply.body["result"]["tools"]
        .as_array()
        .expect("tools array");
    let names: Vec<&str> = tools
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    for name in [
        "todo-create",
        "todo-get",
        "todo-clear",
        "todo-toggle-batch",
        "todo-restore",
        "todo-history",
        "afd-help",
        "afd-context-enter",
    ] {
        assert!(names.contains(&name), "{name} is listed: {names:?}");
    }
    assert!(!names.contains(&"todo"), "no grouped tool: {names:?}");
    assert!(!names.contains(&"admin-reset"), "{names:?}");

    let tool = |name: &str| {
        tools
            .iter()
            .find(|tool| tool["name"] == name)
            .unwrap_or_else(|| panic!("{name} is listed"))
    };
    let delete = tool("todo-delete");
    assert_eq!(delete["title"], "Delete a todo");
    assert_eq!(delete["annotations"]["destructiveHint"], true);
    assert_eq!(delete["_meta"]["approval"], "not-required");
    assert_eq!(tool("todo-clear")["_meta"]["approval"], "conditional");
    assert_eq!(tool("todo-create")["annotations"]["destructiveHint"], false);
    // The whole input schema, and the result envelope with `data` typed by the command.
    assert_eq!(
        tool("todo-create")["inputSchema"]["properties"]["title"]["maxLength"],
        200
    );
    assert!(tool("todo-history")["outputSchema"].is_object());
}

#[tokio::test]
async fn a_modern_request_in_the_reading_context_lists_only_the_reads() {
    let request = HttpRequest::builder()
        .method("POST")
        .uri("/mcp")
        .header("host", "127.0.0.1:3100")
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2026-07-28")
        .header("mcp-method", "tools/list")
        .body(Body::from(
            json!({
                "jsonrpc": "2.0", "id": 3, "method": "tools/list",
                "params": { "_meta": {
                    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                    "io.modelcontextprotocol/clientCapabilities": {},
                    "dev.afd/context": "todo-reading"
                } }
            })
            .to_string(),
        ))
        .expect("request builds");
    let app = app_from(&config(&[("TOOL_STRATEGY", "individual")]), 1024 * 1024);
    let reply = send(app, request).await;
    let names: Vec<&str> = reply.body["result"]["tools"]
        .as_array()
        .expect("tools array")
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    for read in ["todo-list", "todo-get", "todo-stats", "todo-history"] {
        assert!(names.contains(&read), "{read}: {names:?}");
    }
    for write in ["todo-create", "todo-clear", "todo-restore"] {
        assert!(!names.contains(&write), "{write}: {names:?}");
    }
}

#[tokio::test]
async fn an_agents_clear_is_held_unless_approvals_are_off() {
    let (_, held) = call(app(), "todo-clear", json!({})).await;
    assert_eq!(held["error"]["code"], "APPROVAL_REQUIRED");
    assert!(held["error"]["suggestion"].is_string());
    // MCP never hands the agent a token.
    assert!(held["error"]["details"].get("approvalToken").is_none());

    let off = app_from(&config(&[("APPROVALS", "off")]), 1024 * 1024);
    let (_, cleared) = call(off, "todo-clear", json!({})).await;
    assert_eq!(cleared["success"], true);
}

#[test]
fn approvals_are_on_unless_turned_off() {
    assert_eq!(config(&[]).approvals, Approvals::Agents);
    assert_eq!(config(&[("APPROVALS", "off")]).approvals, Approvals::Off);
    // Read exactly, as TypeScript and Python read it.
    assert!(
        ServerConfig::from_env(|name| (name == "APPROVALS").then(|| " off".to_string())).is_err()
    );
    assert!(
        ServerConfig::from_env(|name| (name == "APPROVALS").then(|| "humans".to_string())).is_err()
    );
    assert!(app::approval_secret(Some("short".to_string())).is_err());
    assert_eq!(app::approval_secret(None).expect("a random key").len(), 32);
}

#[test]
fn parses_host_headers() {
    assert_eq!(hostname("LocalHost:3100").as_deref(), Some("localhost"));
    assert_eq!(hostname("[::1]:3100").as_deref(), Some("[::1]"));
    assert_eq!(hostname("127.0.0.1").as_deref(), Some("127.0.0.1"));
    for bad in [
        "",
        "evil@localhost",
        "localhost:abc",
        "[::1]x",
        "a b",
        "::1",
    ] {
        assert_eq!(hostname(bad), None, "{bad}");
    }
}
