# Phase 5 Milestone B exit record and lifting D173 hold

- Date: 2026-11-29
- Area: phase 5, bus, copilot and mounted servers
- Branch: `lush/loam-p5-milestone-b-exit`

## Outcome

Recorded the Loam Phase 5 Milestone B exit across `scripts/loam-exit-check.p5.minimums.json`, `scripts/loam-exit-check.test.mjs`, [the phase 5 specification](../phases/5-copilot/spec.md#milestone-b-2026-11-29), and [STATUS.md](../STATUS.md), lifting D173's hosted lane hold on phase 6's steps 8 to 10.

- **Observed manual `workflow_dispatch` runs on `main` at `62bda26ec09c2c68cabaf6fb0133f50e693a138c`** (2026-11-29 Pacific / 2026-11-30 UTC; all four workflows succeeded on attempt 1 with zero retries; every job succeeded except `ci.yml`'s `Pull request title`, skipped by design on `workflow_dispatch`):
  - `loam.yml`: [46335217639](https://github.com/lushly-dev/afd/actions/runs/46335217639) (all 8 jobs `success`)
  - `ci.yml`: [46335220972](https://github.com/lushly-dev/afd/actions/runs/46335220972) (Node 22.x, 24.x, 26.x `success`; `Pull request title` skipped by design)
  - `loam-desktop.yml`: [46335223999](https://github.com/lushly-dev/afd/actions/runs/46335223999) (Linux, macOS, Windows `success`)
  - `loam-plugins.yml`: [46335227157](https://github.com/lushly-dev/afd/actions/runs/46335227157) (Mail app, Mail engine, Health native app, Violet plugin `success`)
- **Minimums and tests:** removed `"placeholder"` from `scripts/loam-exit-check.p5.minimums.json`, populated `minimums.b` with the exact `--print-minimums` counts for `P5-B1` to `P5-B10`, and updated `scripts/loam-exit-check.test.mjs` to assert both `a` and `b` are non-placeholder committed minimums while keeping end-to-end temporary placeholder and shortfall coverage for `5-b`.
- **Specification and status:** updated the top status block and added `## Milestone B, 2026-11-29` in `endpoints/loam/docs/phases/5-copilot/spec.md`; updated Overview, `#the-frozen-hosted-lane`, Phases table, phase 5 steps (`11b`, `12`, `13a`, `13b`, `14`, and `Milestone B`), and phase 6 steps (`8`, `9`, `10`) in `endpoints/loam/docs/STATUS.md`.

## Verification

Verified on 2026-11-29 using `.nvmrc` Node:

- `node scripts/loam-exit-check.mjs 46335217639 46335220972 46335223999 46335227157 --phase 5 --milestone b` (exit 0)
- `node scripts/loam-exit-check.mjs 46335217639 46335220972 46335223999 --phase 5 --milestone a` (exit 0)
- `node --test scripts/loam-exit-check.test.mjs`
- `node scripts/check-doc-lines.mjs`, `node scripts/check-doc-links.mjs`, `node scripts/check-portability.mjs`, `pnpm lint`, `node scripts/check-process.mjs`, and `pnpm check`

## Not shown by Milestone B

- Optional WebMCP projection (`P5-B-opt`, excluded per D149).
- Real model judgment (automated rows script models).
- macOS desktop `P5-` rows (`test:macos` holds no `P5-` rows).
- Milestone C's hosted criterion (`P5-C1` to `P5-C6` and `P6-X1`).
