---
"lushly-botcore": patch
---

### Fixed

- **`bloat-sweeper` defect filing (v1.3.3) refuses broken imports under TAP output.** `node --test` defaults to TAP when stdout is not a terminal on Node 22, prefixing child stderr lines with `# ` (`# Error [ERR_MODULE_NOT_FOUND]: ...`). `defect-sweep.mjs` now recognizes `# `-prefixed `Error [ERR_MODULE_NOT_FOUND]` lines as runner non-execution errors alongside bare lines (#3261).
