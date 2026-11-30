//! afd-schema bootstrap command.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Weak};

use crate::commands::{
    CommandContext, CommandDefinition, CommandHandler, CommandParameter, CommandRegistry,
    JsonSchemaType, McpTool,
};
use crate::result::{failure, success_with, CommandResult, ResultOptions};

use super::{bootstrap_expose, RegistryRef, BOOTSTRAP_CATEGORY, BOOTSTRAP_TAGS};

/// Output format for `afd-schema`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
#[non_exhaustive]
pub enum SchemaFormat {
    /// JSON Schema objects.
    #[default]
    Json,
    /// Generated TypeScript interface definitions.
    Typescript,
}

/// Input arguments for `afd-schema`.
#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SchemaInput {
    /// Optional single command name to inspect.
    #[serde(default)]
    pub command: Option<String>,
    /// Requested output format.
    #[serde(default)]
    pub format: SchemaFormat,
}

/// Schema entry for one command returned by `afd-schema`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaInfo {
    /// Command name.
    pub name: String,
    /// Command description.
    pub description: String,
    /// MCP tool representation when `format` is [`SchemaFormat::Json`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mcp_tool: Option<McpTool>,
    /// TypeScript definition when `format` is [`SchemaFormat::Typescript`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub typescript: Option<String>,
}

/// Output payload returned by `afd-schema`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaOutput {
    /// Command schema entries.
    pub schemas: Vec<SchemaInfo>,
    /// Total number of returned schemas.
    pub total: usize,
    /// Format used to render `schemas`.
    pub format: SchemaFormat,
}

/// Handler for `afd-schema`.
pub struct AfdSchemaHandler {
    registry: RegistryRef,
}

impl AfdSchemaHandler {
    /// Describe `registry`, keeping it alive.
    pub fn new(registry: Arc<CommandRegistry>) -> Self {
        Self::from_ref(RegistryRef::Strong(registry))
    }

    /// Describe `registry` without keeping it alive, for a handler that is
    /// registered into that same registry.
    pub fn from_weak(registry: Weak<CommandRegistry>) -> Self {
        Self::from_ref(RegistryRef::Weak(registry))
    }

    pub(crate) fn from_ref(registry: RegistryRef) -> Self {
        Self { registry }
    }

    fn generate_typescript_type(&self, cmd: &CommandDefinition) -> String {
        let mut lines = Vec::new();
        lines.push(format!("// {}", cmd.description));
        lines.push(format!("interface {}Input {{", to_pascal_case(&cmd.name)));

        for param in &cmd.parameters {
            let ts_type = match param.param_type {
                JsonSchemaType::String => "string".to_string(),
                JsonSchemaType::Number | JsonSchemaType::Integer => "number".to_string(),
                JsonSchemaType::Boolean => "boolean".to_string(),
                JsonSchemaType::Array => "unknown[]".to_string(),
                JsonSchemaType::Object => "Record<string, unknown>".to_string(),
                JsonSchemaType::Null => "null".to_string(),
            };
            let optional = if param.required
                && param.default.is_none()
                && param
                    .schema
                    .as_ref()
                    .is_none_or(|schema| schema.default.is_none())
            {
                ""
            } else {
                "?"
            };
            lines.push(format!("  {}{}: {};", param.name, optional, ts_type));
        }

        lines.push("}".to_string());
        lines.join("\n")
    }
}

fn to_pascal_case(s: &str) -> String {
    s.split(['-', '_', '.'])
        .map(|word| {
            let mut chars = word.chars();
            match chars.next() {
                None => String::new(),
                Some(first) => first.to_uppercase().chain(chars).collect(),
            }
        })
        .collect()
}

