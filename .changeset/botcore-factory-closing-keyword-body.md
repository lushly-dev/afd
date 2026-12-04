---
"lushly-botcore": patch
---

### Fixed

- **`lane-enqueue` refuses a pull request body whose prose holds a closing keyword** (#4034). The gateway's `pr-open` writes `Closes #<n>` from the entry's issues and refuses any other closing keyword (`CLOSING_KEYWORD_IN_BODY`), so a body opening with `Closes #551. The deploy ...` passed `lane-enqueue` and a whole validation run, then was ejected as an excused `pr-failed`. `lane-enqueue` and `lane-handoff` now refuse it as `BODY_INVALID`, naming the keyword, and the lane ejects it as `body-invalid` before the push, with or without a configured `body_check`. A standalone `Closes #<n>` line for one of the cell's issues is still accepted.
