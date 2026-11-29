---
"afd-spec": patch
---

Servers advertise the core contract version and their active profiles in `_meta["dev.afd/contract"]` on both `server/discover` (MCP 2026-07-28) and `initialize` (MCP 2025), pinned by `spec/tool-strategies.md`, `spec/vectors/contract-advertisement.json`, and two handshake cases in `spec/protocol-conformance.json` (#1927).

The `http` and `streaming` profiles are now specified in full with shared vectors in `spec/http.md`, `spec/http.json`, `spec/streaming.md`, and `spec/vectors/streaming.json` (#2905).

`spec/recovery.md` and the shared vectors (`dispatch.json`, `validation.json`, `output-budgets.json`, and `idempotency.json`) specify structured `error.recovery` on the remaining engine errors (`VALIDATION_ERROR`, `OUTPUT_BUDGET_EXCEEDED`, `TIMEOUT`, `BATCH_TIMEOUT`, `PIPELINE_TIMEOUT`, `STREAM_TIMEOUT`, `STREAM_ERROR`, `STREAM_ENDED_UNEXPECTEDLY`, `INSUFFICIENT_SCOPE`, `UNAUTHORIZED`, and `TASK_TOKEN_EXPIRED`) and explicitly mark `INVALID_BATCH_REQUEST` as carrying none (#2612). Python's `on_command` / `on_error` hook gap has been cleared from `spec/vectors/dispatch.json` (#2788).

`spec/scenarios.md` and `spec/scenarios.json` specify the scenario evaluator's partial list matchers (`containsMatch`, `containsAll`, `notContainsMatch`, `every`, `minLength`, `maxLength`), Unicode code-point string lengths, unified array path lookup, and step-level `actor` and `scope` overrides (#2096).
