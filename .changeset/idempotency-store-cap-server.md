---
"@lushly-dev/afd-server": minor
---

Cap the default idempotency store's live keys ([#3199](https://github.com/lushly-dev/afd/issues/3199)). `InMemoryIdempotencyStore` takes `maxEntries` (none by default). Once the store holds that many records that have not expired, `reserve` refuses a new key by throwing an `Error` whose message is `IDEMPOTENCY_STORE_FULL` (`the idempotency store is full`). The call fails before its handler with the retryable `INTERNAL_ERROR` of a failed reservation (`spec/idempotency.md` S12), and the keys the store already holds still answer their repeats.
