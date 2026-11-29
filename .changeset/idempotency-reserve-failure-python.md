---
"afd-python": patch
---

### Changed

- **A keyed call whose key the idempotency store could not reserve now fails with a retryable `INTERNAL_ERROR`** (`spec/idempotency.md`, S12, [#3063](https://github.com/lushly-dev/afd/issues/3063)), with `recovery: retry` (1000 ms), `details.meta` and a suggestion that nothing ran and the key is not held, so the call may be repeated with the same key. A store whose `reserve` raised used to fail the call as a raising handler does. The store's exception is logged on the `afd.server` logger, and `afd.server.idempotency_step.store_failed_error()` builds the answer.
- **A store whose `reserve` reports the key held without its record gets `OUTCOME_UNKNOWN`** instead of failing the call with a `TypeError` as a raising handler does: something may hold the key, so it is not a store failure (S12).
