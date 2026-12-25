---
"afd-python": patch
---

### Fixed

- **Retry advice after a keyed rollback** ([`spec/atomic-batch.md`](https://github.com/lushly-dev/afd/blob/main/spec/atomic-batch.md), A13, [#5692](https://github.com/lushly-dev/afd/issues/5692)): when an atomic batch carries an idempotency key and its rollback started an undo call, its error is no longer `retryable`, and its suggestion says to send the batch again with a new key. After a partial rollback, the message also names the entries to reconcile first. When the entry that failed may still have taken effect (a `TIMEOUT`, for example), the suggestion first says to check that. A repeat under the old key could report success for entries that were undone. The same batch without a key is unchanged.
