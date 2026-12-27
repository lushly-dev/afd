//! `structuredContent` and the top-level `outputSchema` on the `server` feature
//! (`spec/command-metadata.md`, "Structured results"), over Streamable HTTP and a stdio-shaped
//! connection. The checks are SDK-shaped: the wire JSON is parsed into the SDK's own `Tool` and
//! `CallToolResult` types, the way a client reads it, and `structuredContent` is validated
//! against the advertised schema the way a client does before it hands the result on.
//!
//! `outputSchema` is advertised under the individual strategy only, as in TypeScript (grouped
//! tools take `{ action, params }`, and lazy lists only meta-tools); `structuredContent` is on
//! every tool result of every route and strategy.
#![cfg(feature = "server")]

mod common;

use std::sync::Arc;

use afd::server::{McpServer, ToolStrategy};
use afd::{
    command_result_output_schema, failure, success, CommandContext, CommandDefinition,
    CommandError, CommandHandler, CommandRegistry, CommandResult, ContextConfig, JsonSchema,
    JsonSchemaType,
};
use async_trait::async_trait;
use common::{modern_post, Stdio};
use rmcp::model::{CallToolResult, Tool};
use serde_json::{json, Value};

struct Item;

#[async_trait]
impl CommandHandler for Item {
    async fn execute(&self, _input: Value, _context: CommandContext) -> CommandResult<Value> {
        success(json!({ "id": "item-1" }))
    }
}

struct Missing;

#[async_trait]
impl CommandHandler for Missing {
    async fn execute(&self, _input: Value, _context: CommandContext) -> CommandResult<Value> {
        failure(
            CommandError::new("NOT_FOUND", "No such item")
                .with_suggestion("List items first")
                .with_retryable(false),
        )
    }
}

/// Declares `returns` but sends data of another shape.
struct Wrong;

#[async_trait]
impl CommandHandler for Wrong {
    async fn execute(&self, _input: Value, _context: CommandContext) -> CommandResult<Value> {
        success(json!({ "id": 7 }))
    }
}

fn item_schema() -> JsonSchema {
    JsonSchema {
        schema_type: Some(JsonSchemaType::Object),
        required: Some(vec!["id".to_owned()]),
        properties: Some(
            [
                (
                    "default".to_owned(),
                    JsonSchema {
                        default: Some(json!({"type": null})),
                        ..JsonSchema::default()
                    },
                ),
                (
                    "enum".to_owned(),
                    JsonSchema {
                        enum_values: Some(vec![json!({"type": null})]),
                        ..JsonSchema::default()
                    },
                ),
                (
                    "id".to_owned(),
                    JsonSchema {
                        schema_type: Some(JsonSchemaType::String),
                        ..JsonSchema::default()
                    },
                ),
            ]
            .into(),
        ),
        ..JsonSchema::default()
    }
}

fn server() -> McpServer {
    let registry = CommandRegistry::new();
    let commands = [
        CommandDefinition::new("item-get", "Get an item", vec![], Item).with_returns(item_schema()),
        CommandDefinition::new("item-missing", "Fails", vec![], Missing)
            .with_returns(item_schema()),
        CommandDefinition::new("item-wrong", "Wrong shape", vec![], Wrong)
            .with_returns(item_schema()),
        CommandDefinition::new("item-any", "Any value", vec![], Item)
            .with_returns(JsonSchema::default()),
        CommandDefinition::new("item-plain", "No returns", vec![], Item),
    ];
    for mut command in commands {
        command.expose.mcp = true;
        registry.register(command).unwrap();
    }
    McpServer::new(Arc::new(registry), "structured", "1.0.0")
        .with_tool_strategy(ToolStrategy::Individual)
}

/// A client's validation of `structuredContent` against `outputSchema`, through the library's
/// own JSON Schema engine: a command whose input schema is the output schema.
async fn validates(schema: &Value, instance: &Value) -> bool {
    let registry = CommandRegistry::new();
    registry
        .register_with_schema(
            CommandDefinition::new("schema-check", "Validate", vec![], Item),
            schema.clone(),
        )
        .unwrap();
    registry
        .execute("schema-check", instance.clone(), None)
        .await
        .success
}

fn tool_of(tools: &Value, name: &str) -> Tool {
    let tool = tools
        .as_array()
        .unwrap()
        .iter()
        .find(|tool| tool["name"] == name)
        .unwrap_or_else(|| panic!("{name} is listed"));
    serde_json::from_value(tool.clone()).expect("the SDK reads the tool")
}

fn output_schema(tool: &Tool) -> Option<Value> {
    tool.output_schema
        .as_ref()
        .map(|schema| Value::Object((**schema).clone()))
}

fn call_result(response: &Value) -> CallToolResult {
    serde_json::from_value(response["result"].clone()).expect("the SDK reads the result")
}

