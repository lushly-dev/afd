//! Tool strategies, the meta-tools and their checks on the `server` feature, over Streamable
//! HTTP with MCP 2026-07-28 requests (TypeScript: `tool-surface.test.ts`, `grouped-tools.test.ts`,
//! `lazy-tools.test.ts`, `meta-tools.test.ts`).
#![cfg(feature = "server")]

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use afd::server::{ConfirmationMode, HttpOptions, McpServer, ToolStrategy};
use afd::{
    success, CommandContext, CommandDefinition, CommandExample, CommandHandler, CommandParameter,
    CommandRegistry, CommandResult, ExposeOptions,
};
use async_trait::async_trait;
use http_body_util::{BodyExt, Full};
use serde_json::{json, Value};
use tower::ServiceExt;

struct Echo(Arc<AtomicUsize>);

#[async_trait]
impl CommandHandler for Echo {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        self.0.fetch_add(1, Ordering::SeqCst);
        success(json!({ "input": input, "trace": context.trace_id }))
    }
}

fn mcp() -> ExposeOptions {
    ExposeOptions::new().with_mcp(true)
}

/// `todo-create`, `todo-list`, `todo-clear` (confirm-gated), `note-add`, and a private
/// `secret-rotate`; the count of handler runs.
fn registry() -> (Arc<CommandRegistry>, Arc<AtomicUsize>) {
    let runs = Arc::new(AtomicUsize::new(0));
    let registry = CommandRegistry::new();
    let echo = || Echo(Arc::clone(&runs));
    registry
        .register(
            CommandDefinition::new(
                "todo-create",
                "Create a todo. Adds it to the list.",
                vec![CommandParameter::required_string("title", "Title")],
                echo(),
            )
            .with_category("todo")
            .with_tags(vec!["write".into()])
            .as_mutation()
            .with_expose(mcp()),
        )
        .unwrap();
    registry
        .register(
            CommandDefinition::new("todo-list", "List todos", vec![], echo())
                .with_category("todo")
                .with_tags(vec!["read".into()])
                .with_expose(mcp()),
        )
        .unwrap();
    registry
        .register(
            CommandDefinition::new("todo-clear", "Delete todos", vec![], echo())
                .with_category("todo")
                .as_mutation()
                .with_destructive(true)
                .with_confirm_prompt("Delete every todo?")
                .with_expose(mcp()),
        )
        .unwrap();
    registry
        .register(
            CommandDefinition::new("note-add", "Add a note", vec![], echo()).with_expose(mcp()),
        )
        .unwrap();
    registry
        .register(CommandDefinition::new(
            "secret-rotate",
            "Private",
            vec![],
            echo(),
        ))
        .unwrap();
    (Arc::new(registry), runs)
}

fn serve(strategy: ToolStrategy) -> (McpServer, Arc<AtomicUsize>) {
    let (registry, runs) = registry();
    (
        McpServer::new(registry, "strategies", "1.0.0").with_tool_strategy(strategy),
        runs,
    )
}

async fn rpc(server: &McpServer, method: &str, params: Value, meta: Value) -> Value {
    let text = rpc_text(server, method, params, meta).await;
    serde_json::from_str(&text).unwrap_or_else(|_| {
        text.lines()
            .find_map(|line| line.strip_prefix("data: "))
            .and_then(|data| serde_json::from_str(data).ok())
            .unwrap_or(Value::Null)
    })
}

async fn rpc_text(server: &McpServer, method: &str, params: Value, meta: Value) -> String {
    let mut params = params;
    let mut full_meta = json!({
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
    });
    if let Value::Object(extra) = meta {
        for (key, value) in extra {
            full_meta[key] = value;
        }
    }
    params["_meta"] = full_meta;
    let name = params["name"].as_str().map(str::to_owned);
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
    let service = server.streamable_http_service(HttpOptions::default());
    let mut request = http::Request::post("/mcp")
        .header("host", "localhost")
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2026-07-28")
        .header("mcp-method", method);
    if let Some(name) = &name {
        request = request.header("mcp-name", name.as_str());
    }
    let request = request
        .body(Full::new(bytes::Bytes::from(body.to_string())))
        .unwrap();
    let response = service.oneshot(request).await.unwrap();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    String::from_utf8(bytes.to_vec()).unwrap()
}

/// A tool call's parsed result and `isError`.
async fn call(server: &McpServer, name: &str, arguments: Value) -> (Value, bool) {
    let response = rpc(
        server,
        "tools/call",
        json!({ "name": name, "arguments": arguments }),
        json!({}),
    )
    .await;
    let result = &response["result"];
    let text = result["content"][0]["text"]
        .as_str()
        .unwrap_or_else(|| panic!("no tool result: {response}"));
    (
        serde_json::from_str(text).unwrap(),
        result["isError"] == true,
    )
}

fn names(tools: &[Value]) -> Vec<&str> {
    tools
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect()
}

#[test]
fn meta_tools_match_the_shared_definitions() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../spec/meta-tools.json");
    let shared: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let ours = json!([
        afd::server::meta_tools::call_tool(),
        afd::server::meta_tools::batch_tool(),
        afd::server::meta_tools::pipe_tool(),
        afd::server::meta_tools::discover_tool(),
        afd::server::meta_tools::detail_tool(),
    ]);
    assert_eq!(ours, shared);
    let listed: Vec<&str> = ours
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    let mut expected = afd::AFD_META_TOOL_NAMES.to_vec();
    expected.sort_unstable();
    let mut listed_sorted = listed.clone();
    listed_sorted.sort_unstable();
    assert_eq!(listed_sorted, expected);
}

