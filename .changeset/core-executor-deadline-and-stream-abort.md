---
"@lushly-dev/afd-core": patch
---

Enforce elapsed-time deadlines in `executeBatch`, `executePipeline`, and `executeStream` even when a handler resolves before the timer callback fires, abort the command signal on expiry, race pending stream handlers against caller cancellation, report cancellation/timeout before translating thrown handler errors to `STREAM_ERROR`, and check for cancellation or timeout after the final data chunk before emitting `complete` (#6797).