#[test]
fn a_command_with_returns_advertises_the_envelope_with_data_typed_by_returns() {
    let tools = Value::Array(server().tools());
    let schema = output_schema(&tool_of(&tools, "item-get")).expect("outputSchema is advertised");
    assert_eq!(schema["type"], "object");
    assert_eq!(schema["required"], json!(["success"]));
    assert_eq!(
        schema["properties"]["success"],
        json!({ "type": "boolean" })
    );
    assert_eq!(schema["properties"]["data"]["type"], "object");
    assert_eq!(schema["properties"]["data"]["required"], json!(["id"]));
    assert_eq!(
        schema["properties"]["data"]["properties"]["id"],
        json!({ "type": "string" })
    );
    let properties = &schema["properties"]["data"]["properties"];
    assert_eq!(properties["default"], json!({"default": {"type": null}}));
    assert_eq!(properties["enum"], json!({"enum": [{"type": null}]}));
    // A command without `returns` advertises none.
    assert!(output_schema(&tool_of(&tools, "item-plain")).is_none());
}

#[test]
fn the_opt_out_removes_every_output_schema() {
    let tools = Value::Array(server().with_advertise_output_schema(false).tools());
    for name in ["item-get", "item-missing", "item-wrong", "item-plain"] {
        assert!(output_schema(&tool_of(&tools, name)).is_none(), "{name}");
    }
    // Turning it back on restores them.
    let tools = Value::Array(
        server()
            .with_advertise_output_schema(false)
            .with_advertise_output_schema(true)
            .tools(),
    );
    assert!(output_schema(&tool_of(&tools, "item-get")).is_some());
}

#[test]
fn custom_tool_lists_get_the_schema_unless_they_bring_their_own() {
    let custom = json!([
        { "name": "item-get", "description": "x", "inputSchema": { "type": "object" } },
        { "name": "item-missing", "description": "x", "inputSchema": { "type": "object" },
          "outputSchema": { "type": "object", "title": "mine" } },
    ]);
    let listed = Value::Array(
        server()
            .with_tools(custom.clone().as_array().unwrap().clone())
            .tools(),
    );
    assert_eq!(
        output_schema(&tool_of(&listed, "item-get")).unwrap()["required"],
        json!(["success"])
    );
    assert_eq!(
        output_schema(&tool_of(&listed, "item-missing")).unwrap()["title"],
        "mine"
    );
    let off = Value::Array(
        server()
            .with_tools(custom.as_array().unwrap().clone())
            .with_advertise_output_schema(false)
            .tools(),
    );
    assert!(output_schema(&tool_of(&off, "item-missing")).is_none());
}

/// What a client checks for one tool: the result validates against the advertised schema.
async fn client_accepts(tools: &Value, tool: &str, result: &CallToolResult, expect_ok: bool) {
    let schema = output_schema(&tool_of(tools, tool)).expect("outputSchema is advertised");
    let structured = result
        .structured_content
        .as_ref()
        .expect("structuredContent is present");
    // The text block is the same JSON, for clients that only read text.
    let text = result.content[0]
        .as_text()
        .expect("a text block")
        .text
        .clone();
    assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), *structured);
    assert_eq!(structured["success"], expect_ok);
    assert_eq!(result.is_error, Some(!expect_ok));
    assert!(validates(&schema, structured).await, "{structured}");
}

#[tokio::test]
async fn success_and_failure_validate_against_the_schema_over_http() {
    let server = server();
    let listed = modern_post(&server, "tools/list", json!({}), &[]).await;
    let tools = listed["result"]["tools"].clone();
    for (tool, ok) in [("item-get", true), ("item-missing", false)] {
        let response = modern_post(
            &server,
            "tools/call",
            json!({ "name": tool, "arguments": {} }),
            &[],
        )
        .await;
        client_accepts(&tools, tool, &call_result(&response), ok).await;
    }
}

#[tokio::test]
async fn success_and_failure_validate_against_the_schema_over_stdio() {
    let mut client = Stdio::connect(server()).await;
    let listed = client.request("tools/list", json!({})).await;
    let tools = listed["result"]["tools"].clone();
    for (tool, ok) in [("item-get", true), ("item-missing", false)] {
        let response = client
            .request("tools/call", json!({ "name": tool, "arguments": {} }))
            .await;
        client_accepts(&tools, tool, &call_result(&response), ok).await;
    }
}

#[tokio::test]
async fn failures_before_the_handler_carry_structured_content_too() {
    let server = server();
    // Unknown tool, and input that fails validation.
    for name in ["no-such-tool", "item-get"] {
        let args = if name == "item-get" {
            json!({ "unexpected": 1 })
        } else {
            json!({})
        };
        let response = modern_post(
            &server,
            "tools/call",
            json!({ "name": name, "arguments": args }),
            &[],
        )
        .await;
        let result = call_result(&response);
        let structured = result.structured_content.expect("structuredContent");
        if name == "no-such-tool" {
            assert_eq!(structured["error"]["code"], "COMMAND_NOT_FOUND");
            assert_eq!(result.is_error, Some(true));
        }
        assert!(structured["success"].is_boolean());
    }
}

