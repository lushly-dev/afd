---
"afd-python": minor
---

### Added

- **A cap on the default idempotency store's live keys** ([#3199](https://github.com/lushly-dev/afd/issues/3199)): `InMemoryIdempotencyStore(max_entries=...)` (none by default). Once the store holds that many records that have not expired, `reserve` raises `IdempotencyStoreFullError` (`IDEMPOTENCY_STORE_FULL`). The call fails before its handler with the retryable `INTERNAL_ERROR` of a failed reservation (`spec/idempotency.md` S12), and the keys the store already holds still answer their repeats.
