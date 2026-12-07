---
'@lushly-dev/violet-core': minor
'@lushly-dev/violet-afd': patch
---

Three Violet fixes:

- **Injected clock ([#4228](https://github.com/lushly-dev/afd/issues/4228)).** `analyzeHealth(scope, input, clock?)` takes an `AnalysisClock` (which `TrendsClock` now names), so a deprecation's `daysLeft` counts from the host's clock; `violet-analyze-health` passes `CommandContext.now`, and `violet-audit-list` counts relative `since`/`until` spans (`30d`) from it, the clock audit events are stamped with.
- **Getter-defined contexts ([#4459](https://github.com/lushly-dev/afd/issues/4459)).** A node-bound registry call and `violet-import-tree` no longer copy the command context with a spread, which dropped a `db` or `now` a host defines as a class getter or method; an internal `deriveContext` reads each field from the host's context. `withResolutionCache`, `analyzeHealth` and `analyzeChangeImpact` keep a getter-defined `db` too.
- **Tree import leaves nothing behind ([#4525](https://github.com/lushly-dev/afd/issues/4525)).** `violet-import-tree` now refuses before writing any node a file name that leaves no node id (`VALIDATION_ERROR`), a value that does not fit the type the node resolves its token with (the last include's under `includePolicy: "override"`; otherwise the inherited type, then the first include's), including a child's or includer's value held to the types its parent or include is left with (`INVALID_TOKEN_VALUE`), and a node whose includes would pass the inheritance depth limit (`CIRCULAR_REFERENCE`); each used to fail after earlier files' nodes were made.
