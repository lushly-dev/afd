//! afd-docs bootstrap command.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Weak};

use crate::commands::{
    CommandContext, CommandDefinition, CommandHandler, CommandParameter, CommandRegistry,
};
use crate::result::{failure, success_with, CommandResult, ResultOptions};

use super::{bootstrap_expose, RegistryRef, BOOTSTRAP_CATEGORY, BOOTSTRAP_TAGS};

/// Input arguments for `afd-docs`.
#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DocsInput {
    /// Optional single command name to document.
    #[serde(default)]
    pub command: Option<String>,
}

/// Output payload returned by `afd-docs`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocsOutput {
    /// Rendered markdown documentation.
    pub markdown: String,
    /// Number of commands included in `markdown`.
    pub command_count: usize,
}

/// `text` as one Markdown table cell: a line break would end the row, so it becomes a space, and
/// a `|` is escaped. Backslashes just before a `|` are doubled, or they would undo its escape.
fn table_cell(text: &str) -> String {
    let mut cell = String::with_capacity(text.len());
    let mut backslashes = 0;
    for c in text.replace("\r\n", " ").chars() {
        if c == '|' {
            cell.extend(std::iter::repeat_n('\\', backslashes + 1));
        }
        backslashes = if c == '\\' { backslashes + 1 } else { 0 };
        cell.push(if matches!(c, '\r' | '\n') { ' ' } else { c });
    }
    cell
}

/// Handler for `afd-docs`.
pub struct AfdDocsHandler {
    registry: RegistryRef,
}

impl AfdDocsHandler {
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

    fn generate_command_docs(&self, cmd: &CommandDefinition, context: &CommandContext) -> String {
        let mut lines: Vec<String> = Vec::new();
        lines.push(format!("### `{}`", cmd.name));
        lines.push(String::new());
        lines.push(cmd.description.clone());
        lines.push(String::new());

        if let Some(tags) = &cmd.tags {
            if !tags.is_empty() {
                let tag_str = tags
                    .iter()
                    .map(|t| format!("`{}`", t))
                    .collect::<Vec<_>>()
                    .join(", ");
                lines.push(format!("**Tags:** {}", tag_str));
                lines.push(String::new());
            }
        }

        if let Some(requires) = RegistryRef::requires_for(context, cmd) {
            let requires = requires
                .iter()
                .map(|name| format!("`{name}`"))
                .collect::<Vec<_>>()
                .join(", ");
            lines.push(format!("**Requires:** {requires}"));
            lines.push(String::new());
        }

        if let Some(mutation) = cmd.mutation {
            lines.push(format!(
                "**Mutation:** {}",
                if mutation { "Yes" } else { "No (read-only)" }
            ));
            lines.push(String::new());
        }

        if let Some(destructive) = cmd.destructive {
            lines.push(format!(
                "**Destructive:** {}",
                if destructive { "Yes" } else { "No" }
            ));
            lines.push(String::new());
        }
        if let Some(prompt) = cmd.confirm_prompt.as_deref().filter(|p| !p.is_empty()) {
            lines.push(format!("**Confirmation prompt:** {prompt}"));
            lines.push(String::new());
        }
        if let Some(undoable) = cmd.undoable {
            lines.push(format!(
                "**Undoable:** {}",
                if undoable { "Yes" } else { "No" }
            ));
            lines.push(String::new());
        }
        if let Some(approval) = crate::approval_mode(cmd.approval.as_ref()) {
            lines.push(format!("**Approval:** {approval}"));
            lines.push(String::new());
        }

        let authoritative = self.registry.get_tool(&cmd.name);
        let legacy =
            serde_json::to_value(crate::command_to_mcp_tool(cmd)).expect("tool serializes");
        let whole_schema = authoritative
            .as_ref()
            .filter(|tool| tool["inputSchema"] != legacy["inputSchema"]);
        if let Some(tool) = whole_schema {
            lines.push("**Input JSON Schema:**".to_string());
            lines.push(format!(
                "```json\n{}\n```",
                serde_json::to_string_pretty(&tool["inputSchema"]).expect("schema serializes")
            ));
            lines.push(String::new());
        } else if !cmd.parameters.is_empty() {
            lines.push("**Parameters:**".to_string());
            lines.push(String::new());
            lines.push("| Name | Type | Required | Description |".to_string());
            lines.push("|------|------|----------|-------------|".to_string());
            for param in &cmd.parameters {
                let required = if param.required
                    && param.default.is_none()
                    && param
                        .schema
                        .as_ref()
                        .is_none_or(|schema| schema.default.is_none())
                {
                    "Yes"
                } else {
                    "No"
                };
                let type_str = format!("{:?}", param.param_type).to_lowercase();
                lines.push(format!(
                    "| {} | {} | {} | {} |",
                    table_cell(&param.name),
                    type_str,
                    required,
                    table_cell(&param.description)
                ));
            }
            lines.push(String::new());
        }

        lines.push("---".to_string());
        lines.push(String::new());
        lines.join("\n")
    }
}

