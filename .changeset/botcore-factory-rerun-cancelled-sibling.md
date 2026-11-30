---
"lushly-botcore": patch
---

### Fixed

- Re-run cancelled sibling workflows and the required check once when a repair PR's pre-push body edit cancels a sibling workflow and causes `ci-ok` to conclude `failure` (#3501).
