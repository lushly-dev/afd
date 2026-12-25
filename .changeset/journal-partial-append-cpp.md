---
"afd-cpp": patch
---

### Fixed

- **`FileJournalSink`** keeps its journal readable after a write that failed part-way, for example on a full disk (#5710). The next append of the same sink used to write onto the partial line, which made the whole file unreadable. It now loads the file again and removes that line first.
- **`FileJournalSink`** reports a journal file that it could read only in part. It used to take the cut last line for a partial append, and the next append removed the rest of the file.
