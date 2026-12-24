---
"@lushly-dev/afd-core": minor
"@lushly-dev/afd-server": minor
"@lushly-dev/afd-client": minor
"@lushly-dev/afd-cli": minor
---

Add opt-in atomic batch execution (`options.atomic: true`, CLI `afd batch --atomic`, `atomic-batch` 1.0 contract profile, and `afd-batch` schema support) per `spec/atomic-batch.md` (#276).

- Validates all entries up front before executing sequentially (effective concurrency 1 even if `parallelism` > 1).
- On first failure, rolls back completed mutating entries in reverse order via `undoCommand`/`undoArgs` as ordinary calls (never bypassing approval, confirmation, scope, exposure, `allow`, or context checks), skipping only entries explicitly marked read-only (`mutation: false`), stopping at the first failed or missing undo, and reporting optional `summary.atomic`, `summary.rolledBack`, and `summary.notRolledBack`.
- Preserves timed-out or cancelled forward entries' own errors (`BATCH_TIMEOUT`/`COMMAND_CANCELLED`) while noting that the failed entry may still have taken effect (`retryable: false`).
- Node servers (`createMcpServer` and `createMcpHandler`) support `options.atomic: true` by default across the execution engine, `afd-batch`, and `POST /batch`, advertising `"atomic-batch": { "version": "1.0" }` and `options.properties.atomic`. In-process `@lushly-dev/afd-server/direct` registries omit `atomic` from `afd-batch` and refuse `options.atomic: true` with `INVALID_BATCH_REQUEST` before any entry runs.
- `McpClient`, `BrowserMcpClient`, and `afd batch --atomic` check host support before sending `atomic: true` and refuse locally with `UNSUPPORTED_OPTION` on older hosts.
- Ordinary batches remain backwards-compatible, including unknown batch options and identical result shapes.
