---
"@lushly-dev/afd-core": minor
"@lushly-dev/afd-server": minor
---

**An atomic batch no longer undoes what another call applied** ([`spec/atomic-batch.md`](https://github.com/lushly-dev/afd/blob/main/spec/atomic-batch.md), A8 and A14, [#5938](https://github.com/lushly-dev/afd/issues/5938)). When a batch with an idempotency key reaches an entry of a `keyed` command that another call is still running, it now stops without undoing anything. Before, it undid the earlier entries, which the other call could be counting on. The error is `IDEMPOTENCY_IN_PROGRESS`, and its message names the entries still in effect. It is `retryable` only when the same batch can safely be sent again under the same key. Otherwise it says to wait, check which entries are in effect and send only the missing ones with a new key.

  On a host with the idempotency step, a rollback also stops at an entry that the step replayed, because an earlier call applied it. That entry and the ones before it are listed in `summary.notRolledBack`, also when the caller's own earlier attempt applied them. When a batch with a key leaves entries in place and started no undo, or reached a replayed entry, its suggestion now says to send only the missing entries with a new key. A batch without a key is unchanged.

  `ExecutorOptions` gains the optional `idempotencyOf`, and `AtomicBatchReservation` the optional `held`. An executor given no `idempotencyOf` rolls back as before when an entry is still running elsewhere.
