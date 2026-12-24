---
"afd-rust": minor
---

### Added

- **Opt-in atomic batch execution (`BatchOptions::with_atomic(true)`)** ([`spec/atomic-batch.md`](https://github.com/lushly-dev/afd/blob/main/spec/atomic-batch.md), [#276](https://github.com/lushly-dev/afd/issues/276)): up-front validation, sequential execution (effective concurrency 1 even if `parallelism` > 1), reverse-order `undoCommand`/`undoArgs` rollback as ordinary calls (enforcing static `scopes`, confirmations, approvals, exposure, and context), read-only (`mutation == Some(false)`) skipping, stop-on-first-undo-failure reporting via optional `BatchSummary.atomic`, `rolled_back`, and `not_rolled_back`, and `<key>:undo:<j>` derived idempotency keys.
- **Contract and schema advertisement**: `RUST_SUPPORTED_PROFILES` and `McpServer` advertise `"atomic-batch": { "version": "1.0" }` and `options.properties.atomic` on `afd-batch`.
