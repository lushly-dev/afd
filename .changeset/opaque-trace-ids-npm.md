---
"@lushly-dev/afd-core": patch
"@lushly-dev/afd-server": patch
"@lushly-dev/afd-client": patch
---

AFD-generated trace IDs are now opaque 128-bit cryptographic random values encoded as 32 lowercase hex digits (`spec/dispatch.md`, T1–T3), with no timestamps, invocation-kind prefixes or counters, and every `executeBatch` item and `executePipeline` / `DirectClient.pipe` step receives its own independent trace ID instead of `<batch>-<index>` or `<pipeline>-step-<i>` (#3297, #3406). A non-empty `traceId` a trusted `createContext` hook returns is now kept and stamped on the call, as Python and Rust already do (T3), instead of being ignored; a hook that copies a request header into it lets the client choose the trace ID.
