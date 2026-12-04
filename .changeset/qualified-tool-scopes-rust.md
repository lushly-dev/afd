---
"afd-rust": minor
---

### Changed

- **Tool metadata names scopes qualified under a scope qualifier** (`server-auth` feature; `spec/authorization.md`, M6 "Tool metadata"; [#3995](https://github.com/lushly-dev/afd/issues/3995)). On a server whose `Authorization` metadata has a scope qualifier (`ProtectedResource::with_scope_qualifier`, or the verifier's), `tools/list` `_meta.scopes` (individual, hybrid and each grouped action's) and `afd-detail`'s `scopes` prefix each declared scope with it, as the 403 and `INSUFFICIENT_SCOPE` name them; a definition given through `McpServer::with_tools` gets the qualified scopes beside its other `_meta` entries. `CommandDefinition::scopes` and every scope decision stay bare. Without a qualifier nothing changes. `tests/authorization_cases.rs` loads the new `toolMetadata` section (220 cases).
