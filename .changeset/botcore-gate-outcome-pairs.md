---
"lushly-botcore": minor
---

### Added

- `gate-outcome-collect` extracts failing test names from failed CI job logs via `botcore.failures.failing_tests` into `tests` lines and ingests `failures` lines from local `runs.jsonl` into `verify` lines.
- `gate-outcome-collect` computes in-memory changed-file diff facts and test-weakening signals, pairs CI and local failure-to-pass streaks into never-folded `pair` lines across all ten evidence labels (`confirmed-catch`, `likely-catch`, `tests-changed`, `tests-weakened`, `repeat-passed`, `base-moved`, `mixed`, `unresolved`, `superseded`, `skipped`), and returns `pairs`, `unresolved`, and `superseded` counts.
