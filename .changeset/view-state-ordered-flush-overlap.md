---
"@lushly-dev/afd-view-state": patch
---

`DebouncedPersistence.flush()` on `orderedWrites` adapters now tracks in-flight ordered batches and queued IDs so every flush waits for all covered writes (including earlier failed records and superseded same-ID batches) and reports remaining failures without delaying ordered batch dispatch on page exit (#6809).
