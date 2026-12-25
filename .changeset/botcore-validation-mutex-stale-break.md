---
"lushly-botcore": patch
---

### Fixed

- **`botcore-factory`** no longer lets two processes hold the shared host validation mutex when both clear one left by a dead process. A stale mutex, and a stale `.break` guard, is now rewritten in place under a kernel lock instead of being moved or deleted by name (#5857).
