---
"@lushly-dev/afd-core": patch
---

When an atomic batch carries an idempotency key and its rollback started an undo call, its error is no longer `retryable`, and its suggestion says to send the batch again with a new key. After a partial rollback, the message also names the entries to reconcile first. When the entry that failed may still have taken effect (a `TIMEOUT`, for example), the suggestion first says to check that. A repeat under the old key could report success for entries that were undone. The same batch without a key is unchanged (`spec/atomic-batch.md` A13, #5692).
