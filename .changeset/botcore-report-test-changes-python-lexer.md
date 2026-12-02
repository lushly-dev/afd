---
"lushly-botcore": patch
---

### Fixed

- `gate-discipline` `report-test-changes-proof.mjs` scans Python comments and string literals lexically so a `#` inside a one-line triple-quoted docstring no longer hides subsequent test declarations (#3866).
