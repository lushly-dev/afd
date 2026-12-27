---
"lushly-botcore": patch
---

### Fixed

- **`gate-outcome` allowance tracking, diff weakening, pytest log matching, matrix expansion, and decision savings** ([#6033](https://github.com/lushly-dev/afd/issues/6033)):
  - `GitHub._allowance_due` in `github.py` records `checked_at` / `graphql_checked_at` only after `check_allowance` succeeds (and clears the watermark on 403/429 or GraphQL `RATE_LIMITED` stops), so hitting half the hourly GitHub allowance stops subsequent calls immediately instead of allowing up to 99 more requests.
  - `detect_test_weakening` and `split_unified_diff_by_file` in `pairs_diff.py` split only on column-0 `diff --git ` headers and parse spaced, renamed, and quoted file paths from unified diff headers, so weakened tests quoting `diff --git` or in paths with spaces are no longer missed.
  - `check_tests_in_passing_log` in `pairs_schema.py` matches parametrized pytest node IDs containing spaces (such as `test_y[hello world]`) in `PASSED`, `SKIPPED`, and `XFAIL` log lines instead of reporting them as `unknown`.
  - `expand` in `checks.py` keeps `matrix.include`-created legs separate from base matrix legs so later `include` entries are no longer merged into earlier `include`-only entries.
  - `DecisionTracker` in `report_decisions.py` counts post-decision savings (`since.runs_skipped`, `since.minutes`) and `failures_elsewhere` only on the path-gated events (`pull_request`, `merge_group`) the workflow or job actually triggered on before the decision (falling back to the deletion commit for `retired` workflows), avoiding double-counting `merge_group` runs for `pull_request`-only workflows.
