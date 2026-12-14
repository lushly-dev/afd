---
"lushly-botcore": patch
---

### Fixed

- **`gate-discipline` (`report-test-changes.mjs --prove-added`)** accepts `--timeout <seconds>` (matching its timeout hint) and forwards `timeoutSeconds` to both the built-in JS/TS proof engine and custom `scripts/findings-prove-added.mjs` adapters (#5211).
