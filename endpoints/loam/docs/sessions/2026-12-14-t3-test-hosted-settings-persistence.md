# Phase 4 follow-up #2101, hosted autonomy cap and settings persistence

- Date: 2026-12-14
- Area: phase 4, settings, experiments, notifications, overlays
- Pull request: [#5293](https://github.com/lushly-dev/afd/pull/5293), on `t3/test-hosted-settings-persistence` (closes [#2101](https://github.com/lushly-dev/afd/issues/2101))

Phase 5 step 16 ([#3372](https://github.com/lushly-dev/afd/pull/3372)) enabled server-backed Phase 4 trust records on hosted `provider` deployments (`trust.servesPhase4() === true` whenever the web shell attaches `serverCall`), superseding #2101's original premise that the hosted development profile would show `SHARED_RECORD_UNAVAILABLE` / `HOSTED_CAP` in place of `#autonomy-cap`.

Added `endpoints/loam/packages/web/test/hosted/autonomy.test.ts` running Chromium against a disposable local hosted development profile (`startDevHost` + `hostedProviderDeployment`) with no product-code changes and no live providers:

- Verifies unstubbed `autonomy-list` marks `writable.cap` writable, `loam-autonomy-section` renders an enabled `#autonomy-cap` without `HOSTED_CAP`, saving routes `autonomy-set` through `POST /loam/api/kernel/call` into `loam.sqlite`, the saved cap persists across page reload and in a fresh browser context, and a non-owner member holds an independent writable cap.
- Verifies an ordinary shared setting (`hello.general.greeting` at workspace level) saves through `POST /loam/api/kernel/call` (`setting-set`) into `loam.sqlite` and is reflected in a fresh session for another workspace member.

Preserved the stubbed `SHARED_RECORD_UNAVAILABLE` UI fallback case in `endpoints/loam/packages/web/test/browser/autonomy.test.ts` for embedders without `serverCall`, and updated the Phase 4 follow-up row in `endpoints/loam/docs/phases/4-settings/spec.md` and `endpoints/loam/docs/STATUS.md`.

Verified 2026-12-15: `pnpm -F @lushly-dev/loam-web typecheck:hosted`, `pnpm -F @lushly-dev/loam-web exec vitest run --config vitest.hosted.config.ts test/hosted/autonomy.test.ts` (2/2 passed), `pnpm exec biome check endpoints/loam/packages/web/test/hosted/autonomy.test.ts` (0 errors, 0 warnings), `pnpm verify` (including `pnpm check`, `loam-host` tests, `local-db` sqlite tests, `test:hosted`, `test:production`, `test:mounted:hosted`, and `test:image` where available).
