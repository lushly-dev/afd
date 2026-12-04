---
"@lushly-dev/afd-core": minor
---

`commandToolMeta(command, outputSchema, scopeQualifier)` takes an optional scope qualifier and prefixes each of `scopes` with it, as a server with a `scopeQualifier` publishes them ([`spec/authorization.md`](https://github.com/lushly-dev/afd/blob/main/spec/authorization.md#tool-metadata), M6 "Tool metadata"; [#3995](https://github.com/lushly-dev/afd/issues/3995)). Without one the output is unchanged.
