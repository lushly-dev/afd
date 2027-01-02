---
"@lushly-dev/specimen": patch
---

`recordEvents` now deduplicates per dispatch by recording only at the outermost observed capture listener on `event.composedPath()` for that event type instead of retaining seen `Event` objects for the lifetime of the recorder, so dispatching the same `Event` object in multiple steps, synchronously back-to-back, or after `initEvent()` records each dispatch once while still deduplicating across multiple capture listeners for a single dispatch (#6770).
