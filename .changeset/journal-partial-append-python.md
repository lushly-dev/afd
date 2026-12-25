---
"afd-python": patch
---

### Fixed

- **`FileJournalSink`** keeps its journal readable after a write that failed part-way, for example on a full disk (#5710). The next append of the same sink used to write onto the partial line, which made the whole file unreadable. It now reads the file again and removes that line first. A first append that fails also no longer loses the newline an unterminated last entry needs.
