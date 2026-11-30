---
"lushly-botcore": patch
---

### Fixed

- **The gate-discipline quarantine check catches skips whose title and body are both references (#3407).** Any called final `.skip(...)` or `.fixme(...)` on `it`, `describe`, `suite`, `bench` or a chained form (`test.describe.skip`, `test.concurrent.skip`) is now unconditional; the Playwright `test.skip(condition, description)` rule applies only to bare `test.skip(...)` / `test.fixme(...)` in files that do not import `vitest` or `node:test` (without Playwright).
- **The gate-discipline portability check skips only itself by real path and reports read errors (#3408).** `scripts/check-portability.mjs` now compares each candidate's real path against the running script's own path instead of skipping every file named `check-portability.mjs`. It counts only files actually read, skips tracked files deleted from the working tree (`ENOENT`) quietly while refusing a full scan where nothing remains readable, and fails with an error finding on any other read or invalid UTF-8 decode failure instead of counting the file as passed.
