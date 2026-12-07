---
"lushly-botcore": patch
---

### Fixed

- **Gate outcome** keeps a review over 500 findings whole: a review line is bounded by its size in the record (2 MiB) instead of a count of findings, so a review carried in part comments is no longer stored as `unreadable`/`too-large` with its dispositions lost (#4511).
