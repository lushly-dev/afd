---
"lushly-botcore": minor
---

### Added

- **`report-test-changes.mjs` weighs added tests** (gate-discipline skill, [#4802](https://github.com/lushly-dev/afd/issues/4802)): the report gains an `Added tests` section with, per language, the lines a branch added to test files and to source files and their ratio, and each new test file with its line count. `--json` carries the same numbers under `added`, and `--measures-out` adds `test_lines_added`, `source_lines_added`, `mixed_lines_added` and `test_files_added`. The section counts and never judges; the `code-reviewer` skill says how to read it: a prompt to ask which existing file or table could hold the cases, never a blocker.
