---
"@lushly-dev/afd-testing": minor
"@lushly-dev/afd-cli": minor
---

Fuller AFD scenario runner for command coverage, expectations, actors, clocks, and fixtures ([#2009](https://github.com/lushly-dev/afd/issues/2009)):

- **`@lushly-dev/afd-testing`**:
  - Added `checkScenarioCoverage(scenarios, commands)` reporting covered, uncovered, and unknown commands, coverage percentage, and per-command step counts.
  - Resolved `${{ steps[i]... }}` references recursively inside `step.expect`, `step.follow.expect`, and `step.follow.retry` before evaluation.
  - Added expectation support for `alternatives`, `warnings`, `sources`, and `error.details` in types, YAML parsing, and `evaluateResult`.
  - Added scenario `clock`, per-step `actor`, and per-step `advanceClockMs` propagated into `CommandContext` by `runScenario` and `InProcessExecutor`.
  - Extended `FixtureData`, `applyFixture`, and `genericAdapter` to support `pluginRecords` and workspace `collections` via optional seeding hooks or command-handler fallback.
- **`@lushly-dev/afd-cli`**:
  - Enhanced `afd scenario validate <path>` with `--commands <list-or-file>`, `--require-coverage`, and `--json`.
  - Added `afd scenario coverage <path>` with `--commands <list-or-file>`, `--server <url>`, `--json`, `--fail-under <pct>`, and `--require-full`.
