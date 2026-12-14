---
"afd-python": minor
---

### Breaking changes

- **`tool_strategy` now defaults to `"individual"`** in `create_server` and `ServerConfig` ([#2632](https://github.com/lushly-dev/afd/issues/2632), [`spec/tool-strategies.md`](https://github.com/lushly-dev/afd/blob/main/spec/tool-strategies.md#choosing-a-strategy)), as in every language. It was `"grouped"`. A server that sets none now lists one tool per command after the five meta-tools. To keep the grouped list, pass `tool_strategy="grouped"` (its list is unchanged); for clients without tool search, pass `tool_strategy="lazy"`. A grouped tool name still routes under every strategy when no command has that name, so calls written for the grouped list keep working; only the list changes, except that an exposed command whose name is also a group's name now answers to that name, whatever its own group (call the action by its full name, or set `tool_strategy="grouped"`). Measurements: [`tool-strategy-default-measurements.md`](https://github.com/lushly-dev/afd/blob/main/docs/features/complete/mcp-client-features/tool-strategy-default-measurements.md).
