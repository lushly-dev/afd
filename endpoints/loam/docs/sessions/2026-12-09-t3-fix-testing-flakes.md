# P6-H1's cold-start ceiling, set again over every event

- Date: 2026-12-09
- Area: phase 6, hosts and distribution
- Issue: [#4783](https://github.com/lushly-dev/afd/issues/4783)
- Branch: `t3/fix-testing-flakes`

A merge-group run of `Hosted development profile` measured a 428 ms cold start against the 405 ms
ceiling, on a change that touched nothing in Loam (run `48296524532`). 405 ms came from 20 `main`
runs on 2026-11-21 and 2026-11-22, whose p95 was 324 ms. The runner's medians now sit near 300 ms.

By the owner's decision of 2026-12-09, the ceiling is set again by the same rule, the nearest-rank
95th percentile plus 25%, rounded up, read over every event the job gates. The samples are the
`P6-H1 measurement` lines of the 110 runs that finished between 2026-12-09 00:15Z and 18:03Z:
p95 381 ms, so 477 ms. It stays strict under `CI=true`, with no warn band. Section 14.8 of the
phase 6 specification is the amendment and holds the per-event figures; `test/hosted/budget.ts`
holds the samples as `P6_H1_MEDIANS_MS`, and `cold-start-budget.test.ts` derives the ceiling from
them. `ceiling-raises.mjs` does not read this row, so `ceiling-amendments.mjs` has no entry.

Verified 2026-12-09 on shadow-1: `vitest run --config vitest.hosted.config.ts
test/hosted/cold-start-budget.test.ts` passes (4 tests). With the ceiling left at 405, the derivation
test fails. The hosted job itself was not run locally; CI runs it.
