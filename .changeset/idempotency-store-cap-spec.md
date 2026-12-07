---
"afd-spec": patch
---

A host may cap the default idempotency store's live records (`maxEntries`, [#3199](https://github.com/lushly-dev/afd/issues/3199)). [`spec/idempotency.md`](https://github.com/lushly-dev/afd/blob/main/spec/idempotency.md) S12 says a full store refuses a new key, with the text `the idempotency store is full`, the way a store that cannot make a reservation does, and goes on answering the keys it holds. An expired record does not count against the cap. A new `step` case in [`spec/vectors/idempotency.json`](https://github.com/lushly-dev/afd/blob/main/spec/vectors/idempotency.json) pins it with `storeMaxEntries` and `storeFullReported`, and all four languages answer it.
