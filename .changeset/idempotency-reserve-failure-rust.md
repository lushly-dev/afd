---
"afd-rust": minor
---

### Added

- **`IdempotencyOptions::with_on_error`** takes a hook (`impl Fn(&str) + Send + Sync + 'static`, as `JournalRecorder::with_on_error` does) that receives the idempotency store's own `Err` text: a failure to reserve a key, and a failure to settle or release one, which the step used to drop. A hook that panics is ignored (`spec/idempotency.md`, S12, [#3063](https://github.com/lushly-dev/afd/issues/3063)). The text never reaches the caller.

### Changed

- **The idempotency step's answer to a store whose `reserve` returns `Err` carries `recovery: retry` (1000 ms)** and says that nothing ran and the key is not held, so the call may be repeated with the same key (`spec/idempotency.md`, S12, [#3063](https://github.com/lushly-dev/afd/issues/3063)). It was already a retryable `INTERNAL_ERROR` with `details.meta`; the four languages now answer alike.
