---
"@lushly-dev/afd-core": patch
---

`FileJournalSink` keeps its journal readable after a write that failed part-way, for example on a full disk. The next append of the same sink used to write onto the partial line, which made the whole file unreadable. It now reads the file again and removes that line first (#5710).
