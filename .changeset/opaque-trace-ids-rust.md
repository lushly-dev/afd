---
"afd-rust": patch
---

### Security

- **Opaque, independent trace IDs** ([`spec/dispatch.md`](https://github.com/lushly-dev/afd/blob/main/spec/dispatch.md#trace-ids), T1–T3; [#3297](https://github.com/lushly-dev/afd/issues/3297), [#3406](https://github.com/lushly-dev/afd/issues/3406)): every trace ID AFD generates (the MCP router's and task runtime's, each `execute_batch` item's, each `execute_pipeline` step's and `create_auto_trace_id_middleware`'s) is 128 bits from the operating system's random source written as 32 lowercase hex digits, with no clock, per-process call counter, prefix or index. Batch items and pipeline steps no longer derive `<batch>-<index>` or `<pipeline>-step-<i>`, so a trace ID that reaches another caller says nothing of the calls or items around it. When the random source fails, the call fails with `COMMAND_EXECUTION_ERROR` rather than taking a guessable ID (T1); on bare `wasm32-unknown-unknown` without the `wasm` feature, which has no source, the trace ID is left unset. `TraceIdOptions::random` is now ignored: the auto trace-id middleware never draws IDs from a seeded source.
