---
"afd-cpp": minor
---

### Fixed

- **A rolled-back key is spent** ([`spec/atomic-batch.md`](https://github.com/lushly-dev/afd/blob/main/spec/atomic-batch.md), A13, [#5692](https://github.com/lushly-dev/afd/issues/5692)): when an atomic batch carries an idempotency key and its rollback started an undo call, its error is no longer `retryable`, and its suggestion says to send the batch again with a new key. After a partial rollback, the message also names the entries to reconcile first. When the entry that failed may still have taken effect (a `TIMEOUT`, for example), the suggestion first says to check that. A repeat under the old key could report success for entries that were undone, or undo an entry twice. The same batch without a key is unchanged.

  A host with the idempotency step now also refuses a repeat of such a batch under the same key, before any entry or undo runs, with `IDEMPOTENCY_KEY_REUSED` and `details.reason: "rolled-back"`. While the first batch still runs, a repeat gets `IDEMPOTENCY_IN_PROGRESS`, and `OUTCOME_UNKNOWN` when that batch never settled its key (the host crashed, for example). Such a batch can no longer be resumed under its key. A repeat after a success still replays, and a batch that failed or was cancelled with no undo started still resumes. The refusal reaches only the caller that sent the first batch. Where middleware changes the actor or credentials that the call's context named, a repeat is not refused. `ExecutorOptions` gains `reserve_batch`, appended last, and `AtomicBatchReservation` is new.
