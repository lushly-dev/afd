---
"lushly-botcore": minor
---

### Added

- `gate-discipline` `check-test-discovery.mjs` takes a runner `{"script", "list": [command, ...args]}` that claims what the command prints, one path per line, so a driver reached through a chain of scripts, or one whose file list lives in code, is confirmed rather than trusted. A command that fails or prints nothing fails, and so does a printed file that does not exist; the command runs with no shell, so on Windows it must name an executable (`node <script>`), not a `.cmd` shim. With `"failUntracked": true` in the register, a test file git does not track fails even when a runner claims it, and so does any file a listed runner prints that git does not track (#4216).

### Fixed

- `gate-discipline` `check-test-quarantine.mjs` reads JSX outside `.ts` files, so a backtick in JSX text or a closing tag such as `</div>` no longer hides a `.only` or `.skip` after it. A template literal or block comment that never closes now fails its file instead of hiding the rest of it. Playwright's `test.skip(a, b)` and `test.fixme(a, b)` count as a skipped test when `b` names a body: a member reference (`c.run`), or a name the file declares as a function, imports or binds by destructuring (#4079).

### Changed

- `gate-discipline` `check-test-quarantine.mjs` now fails Playwright's conditional `test.skip(condition, reasons.mobile)` when its reason is a member reference, which it reads as a test body: write the reason as a literal or a plain variable (#4079).
