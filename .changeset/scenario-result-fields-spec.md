---
"afd-spec": patch
---

`spec/scenarios.md` and `spec/scenarios.json` now specify and pin conformance vectors for `expect.warnings`, `expect.alternatives`, `expect.sources`, and `expect.error.details` across step expectations, `follow.expect`, and `follow.retry` (including step references, missing-vs-null semantics, and invalid YAML/matcher cases, #5257). Both TypeScript and Python load and pass them.