#[async_trait]
impl CommandHandler for AfdSchemaHandler {
    async fn execute(
        &self,
        input: serde_json::Value,
        context: CommandContext,
    ) -> CommandResult<serde_json::Value> {
        let input: SchemaInput = serde_json::from_value(input).unwrap_or_default();
        let all_commands = match self.registry.describable_commands(&context) {
            Ok(commands) => commands,
            Err(error) => return failure(*error),
        };

        let commands: Vec<_> = if let Some(ref cmd_name) = input.command {
            all_commands
                .into_iter()
                .filter(|cmd| cmd.name == *cmd_name)
                .collect()
        } else {
            all_commands
        };

        if let Some(cmd_name) = input.command.as_ref().filter(|_| commands.is_empty()) {
            let output = SchemaOutput {
                schemas: vec![],
                total: 0,
                format: input.format,
            };
            return success_with(
                serde_json::to_value(output).unwrap(),
                ResultOptions {
                    reasoning: Some(format!("Command \"{cmd_name}\" not found")),
                    confidence: Some(1.0),
                    ..Default::default()
                },
            );
        }

        let schemas: Vec<serde_json::Value> = commands
            .iter()
            .map(|cmd| {
                let mut schema =
                    serde_json::json!({"name": cmd.name, "description": cmd.description});
                match input.format {
                    SchemaFormat::Json => {
                        schema["mcpTool"] =
                            self.registry.get_tool(&cmd.name).expect("registered tool")
                    }
                    SchemaFormat::Typescript => {
                        let tool = self.registry.get_tool(&cmd.name).expect("registered tool");
                        // Whole schemas can express types the legacy parameter model cannot.
                        // Keep their source visible alongside a conservative TS alias.
                        let legacy = serde_json::to_value(crate::command_to_mcp_tool(cmd))
                            .expect("tool serializes");
                        schema["typescript"] =
                            serde_json::json!(if tool["inputSchema"] == legacy["inputSchema"] {
                                self.generate_typescript_type(cmd)
                            } else {
                                format!(
                                    "// Input JSON Schema: {}\ntype {}Input = unknown;",
                                    tool["inputSchema"],
                                    to_pascal_case(&cmd.name)
                                )
                            });
                    }
                }
                schema
            })
            .collect();
        let total = schemas.len();
        let output =
            serde_json::json!({"schemas": schemas, "total": total, "format": input.format});

        let reasoning = if let Some(cmd_name) = input.command {
            format!("Exported schema for \"{}\"", cmd_name)
        } else {
            format!("Exported {} command schemas", total)
        };

        success_with(
            serde_json::to_value(output).unwrap(),
            ResultOptions {
                reasoning: Some(reasoning),
                confidence: Some(1.0),
                ..Default::default()
            },
        )
    }
}

/// Create `afd-schema` for `registry`, keeping it alive. To register it into
/// `registry` itself, use [`super::register_bootstrap_commands`].
pub fn create_afd_schema_command(registry: Arc<CommandRegistry>) -> CommandDefinition {
    command(AfdSchemaHandler::new(registry))
}