#[tokio::test]
async fn a_handler_that_breaks_its_returns_fails_client_validation_until_opted_out() {
    let server = server();
    let listed = modern_post(&server, "tools/list", json!({}), &[]).await;
    let tools = listed["result"]["tools"].clone();
    let response = modern_post(
        &server,
        "tools/call",
        json!({ "name": "item-wrong", "arguments": {} }),
        &[],
    )
    .await;
    let result = call_result(&response);
    let schema = output_schema(&tool_of(&tools, "item-wrong")).unwrap();
    assert!(!validates(&schema, result.structured_content.as_ref().unwrap()).await);

    // Opted out: no schema to fail against, `structuredContent` still sent.
    let quiet = server.with_advertise_output_schema(false);
    let listed = modern_post(&quiet, "tools/list", json!({}), &[]).await;
    assert!(listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .all(|tool| tool.get("outputSchema").is_none()));
    let response = modern_post(
        &quiet,
        "tools/call",
        json!({ "name": "item-wrong", "arguments": {} }),
        &[],
    )
    .await;
    assert!(call_result(&response).structured_content.is_some());
}

#[tokio::test]
async fn the_validator_rejects_a_malformed_envelope() {
    let tools = Value::Array(server().tools());
    let schema = output_schema(&tool_of(&tools, "item-get")).unwrap();
    assert!(validates(&schema, &json!({ "success": true, "data": { "id": "a" } })).await);
    assert!(!validates(&schema, &json!({ "success": "yes" })).await);
    assert!(!validates(&schema, &json!({ "data": { "id": "a" } })).await);
}

#[test]
fn grouped_and_lazy_tools_advertise_no_output_schema_as_in_typescript() {
    for strategy in [ToolStrategy::Grouped, ToolStrategy::Lazy] {
        let tools = server().with_tool_strategy(strategy).tools();
        assert!(!tools.is_empty());
        if strategy == ToolStrategy::Grouped {
            let group = tools.iter().find(|tool| tool["name"] == "item").unwrap();
            let action = group["_meta"]["actions"]
                .as_array()
                .unwrap()
                .iter()
                .find(|action| action["command"] == "item-any")
                .unwrap();
            assert_eq!(action["outputSchema"], json!({}));
        }
        assert!(
            tools.iter().all(|tool| tool.get("outputSchema").is_none()),
            "{strategy:?}"
        );
    }
}

/// Calls `name` and checks the result the way a client reads it: `structuredContent` is the
/// whole result and equals the JSON text.
async fn structured(server: &McpServer, name: &str, arguments: Value) -> (Value, bool) {
    let response = modern_post(
        server,
        "tools/call",
        json!({ "name": name, "arguments": arguments }),
        &[],
    )
    .await;
    let result = call_result(&response);
    let structured = result
        .structured_content
        .clone()
        .unwrap_or_else(|| panic!("{name}: structuredContent in {response}"));
    let text = result.content[0]
        .as_text()
        .expect("a text block")
        .text
        .clone();
    assert_eq!(
        serde_json::from_str::<Value>(&text).unwrap(),
        structured,
        "{name}"
    );
    (structured, result.is_error == Some(true))
}

#[tokio::test]
async fn every_route_carries_the_whole_result_as_structured_content() {
    let server = server()
        .with_tool_strategy(ToolStrategy::Grouped)
        .with_contexts(vec![ContextConfig::new("items")])
        .unwrap();
    let (detail, _) = structured(&server, "afd-detail", json!({"command": "item-any"})).await;
    assert_eq!(detail["data"][0]["outputSchema"], json!({}), "{detail}");
    let cases = [
        ("item-get", json!({}), false, "success"),
        ("item", json!({ "action": "get" }), false, "success"),
        ("item", json!({ "action": "missing" }), true, "success"),
        ("item", json!({}), true, "success"),
        (
            "afd-call",
            json!({ "command": "item-get" }),
            false,
            "success",
        ),
        ("afd-call", json!({ "command": "nope" }), true, "success"),
        ("afd-discover", json!({}), false, "success"),
        (
            "afd-detail",
            json!({ "command": "item-get" }),
            false,
            "success",
        ),
        (
            "afd-batch",
            json!({ "commands": [{ "command": "item-get" }, { "command": "item-missing" }] }),
            false,
            "summary",
        ),
        ("afd-batch", json!({ "commands": "x" }), true, "success"),
        (
            "afd-pipe",
            json!({ "steps": [{ "command": "item-get" }] }),
            false,
            "steps",
        ),
        ("afd-pipe", json!({ "steps": 1 }), true, "steps"),
        ("afd-context-list", json!({}), false, "success"),
        (
            "afd-context-enter",
            json!({ "context": "items" }),
            false,
            "success",
        ),
        ("no-such-tool", json!({}), true, "success"),
    ];
    for (name, arguments, failed, key) in cases {
        let (result, is_error) = structured(&server, name, arguments.clone()).await;
        assert_eq!(is_error, failed, "{name} {arguments}: {result}");
        assert!(result.get(key).is_some(), "{name} {arguments}: {result}");
    }
    let (missing, _) = structured(&server, "no-such-tool", json!({})).await;
    assert_eq!(missing["error"]["code"], "COMMAND_NOT_FOUND");
    let (batch, _) = structured(
        &server,
        "afd-batch",
        json!({ "commands": [{ "command": "item-get" }] }),
    )
    .await;
    assert_eq!(batch["results"][0]["result"]["data"]["id"], "item-1");
}

