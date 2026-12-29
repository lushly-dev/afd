# Content frame accessibility check timeout in Firefox

- Date: 2026-12-29
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-6492`, for [#6492](https://github.com/lushly-dev/afd/issues/6492)

Measured `axe(page)` on the settled `loam-content-frame` test page in Chromium and Firefox, alone
and under CPU load on a 20-core Linux host (Node 26.13.1, 5 runs each):

- Chromium alone (load avg 15.8 to 14.2): 710 to 837 ms (median 725 ms); `axe.run` 539 ms
  (`iframes: false` 85 ms).
- Firefox alone (load avg 13.1 to 10.9): 679 to 721 ms (median 690 ms); `axe.run` 578 ms
  (`iframes: false` 121 ms).
- Chromium under heavy load (load avg 19.9 to 26.1): 726 to 756 ms (median 729 ms); `axe.run`
  534 ms.
- Firefox under heavy load (load avg 27.4 to 35.6): 855 to 1,595 ms (median 1,232 ms); `axe.run`
  1,046 ms, `axe.min.js` injection 275 ms.

Cause: `loam-content-frame` mounts a cross-origin sandbox iframe that does not run `axe-core`, so
`axe.run` always spends ~500 ms waiting on its `pingWaitTime` before returning. Combined with
injection and evaluation, Firefox under load routinely exceeds 1,000 ms. `content-frame.test.ts`
was the only Loam test wrapping `axe(page)` in `expect.poll(...)`, and `vitest.engines.config.ts`
leaves `expect.poll.timeout` at Vitest's 1 s default (unlike `vitest.browser.config.ts`, which sets
10 s). Under load, unmodified Firefox runs failed 2 of 3 times with
`expect.poll() function didn't resolve in time.` at line 221.

Fix: in `endpoints/loam/packages/web/test/browser/apps/content-frame.test.ts`, wait for
`loam-content-ready` and for the outer iframe to be visible, assert the `<p>Short</p>` text, and
call `expect(await axe(page)).toEqual([])` directly like every other Loam browser test, with no
raised timeout and no retry. Verified on 2026-12-29: 5 of 5 Firefox runs and 2 of 2 Chromium runs
of `content-frame.test.ts` passed under heavy load (load avg 30 to 41); final local gates are
recorded in the pull request's test plan.