pub(super) fn command(handler: AfdSchemaHandler) -> CommandDefinition {
    CommandDefinition::new(
        "afd-schema",
        "Export JSON schemas for all commands",
        vec![
            CommandParameter::optional_string("command", "Specific command name, or omit for all"),
            CommandParameter::optional_string("format", "Output format: json or typescript")
                .with_default(serde_json::json!("json"))
                .with_enum(vec![
                    serde_json::json!("json"),
                    serde_json::json!("typescript"),
                ]),
        ],
        handler,
    )
    .with_category(BOOTSTRAP_CATEGORY)
    .with_tags(BOOTSTRAP_TAGS.iter().map(|s| s.to_string()).collect())
    .with_mutation(false)
    .with_version("1.0.0")
    .with_expose(bootstrap_expose())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bootstrap::test_support::TestHandler;

    fn create_test_registry() -> Arc<CommandRegistry> {
        let registry = CommandRegistry::new();
        let cmd = CommandDefinition::new(
            "todo-create",
            "Create a new todo item",
            vec![
                CommandParameter::required_string("title", "The todo title"),
                CommandParameter::optional_string("description", "Optional description")
                    .with_default(serde_json::json!(null)),
                CommandParameter::required_string("priority", "Priority level")
                    .with_enum(vec![
                        serde_json::json!("low"),
                        serde_json::json!("medium"),
                        serde_json::json!("high"),
                    ])
                    .with_default(serde_json::json!("medium")),
            ],
            TestHandler,
        )
        .with_category("todo")
        .as_mutation();
        registry.register(cmd).unwrap();
        Arc::new(registry)
    }

    #[tokio::test]
    async fn test_afd_schema_json() {
        let registry = create_test_registry();
        let handler = AfdSchemaHandler::new(registry);
        let result = handler
            .execute(serde_json::json!({}), CommandContext::new())
            .await;
        assert!(result.success);
        let data = result.data.unwrap();
        let output: SchemaOutput = serde_json::from_value(data).unwrap();
        assert_eq!(output.total, 1);
        assert_eq!(output.format, SchemaFormat::Json);
        assert!(output.schemas[0].mcp_tool.is_some());
    }

    #[tokio::test]
    async fn test_afd_schema_typescript() {
        let registry = create_test_registry();
        let handler = AfdSchemaHandler::new(registry);
        let result = handler
            .execute(
                serde_json::json!({"format": "typescript"}),
                CommandContext::new(),
            )
            .await;
        assert!(result.success);
        let data = result.data.unwrap();
        let output: SchemaOutput = serde_json::from_value(data).unwrap();
        assert_eq!(output.format, SchemaFormat::Typescript);
        assert!(output.schemas[0].typescript.is_some());
        let ts = output.schemas[0].typescript.as_ref().unwrap();
        assert!(ts.contains("interface TodoCreateInput"));
    }

    #[tokio::test]
    async fn test_afd_schema_includes_properties() {
        let registry = create_test_registry();
        let handler = AfdSchemaHandler::new(registry);
        let result = handler
            .execute(serde_json::json!({}), CommandContext::new())
            .await;
        assert!(result.success);
        let data = result.data.unwrap();
        let output: SchemaOutput = serde_json::from_value(data).unwrap();
        let mcp = output.schemas[0].mcp_tool.as_ref().unwrap();
        assert!(mcp.input_schema.properties.contains_key("title"));
        assert!(mcp.input_schema.properties.contains_key("description"));
        assert!(mcp.input_schema.properties.contains_key("priority"));
    }

    #[tokio::test]
    async fn test_afd_schema_includes_enum_and_default() {
        let registry = create_test_registry();
        let handler = AfdSchemaHandler::new(registry);
        let result = handler
            .execute(serde_json::json!({}), CommandContext::new())
            .await;
        assert!(result.success);
        let data = result.data.unwrap();
        let output: SchemaOutput = serde_json::from_value(data).unwrap();
        let mcp = output.schemas[0].mcp_tool.as_ref().unwrap();
        let priority = mcp.input_schema.properties.get("priority").unwrap();
        assert!(priority.enum_values.is_some());
        assert!(priority.default.is_some());
    }

    #[tokio::test]
    async fn test_afd_schema_empty_parameters() {
        let registry = CommandRegistry::new();
        let cmd = CommandDefinition::new("todo-list", "List all todos", vec![], TestHandler);
        registry.register(cmd).unwrap();
        let registry = Arc::new(registry);

        let handler = AfdSchemaHandler::new(registry);
        let result = handler
            .execute(serde_json::json!({}), CommandContext::new())
            .await;
        assert!(result.success);
        let data = result.data.unwrap();
        let output: SchemaOutput = serde_json::from_value(data).unwrap();
        let mcp = output.schemas[0].mcp_tool.as_ref().unwrap();
        assert!(mcp.input_schema.properties.is_empty());
        assert!(mcp.input_schema.required.is_empty());
    }
}
