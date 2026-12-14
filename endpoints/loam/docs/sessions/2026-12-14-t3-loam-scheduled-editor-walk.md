# Scheduled and manual long editor walk (#875)

- Date: 2026-12-14
- Area: every other area
- Issue: [#875](https://github.com/lushly-dev/afd/issues/875) on `t3/loam-scheduled-editor-walk`

`loam.yml` runs daily (`17 9 * * *`) and on `workflow_dispatch`, but its `walk` job ran the same 15 pull-request seeds (3,200 primary steps in 3 shards; ~22 runner-minutes in scheduled run `49188020090` of 2026-12-14) with no longer daily coverage, hardcoded `moveBefore` stripping to `start === 77` (`moves: false`), and used a 10-minute per-seed timeout.

Before adding the CI job, 10 disjoint seeds ran locally at 500 steps each (5,000 primary steps, 654 view steps, 5,654 total actions) across all five editor modes (`views=0`: `505`, `606`; `views=0.17`: `111`, `222`; `moves=true`: `701`, `702`; `noMoveBefore=true`: `771` with `moves=false`, `772` with `moves=true`; `checklists=true`: `802`, `803`). All 10 passed every invariant, final settle, mark, trash, checklist journal, and reopen-floor check with zero invariant failures. Under heavy shared host load (load 8–37), 7 of 10 seeds exceeded 600 s and two (`111` at 963 s, `702` at 904 s) exceeded 900 s while still passing every check, motivating a 20-minute per-seed timeout (`1_200_000` ms) for the long suite.

Changes (owner-approved via Focus on 2026-12-14):

- Added optional `noMoveBefore` to `WalkCase` in `web/test/browser/documents/walks.ts` (making PR seed `77` explicit and removing `start === 77` from `walk.test.ts`), `LONG_WALKS` (those 10 disjoint seeds: `505`, `606` at 500 steps; `111`, `222`, `701`, `702`, `771`, `772`, `802`, `803` at 400 steps; ~25–35 runner-minutes across 3 shards), `readWalkSuite`, and `walkTimeoutOf` (`600_000` ms for `pr`, `1_200_000` ms for `long`).
- Added `vitest.walk-long.config.ts` (`env: { LOAM_WALK_SUITE: 'long' }`, `testTimeout: 1_200_000`) and `test:walk:long` to `@lushly-dev/loam-web`, while pinning `vitest.walk.config.ts` to `LOAM_WALK_SUITE: 'pr'` so PR shards stay unchanged.
- Added `walk-long` (`Editor walk (long), shard 1..3 of 3`, `timeout-minutes: 45`) to `.github/workflows/loam.yml`, gated on `needs.scope.outputs.run == 'true' && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')`.
- Updated `scripts/sync-ci.mjs` (`pnpm ci:sync`), `scripts/loam-exit-check-config.mjs` / `scripts/loam-exit-check.mjs` (adding the 3 long-walk jobs and keeping `beforeLongWalkJobs` for historical exits), `scripts/loam-exit-check.test.mjs`, `scripts/repository-contract.test.mjs`, `web/test/unit/shards.test.ts`, and `endpoints/loam/packages/README.md`.
