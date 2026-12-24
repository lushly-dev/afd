---
"afd-python": minor
---

### Added

- **Opt-in atomic batch execution (`options.atomic=True`, `afd batch --atomic`)** ([`spec/atomic-batch.md`](https://github.com/lushly-dev/afd/blob/main/spec/atomic-batch.md), [#276](https://github.com/lushly-dev/afd/issues/276)): validates every entry up front, runs sequentially (effective concurrency 1 even if `parallelism` > 1), and rolls back completed mutating entries in reverse order via `undoCommand`/`undoArgs` as ordinary calls (passing approvals, confirmations, scopes, exposure, and context checks), skipping only entries marked `mutation=False`, stopping at the first failed or missing undo, and populating optional `BatchSummary.atomic`, `rolled_back`, and `not_rolled_back`.
- **Host support advertisement and pre-flight check**: `create_server` advertises `"atomic-batch": { "version": "1.0" }` in `_meta["dev.afd/contract"].profiles` and `options.properties.atomic` on `afd-batch`. `McpClient.batch()`, `McpClient.call()`/`call_tool()`, and `afd batch --atomic` refuse locally with `UNSUPPORTED_OPTION` against older hosts lacking both signals.
