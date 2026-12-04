---
"afd-python": minor
---

### Changed

- **Tool metadata names scopes qualified under a scope qualifier** (`spec/authorization.md`, M6 "Tool metadata"; [#3995](https://github.com/lushly-dev/afd/issues/3995)). On a server whose `McpAuthOptions` has a `scope_qualifier` (or takes the verifier's), `tools/list` `_meta.scopes` (each grouped action's too), `afd-detail`'s `scopes` and `afd-help`'s `scopes` prefix each declared scope with it, as the 403 and `INSUFFICIENT_SCOPE` name them. The declaration and every scope decision stay bare. `command_to_mcp_tool` takes a keyword `scope_qualifier`, and `afd.core.command_tools.qualified_scopes(scopes, scope_qualifier)` gives scopes as tool metadata names them. Without a qualifier nothing changes.
