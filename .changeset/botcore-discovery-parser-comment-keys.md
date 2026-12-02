---
"lushly-botcore": patch
---

### Fixed

- `gate-discipline` `discovery-parsers.mjs` strips leading comments before object property keys when parsing Vitest and Playwright configs so commented-before keys like `exclude` are not dropped.
