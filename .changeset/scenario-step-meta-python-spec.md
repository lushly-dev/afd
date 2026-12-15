---
"afd-spec": patch
---

`spec/scenarios.json` now includes shared conformance vectors for step `meta` forwarding and `context.idempotencyKey`, `expect.metadata` assertions on success and failure, step references in `meta`, `expect`, `follow.expect` and `follow.retry`, `follow` retry rules, and invalid `meta` / `expect.metadata` parse cases (#3398). Both TypeScript and Python load and pass them.
