---
"afd-python": patch
---

### Security

- **Opaque random trace IDs across MCP, `DirectClient`, batch, pipeline and auto-trace-id middleware** ([`spec/dispatch.md`](https://github.com/lushly-dev/afd/blob/main/spec/dispatch.md#trace-ids), T1–T3, [#3297](https://github.com/lushly-dev/afd/issues/3297), [#3406](https://github.com/lushly-dev/afd/issues/3406)): generated trace IDs are now 128-bit cryptographic random 32-hex strings (`secrets.token_bytes(16)`) with no timestamps or prefixes, and each `execute_batch` item and `execute_pipeline` step receives its own independent trace ID instead of `<batch>-<index>` or a shared pipeline trace ID.