#[test]
fn each_strategy_lists_its_tools() {
    let (individual, _) = serve(ToolStrategy::Individual);
    assert_eq!(
        names(&individual.tools()),
        [
            "afd-discover",
            "afd-detail",
            "afd-call",
            "afd-batch",
            "afd-pipe",
            "todo-create",
            "todo-list",
            "todo-clear",
            "note-add"
        ]
    );
    let (grouped, _) = serve(ToolStrategy::Grouped);
    assert_eq!(
        names(&grouped.tools()),
        [
            "afd-discover",
            "afd-detail",
            "afd-call",
            "afd-batch",
            "afd-pipe",
            "todo",
            "note"
        ]
    );
    let (lazy, _) = serve(ToolStrategy::Lazy);
    assert_eq!(
        names(&lazy.tools()),
        [
            "afd-discover",
            "afd-detail",
            "afd-call",
            "afd-batch",
            "afd-pipe"
        ]
    );
    // Individual is the default, as in every language (#2632).
    let (registry, _) = registry();
    assert_eq!(
        names(&McpServer::new(registry, "default", "1").tools()),
        names(&individual.tools())
    );
}

#[tokio::test]
async fn listing_keeps_the_previous_wire_encoding_and_detail_uses_custom_schemas() {
    use afd::server::rmcp::model::{ListToolsResult, Tool};

    for strategy in [
        ToolStrategy::Individual,
        ToolStrategy::Grouped,
        ToolStrategy::Hybrid,
        ToolStrategy::Lazy,
    ] {
        for custom in [false, true] {
            let (mut server, _) = serve(strategy);
            server = server.with_confirmations(ConfirmationMode::Enforce);
            if strategy == ToolStrategy::Hybrid {
                server = server.with_first_class_tools(["todo-clear"]);
            }
            let schema = json!({"type":"object", "properties":{"id":{"type":"number"}}});
            if custom {
                server = server.with_tools(vec![json!({
                    "name":"todo-clear", "description":"Custom", "inputSchema":schema,
                    "outputSchema":{"type":"object"}, "_meta":{"custom":true}
                })]);
            }

            // The previous handler passed the list through Vec<Tool> before ListToolsResult.
            let tools: Vec<Tool> = serde_json::from_value(Value::Array(server.tools())).unwrap();
            let expected: ListToolsResult = serde_json::from_value(json!({
                "resultType":"complete", "tools":tools, "ttlMs":300000, "cacheScope":"public"
            }))
            .unwrap();
            let wire = rpc_text(&server, "tools/list", json!({}), json!({})).await;
            assert_eq!(
                wire,
                format!(
                    r#"{{"jsonrpc":"2.0","id":1,"result":{}}}"#,
                    serde_json::to_string(&expected).unwrap()
                ),
                "{strategy:?} custom={custom}"
            );

            let (detail, _) = call(
                &server,
                "afd-detail",
                json!({"command":["todo-clear","todo-crate"]}),
            )
            .await;
            let entries = &detail["data"];
            let expected_schema = if custom {
                schema
            } else {
                json!({"type":"object","properties":{},"required":[]})
            };
            assert_eq!(entries[0]["inputSchema"], expected_schema);
            assert_eq!(entries[1]["found"], false);
            assert!(entries[1]["error"]["suggestion"]
                .as_str()
                .unwrap()
                .contains("todo-create"));
        }
    }
}

#[test]
fn grouped_tools_carry_actions_schemas_and_metadata() {
    let (server, _) = serve(ToolStrategy::Grouped);
    let tools = server.tools();
    let todo = tools.iter().find(|tool| tool["name"] == "todo").unwrap();
    assert_eq!(todo["description"], "todo operations: create, list, clear");
    let schema = &todo["inputSchema"];
    assert_eq!(schema["required"], json!(["action"]));
    assert_eq!(
        schema["properties"]["action"],
        json!({
            "type": "string",
            "enum": ["create", "list", "clear"],
            "description": "Action to perform: create | list | clear",
        })
    );
    // Small groups inline each action's schema as an `anyOf` branch of `params`.
    let branches = schema["properties"]["params"]["anyOf"].as_array().unwrap();
    assert_eq!(branches.len(), 3);
    assert_eq!(branches[0]["title"], "create");
    assert_eq!(
        branches[0]["description"],
        "Parameters for action 'create' (todo-create)"
    );
    assert_eq!(branches[0]["required"], json!(["title"]));
    // No `confirm` unless confirmations are enforced.
    assert!(schema["properties"]["confirm"].is_null());

    let actions = todo["_meta"]["actions"].as_array().unwrap();
    assert_eq!(
        actions[0],
        json!({
            "action": "create",
            "command": "todo-create",
            "description": "Create a todo. Adds it to the list.",
            "inputSchema": branches[0].as_object().map(|branch| {
                let mut schema = branch.clone();
                schema.remove("title");
                schema.remove("description");
                Value::Object(schema)
            }).unwrap(),
            "category": "todo",
            "mutation": true,
        })
    );
    assert_eq!(actions[2]["destructive"], true);
    assert!(todo.get("annotations").is_none());

    let (enforcing, _) = serve(ToolStrategy::Grouped);
    let enforcing = enforcing.with_confirmations(ConfirmationMode::Enforce);
    let tools = enforcing.tools();
    let todo = tools.iter().find(|tool| tool["name"] == "todo").unwrap();
    assert_eq!(
        todo["inputSchema"]["properties"]["confirm"]["type"],
        "boolean"
    );
    let note = tools.iter().find(|tool| tool["name"] == "note").unwrap();
    assert!(note["inputSchema"]["properties"]["confirm"].is_null());
}

