---
"@lushly-dev/specimen-cli": patch
---

Every command refuses an empty argument, as in `specimen baseline "$ID"` with `ID` unset. It was dropped, so a command whose argument is optional, such as `run`, `baseline`, `a11y`, `capture`, `coverage` or `pack`, acted on everything instead of one specimen or component (#5713).
