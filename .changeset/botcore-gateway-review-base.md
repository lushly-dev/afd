---
"lushly-botcore": minor
---

### Added

- **The factory gateway keeps the base a review covered** (#4456). `review-record` takes an optional `base`, the full SHA the reviewed diff began at, keeps it on the record and returns it from `review-record` and `review-get`, so a reader that selects required review lanes from `git diff <base> <head>` need not trust a base its caller hands it. A record without a base stays valid, and a base equal to the head is refused (`VALIDATION_ERROR`).