#[test]
fn large_groups_keep_their_schemas_in_meta_only() {
    let registry = CommandRegistry::new();
    let runs = Arc::new(AtomicUsize::new(0));
    let long = "x".repeat(9_000);
    registry
        .register(
            CommandDefinition::new(
                "big-run",
                "Run",
                vec![CommandParameter::required_string("value", &long)],
                Echo(runs),
            )
            .with_expose(mcp()),
        )
        .unwrap();
    let server =
        McpServer::new(Arc::new(registry), "big", "1").with_tool_strategy(ToolStrategy::Grouped);
    let tools = server.tools();
    let big = tools.iter().find(|tool| tool["name"] == "big").unwrap();
    let params = &big["inputSchema"]["properties"]["params"];
    assert!(params.get("anyOf").is_none());
    assert_eq!(
        params["description"],
        "Parameters for the action: see _meta.actions[].inputSchema, or call afd-detail with the action's command name"
    );
    assert!(big["_meta"]["actions"][0]["inputSchema"]["properties"]["value"].is_object());
}

#[tokio::test]
async fn group_by_names_the_grouped_tools() {
    let (registry, _) = registry();
    let server = McpServer::new(registry, "groups", "1")
        .with_tool_strategy(ToolStrategy::Grouped)
        .with_group_by(|command| {
            command
                .is_mutation()
                .then(|| "writes".to_owned())
                .or_else(|| (command.name == "note-add").then(String::new))
        });
    assert_eq!(
        names(&server.tools()),
        [
            "afd-discover",
            "afd-detail",
            "afd-call",
            "afd-batch",
            "afd-pipe",
            "writes",
            "general"
        ]
    );
    // `todo-create` and `todo-clear` are `create` and `clear` in `writes`.
    let (created, failed) = call(
        &server,
        "writes",
        json!({ "action": "create", "params": { "title": "a" } }),
    )
    .await;
    assert!(!failed, "{created}");
    assert_eq!(created["data"]["input"], json!({ "title": "a" }));
}

