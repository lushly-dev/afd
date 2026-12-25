---
"@lushly-dev/afd-core": patch
---

Format trace IDs in `tryCreateTraceId()` from a precomputed 256-entry lowercase hex lookup table instead of per-byte `Array.from`/`toString(16)`/`padStart` string allocations, and slice `createDispatchId()`'s 24-character base64 output directly instead of running a trailing `=+` regex (#5980).
