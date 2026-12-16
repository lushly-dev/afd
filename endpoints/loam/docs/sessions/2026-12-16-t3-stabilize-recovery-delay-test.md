# Phase 3 recovery timing under load

- Date: 2026-12-16
- Area: phase 3, identity
- Pull request: [#5361](https://github.com/lushly-dev/afd/pull/5361) on `t3/stabilize-recovery-delay-test` for [#5353](https://github.com/lushly-dev/afd/issues/5353)

In the isolated P3-E18 test, verified, missing and unverified accounts answered in
1,016, 1,010 and 1,006 ms. Blocking the event loop for 650 ms starting at 900 ms
raised those times to 1,555, 1,552 and 1,553 ms. With Vitest's clock, all three
measured 1,000 ms under the same stall. The test also checks the exact delay for
rate-limited requests. All 19 tests passed with `pnpm exec vitest run src/recovery.test.ts`
in the identity package on 2026-12-16.
