---
"afd-rust": minor
---

### Changed

- **`ToolStrategy::default()` is now `ToolStrategy::Individual`** ([#2632](https://github.com/lushly-dev/afd/issues/2632), [`spec/tool-strategies.md`](https://github.com/lushly-dev/afd/blob/main/spec/tool-strategies.md#choosing-a-strategy)), as in every language. It was `Grouped`. An `McpServer` built without `with_tool_strategy` now lists one tool per command after the five meta-tools. To keep the grouped list, call `with_tool_strategy(ToolStrategy::Grouped)` (its list is unchanged); for clients without tool search, use `ToolStrategy::Lazy`. A grouped tool name still routes under every strategy when no command has that name, so calls written for the grouped list keep working; only the list changes, except that an exposed command whose name is also a group's name now answers to that name, whatever its own group (call the action by its full name, or set `with_tool_strategy(ToolStrategy::Grouped)`). Measurements: [`tool-strategy-default-measurements.md`](https://github.com/lushly-dev/afd/blob/main/docs/features/complete/mcp-client-features/tool-strategy-default-measurements.md).
