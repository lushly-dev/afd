---
"lushly-botcore": patch
---

### Changed

- **The gate-discipline skill's `check-test-discovery.mjs` and the bloat-sweeper skill's `test-sweep.mjs` are split into focused modules, with no change in what they report** (lushly-dev/afd#4911); `gate-discipline` is now 1.8.1 and `bloat-sweeper` 1.4.2. Each discovery runner's argument reading and claims move to `discovery-js.mjs` (Vitest, Playwright, Jest, `node --test`) and `discovery-native.mjs` (pytest, Cargo, CTest); test-sweep's masking, case extraction and assertion, mock and coverage counting move to `test-sweep-parsers.mjs`. A repository that copies these scripts must copy the new modules beside them.
