---
"@lushly-dev/afd-core": patch
---

`MemoryJournalSink`, `FileJournalSink`, and `IndexedDbJournalSink` now assign consecutive `seq` numbers even when a previously returned `JournalEntry` is passed to `append()`, instead of letting the spread record overwrite `seq`. `IndexedDbJournalSink` (and `FileJournalSink`) also release settled entries from their internal append-tracking promises while still making `read()` wait for pending writes, including after a rejected append (#6800).
