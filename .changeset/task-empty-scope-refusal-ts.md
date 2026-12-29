---
"@lushly-dev/afd-server": patch
---

Clarify the `INSUFFICIENT_SCOPE` message and suggestion when a gated task-creating call is refused with no named missing scopes (for example when a `ScopeResolver` returns `'defer'` or `{ missing: [] }`), pointing callers to check the input and noting that calling without a task may report the exact reason (#6374).
