---
"lushly-botcore": minor
---

### Added

- **Built-in JS/TS proof engine for `report-test-changes.mjs --prove-added`** (gate-discipline skill, [#4801](https://github.com/lushly-dev/afd/issues/4801)): ships `prove-added-js.mjs` (Node and git only) inside the seeded `gate-discipline` skill so seeded repositories can run `--prove-added` on Vitest and `node --test` suites without copying AFD's `scripts/`. Repositories with custom builds or non-JS runners can override it with `<root>/scripts/findings-prove-added.mjs` using the adapter contract documented in `gate-discipline/SKILL.md`.
