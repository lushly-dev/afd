---
"lushly-botcore": patch
---

### Fixed

- The factory now counts a completed cell against its seat limit until independent recovery and write protection confirmations match the committed hold. Retrying finalization cannot announce the same opening twice.
