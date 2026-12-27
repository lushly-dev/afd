# Stabilize two Loam tests under CPU load (#6142, first two tests)

- Date: 2026-12-27
- Area: phase 6, hosts and distribution
- Pull request: on `t3/ready-lushly-dev-afd-6142`, Refs [#6142](https://github.com/lushly-dev/afd/issues/6142)

Repaired the first two of the four tests listed in #6142 by waiting on each test's real
completion condition instead of raising time limits:

- `endpoints/loam/packages/web/test/browser/identity/sign-in.test.ts` ("the account menu is a menu
  button whose menu passes axe and closes on Escape"): `<loam-account-menu>` renders `[role="menu"]`
  on connect, while `open()` awaits `import('./avatar.js')`, `auth-session-get` and `persona-list`
  before appending `menuitemradio` items and focusing the first one. Poll `focused(page.page).role`
  for `menuitemradio` instead of reading focus once immediately after `[role="menu"]` appears.
- `endpoints/loam/packages/web/test/hosted/transport.test.ts` ("a second person's tab sees the
  project after its refresh, and both journals hold trust-record-settle"): `auth-sign-in` wakes
  `shell.ts` `#appsListed()` -> `apps.start()` -> `startInstances()` -> `automations.begin()`,
  which sends `automation-list` to `api/kernel/call`. Because `automation-list` returns the server's
  latest snapshot generation, a write by another tab that landed before `automation-list` reached
  the server triggered an unexpected `refresh('call')` on the second tab. `signedIn()` now waits for
  that sign-in-triggered `automation-list` request to finish with status 200 before returning.

Verified on 2026-12-27: both full files passed (`sign-in.test.ts` 19/19, `transport.test.ts` 9/9)
and each repaired test passed 20/20 under pinned 4-CPU load (`taskset -c 0-3`). Left open on #6142:
the two Windows timing tests (`transport.test.ts` SIGKILL restart 15 s and `automations.test.ts`
30 s run) require a Windows machine. The fifth test from the comments (`agent-log.test.ts`) is
corrected in #6169, still open on 2026-12-27.
