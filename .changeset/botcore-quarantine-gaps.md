---
"lushly-botcore": patch
---

### Fixed

- `gate-discipline` `check-test-quarantine.mjs` reads optional and parenthesized chains and calls (`it?.only(...)`, `it.skip?.(...)`, `(it.concurrent).only(...)`, `(it.runIf(x)).only(...)`), and counts a bare `test.skip(title, fn)` on a `test` the file does not bind (Vitest's `globals`, Jest) as unconditional: Playwright's conditional form now needs `test` imported, declared or taken as a parameter in the file. It fails a test file it cannot read instead of passing it, and an unscoped scan whose every listed file was deleted from the working tree (#3914).
