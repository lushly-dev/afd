//! Structured results (`spec/command-metadata.md`, "Structured results").
//!
//! Every tool result carries the whole result as `structuredContent` (built by the router's
//! `tool_result`), and under the individual strategy a command that declares `returns`
//! advertises a top-level `outputSchema` describing the `CommandResult` envelope with `data`
//! typed by `returns`, as TypeScript does. MCP clients validate
//! `structuredContent` against `outputSchema`, so
//! [`McpServer::with_advertise_output_schema`](super::McpServer::with_advertise_output_schema)
//! can switch the advertising off.

use serde_json::Value;

use crate::{command_result_output_schema, CommandDefinition};

/// The top-level `outputSchema` of `command`'s tool, when it declares `returns`.
pub(crate) fn output_schema(command: &CommandDefinition) -> Option<Value> {
    let schema = serde_json::to_value(command.returns.as_ref()?).ok()?;
    Some(command_result_output_schema(&schema))
}
