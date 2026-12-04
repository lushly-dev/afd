---
"@lushly-dev/afd-server": minor
---

**Tool metadata names scopes qualified under a scope qualifier** ([`spec/authorization.md`](https://github.com/lushly-dev/afd/blob/main/spec/authorization.md#tool-metadata), M6 "Tool metadata"; [#3995](https://github.com/lushly-dev/afd/issues/3995)). With `auth.scopeQualifier` configured (or taken from the verifier), `tools/list` `_meta.scopes`, each grouped action's `scopes` in `_meta.actions`, and `afd-detail`'s `scopes` prefix each declared scope with the qualifier, so a client that builds its token request from `_meta.scopes` asks for exactly what the 403 and `INSUFFICIENT_SCOPE` name. The declaration and every scope decision stay bare. `ToolsListOptions` gains `scopeQualifier`, `executeDetail` takes it as a last argument, and `ToolRouterDeps` gains `scopeQualifier`. Without a qualifier nothing changes.
