---
"lushly-botcore": minor
---

### Added

- **`botcore.failures.failing_tests_by_step`** groups failing test names by failed `pnpm verify` step using the same step-matching rules as `other_failures`, so callers such as the factory lane share one parser (#3487).
