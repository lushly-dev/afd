---
"lushly-botcore": patch
---

### Changed

- **`report-test-changes.mjs --prove-added`** (gate-discipline skill) shows a proof engine's own reason for a case that did not run, from the optional `skippedWhy` in its result, so an engine can name the command to run instead (#6408).
