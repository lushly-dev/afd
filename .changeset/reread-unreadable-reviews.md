---
"lushly-botcore": patch
---

### Fixed

- **`gate-outcome-collect`** (`reviews` source) now re-reads older `unreadable` review lines whose reason a newer reader can resolve (`finding`, `header`, `parts-unread`, `parts-failed`), revisiting pull requests past the listing window and writing a `REVIEW_RULES = 2` line so resolved reviews win in `Record` (#4715). Every machine sharing a gate-outcome record should upgrade to this release together so an older collector does not mark a re-read line as edited.
