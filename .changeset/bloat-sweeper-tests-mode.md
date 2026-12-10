---
"lushly-botcore": minor
---

### Added

- **`bloat-sweeper` gains a `tests` mode** (v1.4.0, [#4803](https://github.com/lushly-dev/afd/issues/4803)): `sweep.mjs tests [--area <name>] [--top <n>] [--json] [--measures-out <file>] [--target <id>]` ranks tracked test files (skipped by `bloat`) by five objective signals—line count, share of assertions on mock calls, mock declarations per file, test cases duplicated across files, and file names or test titles citing coverage (excluding tests of a matching coverage module). The helper lives in `scripts/test-sweep.mjs` and ships in the seeded skill. `check` only reports, acting means folding worthwhile cases into an existing file or table, and test removal is proposed for owner approval on proof rather than deleted automatically.
