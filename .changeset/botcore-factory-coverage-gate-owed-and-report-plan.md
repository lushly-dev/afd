---
"lushly-botcore": patch
---

### Fixed

- **`botcore-factory` (`lane_merge`)**: a lane with no `coverage` command configured now keeps merging after a gate-file merge instead of blocking indefinitely, and a lane already stuck that way recovers automatically on its next unpaused step (#5961).
- **`botcore-factory` (`state`, `report`)**: `lane-report` and `summarize_run` now keep each merged branch's `plan` and `route` when it was queued in an earlier run or while the lane was stopped, so `byPlan` and `byRoute` count every merge after a restart (#5961).
