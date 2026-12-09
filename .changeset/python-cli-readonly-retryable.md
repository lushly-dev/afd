---
"afd-python": patch
---

### Changed

- **`afd call` reports a lost read-only call as a retryable failure (exit 1)** when `AFD_FORMAT` is set (#4561): after a lost transport answer, the CLI lists tools and, if the tool is positively marked read-only (`_meta.mutation: false` or `annotations.readOnlyHint: true` with no contradicting marker), reports the underlying transport error with `retryable: true` instead of `OUTCOME_UNKNOWN` (exit 4), matching the TypeScript CLI. Non-read-only tools, server-returned `OUTCOME_UNKNOWN` results, and lost calls where tools cannot be listed stay `OUTCOME_UNKNOWN`.
