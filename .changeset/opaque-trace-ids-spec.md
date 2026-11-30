---
"afd-spec": patch
---

`spec/dispatch.md` ("Trace ids", rules T1–T4) and `spec/vectors/dispatch.json` (`traceId` section) specify that AFD-generated trace IDs are opaque 128-bit cryptographic random 32-character lowercase hex strings (non-zero, W3C Trace Context `trace-id` form) with no process counter, timestamp, invocation-kind prefix or positional index, and that each `afd-batch` item and `afd-pipe` step receives its own independent trace ID (#3297, #3406).