#[async_trait]
impl CommandHandler for AfdDocsHandler {
    async fn execute(
        &self,
        input: serde_json::Value,
        context: CommandContext,
    ) -> CommandResult<serde_json::Value> {
        let input: DocsInput = serde_json::from_value(input).unwrap_or_default();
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
            let output = DocsOutput {
                markdown: String::new(),
                command_count: 0,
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

        let mut by_category: std::collections::HashMap<String, Vec<&Arc<CommandDefinition>>> =
            std::collections::HashMap::new();
        for cmd in &commands {
            let category = cmd
                .category
                .as_ref()
                .cloned()
                .unwrap_or_else(|| "General".to_string());
            by_category.entry(category).or_default().push(cmd);
        }

        let mut lines: Vec<String> = Vec::new();
        lines.push("# Command Documentation".to_string());
        lines.push(String::new());

        let mut categories: Vec<_> = by_category.keys().cloned().collect();
        categories.sort();

        for category in categories {
            let cmds = by_category.get(&category).unwrap();
            lines.push(format!("## {}", category));
            lines.push(String::new());

            let mut sorted_cmds: Vec<_> = cmds.iter().collect();
            sorted_cmds.sort_by(|a, b| a.name.cmp(&b.name));

            for cmd in sorted_cmds {
                lines.push(self.generate_command_docs(cmd, &context));
            }
        }

        let markdown = lines.join("\n");
        let command_count = commands.len();
        let output = DocsOutput {
            markdown,
            command_count,
        };

        let reasoning = if let Some(cmd_name) = input.command {
            format!("Generated documentation for \"{}\"", cmd_name)
        } else {
            format!("Generated documentation for {} commands", command_count)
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

/// Create `afd-docs` for `registry`, keeping it alive. To register it into
/// `registry` itself, use [`super::register_bootstrap_commands`].
pub fn create_afd_docs_command(registry: Arc<CommandRegistry>) -> CommandDefinition {
    command(AfdDocsHandler::new(registry))
}

pub(super) fn command(handler: AfdDocsHandler) -> CommandDefinition {
    CommandDefinition::new(
        "afd-docs",
        "Get detailed documentation for commands",
        vec![CommandParameter::optional_string(
            "command",
            "Specific command name, or omit for all",
        )],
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
        let cmd1 = CommandDefinition::new(
            "todo-create",
            "Create a new todo item",
            vec![
                CommandParameter::required_string("title", "The todo title"),
                CommandParameter::optional_string("description", "Optional description"),
            ],
            TestHandler,
        )
        .with_category("todo")
        .with_tags(vec!["todo".to_string(), "write".to_string()])
        .as_mutation();
        let cmd2 = CommandDefinition::new("todo-list", "List all todos", vec![], TestHandler)
            .with_category("todo")
            .with_tags(vec!["todo".to_string(), "read".to_string()]);
        registry.register(cmd1).unwrap();
        registry.register(cmd2).unwrap();
        Arc::new(registry)
    }

    #[tokio::test]
    async fn test_afd_docs_all() {
        let registry = create_test_registry();
        let handler = AfdDocsHandler::new(registry);
        let result = handler
            .execute(serde_json::json!({}), CommandContext::new())
            .await;
        assert!(result.success);
        let data = result.data.unwrap();
        let output: DocsOutput = serde_json::from_value(data).unwrap();
        assert_eq!(output.command_count, 2);
        assert!(output.markdown.contains("# Command Documentation"));
    }

    /// The same cases as the other ports: `afd-docs-table.test.ts`.
    #[tokio::test]
    async fn test_afd_docs_keeps_each_parameter_in_one_table_row() {
        let cases = [
            (
                "order",
                "Sort order",
                "| order | string | Yes | Sort order |",
            ),
            (
                "order",
                "Sort order: asc | desc",
                r"| order | string | Yes | Sort order: asc \| desc |",
            ),
            (
                "order",
                r"Split on \| or \\| or \d",
                r"| order | string | Yes | Split on \\\| or \\\\\| or \d |",
            ),
            (
                "order",
                "One\nTwo\r\nThree\rFour",
                "| order | string | Yes | One Two Three Four |",
            ),
            ("a|b", "Either", r"| a\|b | string | Yes | Either |"),
        ];
        for (name, description, expected) in cases {
            let registry = CommandRegistry::new();
            registry
                .register(CommandDefinition::new(
                    "todo-list",
                    "List todos",
                    vec![CommandParameter::required_string(name, description)],
                    TestHandler,
                ))
                .unwrap();
            let result = AfdDocsHandler::new(Arc::new(registry))
                .execute(serde_json::json!({}), CommandContext::new())
                .await;
            let output: DocsOutput = serde_json::from_value(result.data.unwrap()).unwrap();
            let (_, rows) = output
                .markdown
                .split_once("|------|------|----------|-------------|\n")
                .unwrap();
            assert_eq!(rows, format!("{expected}\n\n---\n"));
        }
    }

    #[tokio::test]
    async fn test_afd_docs_not_found() {
        let registry = create_test_registry();
        let handler = AfdDocsHandler::new(registry);
        let result = handler
            .execute(
                serde_json::json!({"command": "nonexistent"}),
                CommandContext::new(),
            )
            .await;
        assert!(result.success);
        let data = result.data.unwrap();
        let output: DocsOutput = serde_json::from_value(data).unwrap();
        assert_eq!(output.command_count, 0);
        assert!(output.markdown.is_empty());
    }
}
