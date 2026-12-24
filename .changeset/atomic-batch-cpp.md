---
"afd-cpp": minor
---

### Added

- **Opt-in atomic batch execution (`BatchOptions::atomic`)** ([`spec/atomic-batch.md`](https://github.com/lushly-dev/afd/blob/main/spec/atomic-batch.md), [#276](https://github.com/lushly-dev/afd/issues/276)): up-front validation, sequential execution (effective concurrency 1 even if `parallelism` > 1), reverse-order `undoCommand`/`undoArgs` rollback as ordinary calls (enforcing approvals, confirmations, exposure, `allow`, and context), read-only (`mutation == false`) skipping, stop-on-first-undo-failure reporting via optional `BatchSummary.atomic`, `rolled_back`, and `not_rolled_back` (all new struct members appended last for compatibility), and `<key>:undo:<j>` derived idempotency keys.
- **Contract and schema advertisement**: `afd::cpp_supported_profiles` and `afd::mcp::StdioServer` advertise `"atomic-batch": { "version": "1.0" }` and `options.properties.atomic` on `afd-batch`.
