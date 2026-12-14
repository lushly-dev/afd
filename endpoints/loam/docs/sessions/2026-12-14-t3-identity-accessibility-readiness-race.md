# Loam: retry transient Stage B chunk loads and guard sign-in readiness

- Date: 2026-12-14
- Area: phase 3, identity
- Issue: [#5210](https://github.com/lushly-dev/afd/issues/5210)
- Branch: `t3/identity-accessibility-readiness-race`

Under heavy load on a shadow host, `test/browser/identity/accessibility.test.ts`'s setup sign-in
failed with `LATE_COMMANDS_UNAVAILABLE` ("The late commands did not load", `retryable: true`).
`loadLate` did not retry transient dynamic chunk import failures, so a single fetch glitch latched
`lateFailure` permanently on the kernel, and `accessibility.test.ts`'s `signIn` neither awaited
bounded Stage B readiness nor surfaced setup page errors.

Changes:

- `endpoints/loam/packages/kernel/src/kernel.ts`, `late/types.ts`, `late/index.ts`,
  `late/trust-wiring.ts`: added bounded `loadChunk` retry (3 attempts, 100 ms and 200 ms backoff,
  aborted immediately on `dispose`) for Stage B's dynamic chunk imports (`late/index.js`,
  `apps/index.js`, `identity/hosted.js`, and the `createLateParts` sub-chunks). Persistent failures
  still report once and fail closed with `LATE_COMMANDS_UNAVAILABLE`.
- `endpoints/loam/packages/web/src/identity.ts`: cleared cached rejected `#loading` only when
  `#load()` itself rejects in `DeferredAuthAdapter.load()`, so a transient `auth` chunk error does
  not poison subsequent sign-in and a post-load subscriber error does not double-subscribe.
- `endpoints/loam/packages/web/test/browser/identity/accessibility.test.ts`: added bounded
  `waitForLateCommands` in `signIn` and surfaced page errors on setup/sign-in failures.
- Tests: `kernel/src/late-failure.test.ts`, `kernel/src/late-retry.test.ts`,
  `web/src/identity.test.ts`, and `web/test/browser/boot.test.ts`.

Verified 2026-12-14 on a shadow host via controlled fault injection (no all-core stress load, per
task constraints): delayed late-chunk load (1,500 ms), transient HTTP 500 and connection-reset
faults on `late-*` and `late-identity-*`, persistent abort (`LATE_COMMANDS_UNAVAILABLE`),
bad-password failure (`INVALID_CREDENTIALS`), full `accessibility.test.ts` (15/15), `boot.test.ts`
(13/13), kernel and web unit tests, and `pnpm -F @lushly-dev/loam-web budget` (no ceilings raised).
Uninjected reproduction under real load was not attempted because all-core stress was excluded.
