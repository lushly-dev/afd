---
"lushly-botcore": minor
---

### Added

- **`failing_tests_read` (`botcore failing-tests-read`) names the failing tests a run's log reports, and why else the run failed.** It reads a log from `text`, `path` (`--file`) or standard input and returns `tests` (cargo, Vitest, pytest, node's runner, TAP, CTest and Playwright, as botcore-factory's lane names them), `count`, and `reasons` with `other_failure`: a full disk, a `pnpm verify` step that failed and named no test (a lint, a type check, a build), or, given `exit_code`, a run that failed and named nothing. An `exit_code` of 0 gives no reason. The proof a finding's check needs calls it through `uv run --project endpoints/botcore` (#3182).

### Changed

- **The failing-test reader lives in Botcore's core as `botcore.failures`** (`failing_tests`, `disk_full` and the new `other_failures`), so core commands can call it; botcore-factory's `botcore_factory.failures` is gone and the factory imports the core module, with its behaviour unchanged (#3182).
