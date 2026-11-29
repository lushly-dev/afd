---
"afd-spec": patch
---

The idempotency store's contract (`spec/idempotency.md`, S12) names the answer to a store that cannot reserve a key: the call fails before its handler with `INTERNAL_ERROR`, `retryable: true`, `recovery: { "kind": "retry", "afterMs": 1000 }` and `details.meta`, and the suggestion says that nothing ran and the key is not held, so the call may be repeated with the same key. A store that reports the key held without its record gets `OUTCOME_UNKNOWN`. `spec/error-codes.md`'s `INTERNAL_ERROR` row names it, and `vectors/idempotency.json` pins it with a new `reserveFails` call flag. No new code, so the version stays.
