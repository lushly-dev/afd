---
"lushly-botcore": minor
---

### Added

- **`gate-outcome-collect`** extracts per-test-file run outcomes and durations (`test-files` record lines) from CI job logs it already fetches (failed jobs and hook-group steps; zero extra GitHub API calls), and **`gate-outcome-report --by test-file`** plus **`test-sweep`** (`bloat-sweeper` v1.5.0) report per-test-file weekly time, runs, real catches and last real catch, along with a costly-and-quiet list (configurable under `[gate_outcome]` with stated defaults `costly_minutes_per_week = 5.0` and `quiet_min_runs = 20`) suggesting a later run rather than deletion, distinguishing never-having-failed from no-catch-on-record with the merge-queue undercounting caveat, and reporting missing records as `unknown` (Refs #5971).
