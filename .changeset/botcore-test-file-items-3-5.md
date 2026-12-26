---
"lushly-botcore": minor
---

### Added

- **`gate-outcome-report --by test-file`** and **`test-sweep`** (`bloat-sweeper` v1.6.0) add report-only checks for items 3–5 of #5971: `only_fails_when_edited` (tests whose failures on record were always fixed by changing the test rather than source), `when_it_runs` (checks that every test file belongs to exactly one `[gate_outcome.test_groups]` group — `every-merge`, `daily`, or `before-release` — and flags slow new tests `>= slow_new_test_seconds`, default `10.0`s, as defaulting to `daily`), and `per_merge_budget` (evaluates per-merge run time against `per_merge_budget_minutes`, default `15.0` min, names the files adding most time on the branch, and reports missing timing records as `unknown`). `gate-outcome-report --by test-file` now also succeeds on an empty record (instead of returning `NOT_COLLECTED`), reporting missing records as `unknown` with a warning while still evaluating `when_it_runs` from git and `botcore.toml`.
- **`gate-outcome-collect`** runs a bounded best-effort passing-job log pass after CI pairing and paths finish so repositories without Lefthook hook-group steps collect per-test-file timing (`test-files` lines) within their GitHub request and hourly allowance limits, skipping non-test job names after sampling and deduplicating across machines (Refs #5971).