/// Sends tagged data, or fails when asked to.
struct Tagged;

#[async_trait]
impl CommandHandler for Tagged {
    async fn execute(&self, input: Value, _context: CommandContext) -> CommandResult<Value> {
        if input["fail"] == true {
            return failure(
                CommandError::new("NOT_FOUND", "No tags").with_suggestion("List items first"),
            );
        }
        success(json!({ "id": "item-1", "tags": [{ "name": "home" }], "owner": { "name": "Ana" } }))
    }
}

#[tokio::test]
async fn definitions_stay_with_data_when_it_has_its_own_id() {
    let data = json!({
        "$id": "https://example.com/item",
        "type": "object",
        "properties": { "tag": { "type": "string", "$ref": "#/$defs/Tag" } },
        "$defs": { "Tag": { "$ref": "#/definitions/Name" } },
        "definitions": { "Name": { "minLength": 1 } },
    });
    let schema = command_result_output_schema(&data);
    assert_eq!(schema["properties"]["data"], data);
    assert!(schema.get("$defs").is_none());
    assert!(schema.get("definitions").is_none());
    // The registry resolves local references from the schema passed to it. The $id makes
    // the emitted data schema the resource root for both references.
    let resource = &schema["properties"]["data"];
    assert!(validates(resource, &json!({ "tag": "home" })).await);
    assert!(!validates(resource, &json!({ "tag": "" })).await);
}

/// A schema generated with nested types (schemars, for one) keeps them in `$defs` or
/// `definitions`; their references resolve against the envelope, so both move there.
/// `returns` (a [`JsonSchema`]) cannot carry `$ref` or `$defs`, so the server never emits them
/// itself today: this checks the public helper, against results a real `tools/call` sends.
#[tokio::test]
async fn nested_definitions_move_to_the_envelope_and_real_results_validate() {
    let named = json!({
        "type": "object",
        "properties": { "name": { "type": "string" } },
        "required": ["name"],
        "additionalProperties": false,
    });
    let data_schema = json!({
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "properties": {
            "id": { "type": "string" },
            "tags": { "type": "array", "items": { "$ref": "#/$defs/Tag" } },
            "owner": { "$ref": "#/definitions/Owner" },
        },
        "required": ["id", "tags", "owner"],
        "$defs": { "Tag": named },
        "definitions": { "Owner": named },
    });
    let schema = command_result_output_schema(&data_schema);
    assert_eq!(schema["$defs"]["Tag"], named);
    assert_eq!(schema["definitions"]["Owner"], named);
    let data = schema["properties"]["data"].as_object().unwrap();
    for key in ["$schema", "$defs", "definitions"] {
        assert!(!data.contains_key(key), "{key} left in data");
    }

    // A real success and a real failure, read as a client reads them, validate.
    let registry = CommandRegistry::new();
    let mut command = CommandDefinition::new("item-tagged", "Tagged", vec![], Tagged);
    command.expose.mcp = true;
    registry
        .register_with_schema(command, json!({ "type": "object" }))
        .unwrap();
    let server = McpServer::new(Arc::new(registry), "structured", "1.0.0")
        .with_tool_strategy(ToolStrategy::Individual);
    for (fail, ok) in [(false, true), (true, false)] {
        let (structured, is_error) =
            structured(&server, "item-tagged", json!({ "fail": fail })).await;
        assert_eq!(structured["success"], ok);
        assert_eq!(is_error, !ok);
        assert!(validates(&schema, &structured).await, "{structured}");
    }
    // Data that breaks the nested type fails.
    let wrong = json!({
        "success": true,
        "data": { "id": "item-1", "tags": [{ "name": 1 }], "owner": { "name": "Ana" } },
    });
    assert!(!validates(&schema, &wrong).await);
}
