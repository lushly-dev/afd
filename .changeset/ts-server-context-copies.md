---
"@lushly-dev/afd-core": patch
"@lushly-dev/afd-client": patch
"@lushly-dev/afd-server": patch
---

Reduce per-call context copies and host-state allocations in `DirectClient.call`, `createDirectRegistry`, MCP server admission, task context creation, and `withContextDefaults`: `DirectClient.call` and `DirectRegistry.execute` now make fewer copies per call (one on the common path, two when stripping call-only keys, `approval`, or snapshotting for `onApprovalNeeded`, while MCP lane `channels` callbacks still bind per channel), host-state updates are batched into a single frozen update (reusing an immutable token for `{ contextState: null }`), stripping call-only keys avoids V8 dictionary-mode `delete` transitions, and `withContextDefaults` copies actor fields directly without allocating `Object.entries` (#5979).
