---
"afd-spec": patch
---

Atomic batches gain rule A13 ([`spec/atomic-batch.md`](./atomic-batch.md), [#5692](https://github.com/lushly-dev/afd/issues/5692)): when a request carries an idempotency key and any undo call was started, the batch's error sets `retryable: false` and its suggestion says to use a new key, and after a partial rollback its message names the entries to reconcile first. When the entry that failed may still have taken effect, the suggestion first says to check that. A7 says when an undo call counts as started. [`vectors/atomic-batch.json`](./vectors/atomic-batch.json) adds `sequences`, whose calls run in order on one host, for a repeat after a full rollback, a partial rollback, a success and a failure with no undo, for a new key after a rollback, and for another batch under a spent key.

A host with the idempotency step guards the key under `<key>:atomic`: it refuses a repeat with `IDEMPOTENCY_KEY_REUSED` and `details.reason: "rolled-back"` once an undo was started, with `IDEMPOTENCY_IN_PROGRESS` while the first batch runs, and with `OUTCOME_UNKNOWN` when that batch never settled. A2, A12, and S6, S10 and the errors table of [`idempotency.md`](./idempotency.md) follow, as do [`recovery.md`](./recovery.md) and [`error-codes.md`](./error-codes.md).
