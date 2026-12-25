---
"afd-spec": patch
---

Atomic batches gain rule A14 ([`spec/atomic-batch.md`](./atomic-batch.md), [#5938](https://github.com/lushly-dev/afd/issues/5938)): when a request carries an idempotency key and an entry of a `keyed` command fails with `IDEMPOTENCY_IN_PROGRESS`, because another call is still running it, the host starts no undo. The batch's error keeps that code and names the entries still in effect. It is retryable under the same key only when a repeat is safe, and otherwise says to wait, then send only the missing entries with a new key.

A8 also stops a rollback at an entry that the idempotency step replayed, whether or not it has an undo, because the batch did not apply it. A13 says what the error advises when entries stay in place. [`vectors/atomic-batch.json`](./vectors/atomic-batch.json) adds `sequences` for these rules, and a call may carry `during`, the calls sent while it is still running. [`idempotency.md`](./idempotency.md), [`recovery.md`](./recovery.md) and [`error-codes.md`](./error-codes.md) follow.
