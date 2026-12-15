# Tighten first-paint `jsMinified` and `jsGzip` ceilings (#4668)

- Date: 2026-12-15
- Area: phase 7, builder
- Pull request: [#5280](https://github.com/lushly-dev/afd/pull/5280), on `t3/loam-first-paint-budget` (Ref [#4668](https://github.com/lushly-dev/afd/issues/4668), non-closing)

Measured Loam's first-paint production bundle on `main` (`b7c29e75b`, after [#5260](https://github.com/lushly-dev/afd/pull/5260)) against the pre-headroom limits of 366,815 bytes (`jsMinified`) and 110,070 bytes (`jsGzip`) from [#4681](https://github.com/lushly-dev/afd/pull/4681). Both rows already measure well over 1% below those pre-headroom limits following [#4841](https://github.com/lushly-dev/afd/pull/4841), so no eager code trimming was needed:

- `jsMinified`: measured 327,325 bytes (10.77% below pre-headroom 366,815; 35,821 bytes below the 99% target of 363,146). Lowered `CEILINGS.jsMinified` in `endpoints/loam/packages/web/scripts/budget.mjs` from 374,050 to 333,880 (`Math.ceil((327325 * 102) / 1000) * 10`).
- `jsGzip`: measured 100,318 bytes (8.86% below pre-headroom 110,070; 8,651 bytes below the 99% target of 108,969). Lowered `CEILINGS.jsGzip` in `endpoints/loam/packages/web/scripts/budget.mjs` from 112,170 to 102,330 (`Math.ceil((100318 * 102) / 1000) * 10`).

Verified on 2026-12-15 with `pnpm -F @lushly-dev/loam-web budget` (both tightened rows pass at 98%; `ceiling-raises` reports no ceiling raised, added, or removed), `@lushly-dev/loam-web` unit tests (`ceiling-raises.test.ts`, `first-contentful-paint-ceiling.test.ts`, 35 files / 300 tests), and Chromium browser tests (`pnpm -F @lushly-dev/loam-web exec vitest run --config vitest.browser.config.ts test/browser/scope/first-paint.test.ts` — 9 passed, parsing `CEILINGS.jsMinified` directly from `budget.mjs`; plus `test/browser/boot.test.ts` and `test/browser/budget.test.ts` — 14 passed). Preserved [#5236](https://github.com/lushly-dev/afd/pull/5236) (`builderMinified`) and [#5260](https://github.com/lushly-dev/afd/pull/5260) (`kernelMinified`); `fontsBytes`, all post-headroom amended rows, `ceiling-amendments.mjs`, and all parked scope remain untouched and open on [#4668](https://github.com/lushly-dev/afd/issues/4668).
