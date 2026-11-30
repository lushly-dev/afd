---
"afd-spec": patch
---

`spec/scenarios.md` now specifies a step's `meta`, the `_meta` values its call carries, and `expect.metadata`, assertions on the result's `metadata`, so a job can send a keyed call twice and check the replay (#3198). An MCP executor sends `meta` as the request's `_meta`. An in-process executor gives it to the handler and delivers `dev.afd/idempotencyKey` as the context's key. A follow-up that repeats the refused call unchanged sends it again. A transport that cannot send `_meta` refuses the step. TypeScript implements these rules; Python follows in #3398.
