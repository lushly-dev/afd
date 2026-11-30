---
"lushly-botcore": patch
---

### Fixed

- **`botcore-factory` (`lane_merge.py`, `GhGitHub.rerun_check`):** re-run a repair pull request's cancelled required check once (along with any other cancelled `pull_request` workflow runs on the pushed head, re-run before the required check) when the lane edited the open pull request's body before pushing, instead of pausing the lane on an `edited`/`synchronize` cancellation race (#3292).
