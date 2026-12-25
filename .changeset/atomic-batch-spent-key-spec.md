---
"afd-spec": patch
---

Atomic batches gain rule A13 ([`spec/atomic-batch.md`](./atomic-batch.md), [#5692](https://github.com/lushly-dev/afd/issues/5692)): when a request carries an idempotency key and any undo call was started, the batch's error sets `retryable: false` and its suggestion says to use a new key, and after a partial rollback its message names the entries to reconcile first. When the entry that failed may still have taken effect, the suggestion first says to check that. A7 says when an undo call counts as started. [`vectors/atomic-batch.json`](./vectors/atomic-batch.json) adds `sequences`, whose calls run in order on one host, with the first call of `repeat-after-full-rollback-is-refused`. Hosts do not refuse the repeat yet.