#[tokio::test]
async fn grouped_calls_route_actions_and_explain_bad_ones() {
    let (server, runs) = serve(ToolStrategy::Grouped);
    let (created, failed) = call(
        &server,
        "todo",
        json!({ "action": "create", "params": { "title": "a" } }),
    )
    .await;
    assert!(!failed);
    assert_eq!(created["data"]["input"], json!({ "title": "a" }));
    assert_eq!(runs.load(Ordering::SeqCst), 1);

    let (missing, failed) = call(&server, "todo", json!({})).await;
    assert!(failed);
    assert_eq!(missing["error"]["code"], "INVALID_GROUPED_CALL");
    assert_eq!(
        missing["error"]["suggestion"],
        "Provide { action: \"<action>\", params: {...} }. Available actions: create, list, clear"
    );

    let (unknown, _) = call(&server, "todo", json!({ "action": "rename" })).await;
    assert_eq!(unknown["error"]["code"], "COMMAND_NOT_FOUND");
    assert_eq!(
        unknown["error"]["message"],
        "Action 'rename' does not identify one command in group 'todo'"
    );
    // A grouped tool's unknown action has no recovery (`spec/recovery.md`, "Engine errors").
    assert!(unknown["error"].get("recovery").is_none(), "{unknown}");

    // Invalid params are the command's own VALIDATION_ERROR.
    let (invalid, _) = call(&server, "todo", json!({ "action": "create", "params": {} })).await;
    assert_eq!(invalid["error"]["code"], "VALIDATION_ERROR");
    assert_eq!(runs.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn an_action_two_commands_share_is_ambiguous() {
    let registry = CommandRegistry::new();
    let runs = Arc::new(AtomicUsize::new(0));
    for name in ["note-add", "memo-add"] {
        registry
            .register(
                CommandDefinition::new(name, "Add", vec![], Echo(Arc::clone(&runs)))
                    .with_expose(mcp()),
            )
            .unwrap();
    }
    let server = McpServer::new(Arc::new(registry), "groups", "1")
        .with_tool_strategy(ToolStrategy::Grouped)
        .with_group_by(|_| Some("all".into()));
    let (ambiguous, failed) = call(&server, "all", json!({ "action": "add" })).await;
    assert!(failed);
    assert_eq!(ambiguous["error"]["code"], "AMBIGUOUS_ACTION");
    assert_eq!(
        ambiguous["error"]["suggestion"],
        "Use afd-call with the full command name, or list tools to find a valid action."
    );
    assert_eq!(runs.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn every_strategy_routes_commands_and_meta_tools_by_name() {
    for strategy in [
        ToolStrategy::Individual,
        ToolStrategy::Grouped,
        ToolStrategy::Lazy,
    ] {
        let (server, _) = serve(strategy);
        let (direct, failed) = call(&server, "todo-list", json!({})).await;
        assert!(!failed, "{strategy:?}: {direct}");
        let (called, failed) = call(
            &server,
            "afd-call",
            json!({ "command": "todo-create", "input": { "title": "b" } }),
        )
        .await;
        assert!(!failed, "{strategy:?}: {called}");
        let trace = called["data"]["trace"].as_str().unwrap();
        assert_eq!(trace.len(), 32, "{strategy:?}: {trace}");
        assert!(
            trace
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
            "{strategy:?}: {trace}"
        );
        let (found, _) = call(&server, "afd-discover", json!({})).await;
        assert_eq!(found["data"]["total"], 4, "{strategy:?}");
        let (detailed, _) = call(&server, "afd-detail", json!({ "command": "todo-clear" })).await;
        assert_eq!(detailed["data"][0]["found"], true, "{strategy:?}");
    }
}

#[tokio::test]
async fn private_commands_look_unknown_on_every_route() {
    let (server, runs) = serve(ToolStrategy::Lazy);
    let (direct, _) = call(&server, "secret-rotate", json!({})).await;
    let (called, _) = call(&server, "afd-call", json!({ "command": "secret-rotate" })).await;
    let (unknown, _) = call(&server, "afd-call", json!({ "command": "secret-rotat" })).await;
    for result in [&direct, &called] {
        assert_eq!(result["error"]["code"], "COMMAND_NOT_FOUND", "{result}");
        assert_eq!(
            result["error"]["message"],
            "Command 'secret-rotate' not found"
        );
        assert_eq!(
            result["error"]["suggestion"],
            "Use afd-discover to list all commands."
        );
    }
    // Every route names afd-discover, as itself (`spec/recovery.md`, "Engine errors").
    let discover = json!({ "kind": "call", "command": "afd-discover" });
    for result in [&direct, &called, &unknown] {
        assert_eq!(result["error"]["recovery"], discover, "{result}");
    }
    // Close matches never name a private command.
    assert!(!unknown["error"]["suggestion"]
        .as_str()
        .unwrap()
        .contains("secret-rotate"));

    let (batch, _) = call(
        &server,
        "afd-batch",
        json!({ "commands": [{ "command": "secret-rotate" }, { "command": "todo-list" }] }),
    )
    .await;
    assert_eq!(
        batch["results"][0]["result"]["error"]["code"],
        "COMMAND_NOT_FOUND"
    );
    assert_eq!(batch["results"][0]["result"]["error"]["recovery"], discover);
    assert_eq!(batch["results"][1]["result"]["success"], true);

    let (pipe, failed) = call(
        &server,
        "afd-pipe",
        json!({ "steps": [{ "command": "secret-rotate" }] }),
    )
    .await;
    assert!(failed);
    assert_eq!(pipe["steps"][0]["error"]["code"], "COMMAND_NOT_FOUND");
    assert_eq!(pipe["steps"][0]["error"]["recovery"], discover);

    let (discovered, _) = call(&server, "afd-discover", json!({ "search": "secret" })).await;
    assert_eq!(discovered["data"]["returned"], 0);
    let (detailed, _) = call(&server, "afd-detail", json!({ "command": "secret-rotate" })).await;
    assert_eq!(detailed["data"][0]["found"], false);
    assert_eq!(runs.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn discover_filters_paginates_and_summarizes() {
    let (server, _) = serve(ToolStrategy::Lazy);
    let (all, _) = call(&server, "afd-discover", json!({ "limit": 2 })).await;
    let data = &all["data"];
    assert_eq!(data["total"], 4);
    assert_eq!(data["filtered"], 4);
    assert_eq!(data["returned"], 2);
    assert_eq!(data["hasMore"], true);
    assert_eq!(data["availableCategories"], json!(["note", "todo"]));
    assert_eq!(data["availableTags"], json!(["read", "write"]));
    assert_eq!(
        data["commands"][0],
        json!({ "name": "todo-create", "description": "Create a todo", "category": "todo" })
    );
    assert_eq!(
        all["reasoning"],
        "Returned 2 of 4 matching commands (4 total). Use offset: 2 to see more."
    );
    assert_eq!(all["confidence"], 1.0);

    let (tagged, _) = call(
        &server,
        "afd-discover",
        json!({ "tag": ["read", "write"], "tagMode": "all", "includeMutation": true }),
    )
    .await;
    assert_eq!(tagged["data"]["returned"], 0);
    let (any, _) = call(
        &server,
        "afd-discover",
        json!({ "tag": "write", "category": "todo", "includeMutation": true, "offset": null }),
    )
    .await;
    assert_eq!(
        any["data"]["commands"],
        json!([{ "name": "todo-create", "description": "Create a todo", "category": "todo", "mutation": true }])
    );
    assert_eq!(
        any["reasoning"],
        "Returned 1 of 1 matching commands (4 total) in category 'todo'"
    );
    let (searched, _) = call(&server, "afd-discover", json!({ "search": "DELETE todos" })).await;
    assert_eq!(searched["data"]["commands"][0]["name"], "todo-clear");
}

#[tokio::test]
async fn detail_reports_every_field_and_bounds_unknown_names() {
    let (server, _) = serve(ToolStrategy::Lazy);
    let long = "z".repeat(300);
    let (detailed, failed) = call(
        &server,
        "afd-detail",
        json!({ "command": ["todo-clear", "todo-crate", long] }),
    )
    .await;
    assert!(!failed);
    let entries = detailed["data"].as_array().unwrap();
    assert_eq!(
        entries[0],
        json!({
            "name": "todo-clear",
            "found": true,
            "description": "Delete todos",
            "category": "todo",
            "mutation": true,
            "inputSchema": { "type": "object", "properties": {}, "required": [] },
            "destructive": true,
            "confirmPrompt": "Delete every todo?",
            "callable": true,
        })
    );
    assert_eq!(entries[1]["error"]["code"], "COMMAND_NOT_FOUND");
    // afd-detail's per-entry not-found has no recovery (`spec/recovery.md`, "Engine errors").
    assert!(entries[1]["error"].get("recovery").is_none());
    assert_eq!(
        entries[1]["error"]["suggestion"],
        "Did you mean 'todo-create'? Other close matches: 'todo-list', 'todo-clear'. Use afd-discover to list all commands."
    );
    assert!(entries[2]["name"].as_str().unwrap().ends_with('…'));
    assert_eq!(detailed["reasoning"], "Resolved 1 of 3 requested commands");
}

/// `requires`, `examples` and `contexts` are reported when set, and they, `scopes`, `tags` and
/// `errors` are omitted when empty (#474, #1420).
#[tokio::test]
async fn detail_reports_requires_examples_and_contexts() {
    let registry = CommandRegistry::new();
    let runs = Arc::new(AtomicUsize::new(0));
    let mut updated = CommandDefinition::new(
        "todo-update",
        "Update a todo",
        vec![CommandParameter::required_string("id", "Id")],
        Echo(Arc::clone(&runs)),
    )
    .with_requires(["todo-list"])
    .with_examples(vec![CommandExample::new(
        "Update one",
        json!({ "id": "t-1" }),
    )])
    .with_contexts(["planning"])
    .with_tags(vec!["write".into()])
    .with_expose(mcp());
    updated.errors = Some(vec!["NOT_FOUND".into()]);
    registry.register(updated).unwrap();
    let mut listed = CommandDefinition::new("todo-list", "List todos", vec![], Echo(runs))
        .with_requires(Vec::<String>::new())
        .with_contexts(Vec::<String>::new())
        .with_examples(vec![])
        .with_scopes(Vec::<String>::new())
        .with_tags(vec![])
        .with_expose(mcp());
    listed.errors = Some(vec![]);
    registry.register(listed).unwrap();
    let server = McpServer::new(Arc::new(registry), "detail", "1.0.0")
        .with_tool_strategy(ToolStrategy::Lazy);
    let (detailed, failed) = call(
        &server,
        "afd-detail",
        json!({ "command": ["todo-update", "todo-list"] }),
    )
    .await;
    assert!(!failed, "{detailed}");
    let entries = detailed["data"].as_array().unwrap();
    assert_eq!(entries[0]["requires"], json!(["todo-list"]));
    assert_eq!(
        entries[0]["examples"],
        json!([{ "title": "Update one", "input": { "id": "t-1" } }])
    );
    assert_eq!(entries[0]["contexts"], json!(["planning"]));
    assert_eq!(entries[0]["tags"], json!(["write"]));
    assert_eq!(entries[0]["errors"], json!(["NOT_FOUND"]));
    for key in [
        "requires", "examples", "contexts", "scopes", "tags", "errors",
    ] {
        assert!(entries[1].get(key).is_none(), "{key}: {}", entries[1]);
    }
}

#[tokio::test]
async fn invalid_meta_tool_arguments_return_structured_failures() {
    let (server, runs) = serve(ToolStrategy::Lazy);
    let (missing, failed) = call(&server, "afd-call", json!({})).await;
    assert!(failed);
    assert_eq!(missing["error"]["code"], "VALIDATION_ERROR");
    assert_eq!(missing["error"]["message"], "Invalid afd-call arguments");
    assert!(missing["error"]["suggestion"]
        .as_str()
        .unwrap()
        .ends_with(". Provide { command: \"command-name\", input: {...} }"));
    assert!(missing["error"]["details"]["errors"].is_array());

    // A top-level null counts as omitted.
    let (nulls, failed) = call(
        &server,
        "afd-call",
        json!({ "command": "todo-list", "input": null, "confirm": null }),
    )
    .await;
    assert!(!failed, "{nulls}");

    for (tool, args) in [
        ("afd-discover", json!({ "tagMode": "some" })),
        ("afd-discover", json!({ "limit": "ten" })),
        ("afd-detail", json!({})),
        ("afd-detail", json!({ "command": 42 })),
    ] {
        let (result, failed) = call(&server, tool, args).await;
        assert!(failed);
        assert_eq!(result["error"]["code"], "VALIDATION_ERROR", "{tool}");
        assert_eq!(
            result["error"]["message"],
            format!("Invalid {tool} arguments")
        );
    }

    let (batch, failed) = call(&server, "afd-batch", json!({ "commands": "todo-list" })).await;
    assert!(failed);
    assert_eq!(batch["success"], false);
    assert_eq!(batch["error"]["code"], "INVALID_BATCH_REQUEST");
    assert!(batch["error"]["suggestion"]
        .as_str()
        .unwrap()
        .ends_with(". Provide { commands: [...] } with command objects"));
    let (empty, _) = call(&server, "afd-batch", json!({ "commands": [] })).await;
    assert_eq!(empty["error"]["code"], "INVALID_BATCH_REQUEST");

    let (pipe, failed) = call(&server, "afd-pipe", json!({ "steps": [{ "command": "" }] })).await;
    assert!(failed);
    assert_eq!(pipe["steps"][0]["index"], -1);
    assert_eq!(
        pipe["steps"][0]["error"]["code"],
        "INVALID_PIPELINE_REQUEST"
    );
    assert!(pipe["steps"][0]["error"]["details"]["errors"].is_array());
    assert_eq!(runs.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn batches_and_pipelines_run_through_the_registry() {
    let (server, runs) = serve(ToolStrategy::Grouped);
    let (batch, failed) = call(
        &server,
        "afd-batch",
        json!({ "commands": [
            { "id": "a", "command": "todo-create", "input": { "title": "a" } },
            { "command": "todo-list" },
        ] }),
    )
    .await;
    assert!(!failed, "{batch}");
    assert_eq!(batch["summary"]["successCount"], 2);
    let batch_item_0 = batch["results"][0]["result"]["data"]["trace"]
        .as_str()
        .unwrap();
    let batch_item_1 = batch["results"][1]["result"]["data"]["trace"]
        .as_str()
        .unwrap();
    assert_eq!(batch_item_0.len(), 32);
    assert_eq!(batch_item_1.len(), 32);
    assert_ne!(batch_item_0, batch_item_1);
    assert!(batch_item_0
        .bytes()
        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));

    let (pipe, failed) = call(
        &server,
        "afd-pipe",
        json!({ "steps": [
            { "command": "todo-create", "input": { "title": "p" }, "as": "made" },
            { "command": "todo-create", "input": { "title": "$prev.input.title" } },
        ] }),
    )
    .await;
    assert!(!failed, "{pipe}");
    assert_eq!(pipe["steps"][1]["data"]["input"], json!({ "title": "p" }));
    let pipe_step_0 = pipe["steps"][0]["data"]["trace"].as_str().unwrap();
    let pipe_step_1 = pipe["steps"][1]["data"]["trace"].as_str().unwrap();
    assert_eq!(pipe_step_0.len(), 32);
    assert_eq!(pipe_step_1.len(), 32);
    assert_ne!(pipe_step_0, pipe_step_1);
    assert!(!pipe_step_1.contains("-step-"));

    // A streaming step is UNSUPPORTED_OPTION before any step runs, as in TypeScript.
    let before = runs.load(Ordering::SeqCst);
    let (streamed, failed) = call(
        &server,
        "afd-pipe",
        json!({ "steps": [{ "command": "todo-list" }, { "command": "todo-list", "stream": true }] }),
    )
    .await;
    assert!(failed);
    assert_eq!(streamed["steps"][1]["error"]["code"], "UNSUPPORTED_OPTION");
    assert_eq!(runs.load(Ordering::SeqCst), before);
}

#[tokio::test]
async fn confirmations_gate_every_route_before_any_command_runs() {
    let (server, runs) = serve(ToolStrategy::Grouped);
    let server = server.with_confirmations(ConfirmationMode::Enforce);
    let required = |result: &Value| result["error"]["code"] == "CONFIRMATION_REQUIRED";

    let (called, failed) = call(&server, "afd-call", json!({ "command": "todo-clear" })).await;
    assert!(failed && required(&called), "{called}");
    assert_eq!(
        called["error"]["suggestion"],
        "Make sure the user intends this, then repeat the afd-call with confirm: true."
    );
    let (grouped, _) = call(&server, "todo", json!({ "action": "clear" })).await;
    assert!(required(&grouped));
    assert_eq!(
        grouped["error"]["suggestion"],
        "Make sure the user intends this, then repeat the todo call with confirm: true."
    );
    let (batch, failed) = call(
        &server,
        "afd-batch",
        json!({ "commands": [{ "command": "todo-list" }, { "command": "todo-clear" }] }),
    )
    .await;
    assert!(failed);
    assert_eq!(batch["error"]["code"], "CONFIRMATION_REQUIRED");
    assert_eq!(batch["error"]["details"]["commands"], json!(["todo-clear"]));
    let (pipe, _) = call(
        &server,
        "afd-pipe",
        json!({ "steps": [{ "command": "todo-list" }, { "command": "todo-clear" }] }),
    )
    .await;
    assert_eq!(pipe["steps"][0]["index"], -1);
    assert_eq!(pipe["steps"][0]["error"]["code"], "CONFIRMATION_REQUIRED");
    // Nothing ran, not even the batch's first, ungated command.
    assert_eq!(runs.load(Ordering::SeqCst), 0);

    let (called, failed) = call(
        &server,
        "afd-call",
        json!({ "command": "todo-clear", "confirm": true }),
    )
    .await;
    assert!(!failed, "{called}");
    let (grouped, failed) = call(
        &server,
        "todo",
        json!({ "action": "clear", "confirm": true }),
    )
    .await;
    assert!(!failed, "{grouped}");
    let (batch, failed) = call(
        &server,
        "afd-batch",
        json!({ "commands": [{ "command": "todo-clear" }], "confirm": ["todo-clear"] }),
    )
    .await;
    assert!(!failed, "{batch}");
    let (pipe, failed) = call(
        &server,
        "afd-pipe",
        json!({ "steps": [{ "command": "todo-clear" }], "confirm": ["todo-clear"] }),
    )
    .await;
    assert!(!failed, "{pipe}");
    assert_eq!(runs.load(Ordering::SeqCst), 4);
}

#[tokio::test]
async fn a_batch_elicits_one_confirmation_for_all_its_gated_commands() {
    let (server, runs) = serve(ToolStrategy::Lazy);
    let server = server.with_confirmations(ConfirmationMode::RequireHuman);
    let arguments = json!({ "commands": [
        { "command": "todo-clear" },
        { "command": "todo-clear", "input": { "again": true } },
    ] });
    let response = rpc(
        &server,
        "tools/call",
        json!({ "name": "afd-batch", "arguments": arguments }),
        json!({ "io.modelcontextprotocol/clientCapabilities": { "elicitation": { "form": {} } } }),
    )
    .await;
    let result = &response["result"];
    assert_eq!(result["resultType"], "input_required", "{response}");
    let request = &result["inputRequests"]["confirm"];
    assert_eq!(
        request["params"]["message"],
        "This request runs commands that need confirmation:\n- todo-clear: Delete every todo?\n- todo-clear: Delete every todo?"
    );

    let retry = rpc(
        &server,
        "tools/call",
        json!({
            "name": "afd-batch",
            "arguments": arguments,
            "inputResponses": { "confirm": { "action": "accept", "content": { "confirm": true } } },
            "requestState": result["requestState"],
        }),
        json!({ "io.modelcontextprotocol/clientCapabilities": { "elicitation": { "form": {} } } }),
    )
    .await;
    assert_eq!(retry["result"]["isError"], false, "{retry}");
    assert_eq!(runs.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn instructions_describe_the_strategy() {
    let (lazy, _) = serve(ToolStrategy::Lazy);
    let response = rpc(&lazy, "server/discover", json!({}), json!({})).await;
    let instructions = response["result"]["instructions"].as_str().unwrap();
    // The first sentence, exactly as `spec/tool-strategies.md` gives it.
    assert!(
        instructions.starts_with(
            "strategies is an AFD server. Every tool returns a CommandResult as JSON text: \
             { success, data, error: { code, message, suggestion, recovery } }; follow \
             error.suggestion to recover. When error.recovery is present, it is the same step in \
             a form a program can follow. "
        ),
        "{instructions}"
    );
    assert!(
        instructions.contains("Call afd-discover to find commands"),
        "{instructions}"
    );
    assert!(instructions.contains("Use afd-batch for several independent commands"));
    assert!(!instructions.contains("afd-context-list"));
}

#[tokio::test]
async fn a_group_name_routes_under_every_strategy() {
    // Individual is the default (#2632), so a call to a grouped tool keeps working: a group name
    // no command has runs its action's command under every strategy.
    for strategy in [ToolStrategy::Individual, ToolStrategy::Lazy] {
        let (server, runs) = serve(strategy);
        let (created, failed) = call(
            &server,
            "todo",
            json!({ "action": "create", "params": { "title": "a" } }),
        )
        .await;
        assert!(!failed, "{strategy:?}: {created}");
        assert_eq!(created["data"]["input"], json!({ "title": "a" }));
        assert_eq!(runs.load(Ordering::SeqCst), 1);
        let (missing, failed) = call(&server, "todo", json!({})).await;
        assert!(failed);
        assert_eq!(missing["error"]["code"], "INVALID_GROUPED_CALL");
        assert!(!names(&server.tools()).contains(&"todo"));
    }
}

#[tokio::test]
async fn host_listing_filters_every_strategy_and_description() {
    for strategy in [
        ToolStrategy::Individual,
        ToolStrategy::Grouped,
        ToolStrategy::Lazy,
        ToolStrategy::Hybrid,
    ] {
        let build = |full: bool| {
            let registry = Arc::new(CommandRegistry::new());
            let echo = || Echo(Arc::default());
            let mut list =
                CommandDefinition::new("todo-list", "List", vec![], echo()).with_expose(mcp());
            if full {
                list = list.with_requires(["todo-write"]);
                registry
                    .register(
                        CommandDefinition::new("todo-write", "Write", vec![], echo())
                            .with_tags(vec!["premium".into()])
                            .with_expose(mcp()),
                    )
                    .unwrap();
                registry
                    .register(
                        CommandDefinition::new("paid-export", "Export", vec![], echo())
                            .with_expose(mcp()),
                    )
                    .unwrap();
            }
            registry.register(list).unwrap();
            afd::register_bootstrap_commands(&registry).unwrap();
            let mut server = McpServer::new(registry, "listing", "1")
                .with_tool_strategy(strategy)
                .with_tools_list_ttl_ms(999);
            if strategy == ToolStrategy::Hybrid {
                let mut names = vec!["todo-list"];
                if full {
                    names.push("todo-write");
                }
                server = server.with_first_class_tools(names);
            }
            server
        };
        let absent = build(false);
        let server = build(true).with_is_command_listed(|command, _| match command.name.as_str() {
            "paid-export" => panic!("unavailable plan"),
            "todo-write" => false,
            _ => true,
        });
        let listed = rpc(&server, "tools/list", json!({}), json!({})).await;
        let baseline = rpc(&absent, "tools/list", json!({}), json!({})).await;
        assert_eq!(baseline["result"]["ttlMs"], 999);
        let public = rpc(&server, "server/discover", json!({}), json!({})).await;
        assert_eq!(public["result"]["cacheScope"], "public");
        assert_eq!(public["result"]["ttlMs"], 999);
        assert_eq!(listed["result"]["cacheScope"], "private");
        assert_eq!(listed["result"]["ttlMs"], 0);
        assert_eq!(
            listed["result"]["tools"], baseline["result"]["tools"],
            "{strategy:?}"
        );
        for (name, args) in [
            ("afd-discover", json!({"limit":1})),
            ("afd-discover", json!({"tag":["premium"]})),
            (
                "afd-detail",
                json!({"command":["todo-write","todo-list","todo-writ"]}),
            ),
            ("afd-detail", json!({"command":"paid-export"})),
            ("afd-help", json!({})),
            ("afd-docs", json!({})),
            ("afd-schema", json!({})),
            ("todo-writ", json!({})),
            ("todo", json!({})),
            ("paid", json!({})),
        ] {
            let mut actual = call(&server, name, args.clone()).await;
            let mut expected = call(&absent, name, args).await;
            for answer in [&mut actual, &mut expected] {
                if let Some(metadata) = answer.0["metadata"].as_object_mut() {
                    metadata.remove("executionTimeMs");
                }
            }
            assert_eq!(actual, expected, "{strategy:?} {name}");
        }
    }
}

#[tokio::test]
async fn host_listing_does_not_gate_execution() {
    let (server, runs) = serve(ToolStrategy::Grouped);
    let server = server.with_is_command_listed(|_, _| false);
    for (name, args) in [
        ("todo-list", json!({})),
        ("todo", json!({"action":"list"})),
        ("afd-call", json!({"command":"todo-list"})),
        ("afd-batch", json!({"commands":[{"command":"todo-list"}]})),
        ("afd-pipe", json!({"steps":[{"command":"todo-list"}]})),
    ] {
        assert!(!call(&server, name, args).await.1, "{name}");
    }
    assert_eq!(runs.load(Ordering::SeqCst), 5);
}

#[tokio::test]
async fn host_listing_uses_each_requests_hook_and_defaults() {
    let (server, _) = serve(ToolStrategy::Individual);
    let barrier = Arc::new(tokio::sync::Barrier::new(2));
    let server = server
        .with_clock(afd::fixed_clock(42))
        .with_context_hook(move |request, _| {
            let barrier = barrier.clone();
            async move {
                let meta = &request.request_context().meta;
                if meta.get("deny").is_some() {
                    return Err(afd::CommandError::new("DENIED", "Denied"));
                }
                if meta.get("overlap").is_some() {
                    barrier.wait().await;
                }
                let mut fresh = CommandContext::new();
                fresh.extra.insert(
                    "allowed".into(),
                    meta.get("allowed").cloned().unwrap_or_default(),
                );
                Ok(fresh)
            }
        })
        .with_is_command_listed(|command, ctx| {
            ctx.clock().now() == 42 && ctx.extra["allowed"] == command.name
        });
    let list = |meta| rpc(&server, "tools/list", json!({}), meta);
    let (left, right) = tokio::join!(
        list(json!({"overlap":true,"allowed":"todo-list"})),
        list(json!({"overlap":true,"allowed":"note-add"}))
    );
    for (answer, name) in [(left, "todo-list"), (right, "note-add")] {
        let tools = answer["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 6);
        assert_eq!(tools[5]["name"], name);
    }
    assert_eq!(
        list(json!({})).await["result"]["tools"]
            .as_array()
            .unwrap()
            .len(),
        5
    );
    let denied = list(json!({"deny":true})).await;
    assert_eq!(denied["error"]["code"], -32600);
    assert_eq!(denied["error"]["data"]["code"], "DENIED");
}

#[tokio::test]
async fn host_listing_preserves_group_routing() {
    let (server, runs) = serve(ToolStrategy::Grouped);
    let server = server
        .with_group_by(|command| (command.name == "note-add").then(|| "todo-list".into()))
        .with_is_command_listed(|command, _| command.name != "note-add");
    let (answer, failed) = call(&server, "todo-list", json!({})).await;
    assert_eq!(runs.load(Ordering::SeqCst), 0);
    assert!(failed);
    assert_eq!(answer["error"]["code"], "COMMAND_NOT_FOUND");
    assert!(!answer.to_string().contains("note-add"));
}

#[tokio::test]
async fn host_listing_hook_precedes_context_selection() {
    let (server, _) = serve(ToolStrategy::Individual);
    let server = server
        .with_contexts(vec![afd::ContextConfig::new("review")])
        .unwrap()
        .with_context_hook(|_, _| async { Err(afd::CommandError::new("DENIED", "Denied")) });
    let plain = rpc(&server, "tools/list", json!({}), json!({})).await;
    assert!(plain["result"]["tools"].is_array());
    let filtered = server.with_is_command_listed(|_, _| true);
    let denied = rpc(
        &filtered,
        "tools/list",
        json!({}),
        json!({"dev.afd/context":"unknown"}),
    )
    .await;
    assert_eq!(denied["error"]["data"]["code"], "DENIED");
}

#[tokio::test]
async fn missing_action_only_suggests_actions_in_the_active_context() {
    for filtered in [false, true] {
        let (registry, runs) = registry();
        registry
            .register(
                CommandDefinition::new("todo-read", "Read", vec![], Echo(runs.clone()))
                    .with_category("todo-lis")
                    .with_contexts(["edit"])
                    .with_expose(mcp()),
            )
            .unwrap();
        let mut server = McpServer::new(registry, "strategies", "1.0.0")
            .with_tool_strategy(ToolStrategy::Grouped)
            .with_contexts(vec![
                afd::ContextConfig::new("edit"),
                afd::ContextConfig::new("review"),
            ])
            .unwrap();
        if filtered {
            server = server.with_is_command_listed(|_, _| true);
        }
        let response = rpc(
            &server,
            "tools/call",
            json!({"name":"todo-lis","arguments":{}}),
            json!({"dev.afd/context":"review"}),
        )
        .await;
        let result: Value =
            serde_json::from_str(response["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap();
        assert_eq!(result["error"]["code"], "COMMAND_NOT_FOUND", "{result}");
        assert!(result["error"]["suggestion"]
            .as_str()
            .unwrap()
            .contains("todo-list"));
        assert_eq!(runs.load(Ordering::SeqCst), 0);
    }
}
