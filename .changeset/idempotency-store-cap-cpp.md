---
"afd-cpp": minor
---

### Added

- **A cap on the default idempotency store's live keys** ([#3199](https://github.com/lushly-dev/afd/issues/3199)): `InMemoryIdempotencyStoreOptions::max_entries` (unset by default). Once the store holds that many records that have not expired, `reserve` returns `IdempotencyReserveOutcome::store_failed(idempotency_store_full)`. The call fails before its handler with the retryable `INTERNAL_ERROR` of a failed reservation (`spec/idempotency.md` S12), and the keys the store already holds still answer their repeats.
