# Decide Loam document access from stored projects (#6170)

- Date: 2026-12-27
- Area: phase 2, scope, projects and documents
- Pull request: on `t3/ready-lushly-dev-afd-6170`, closes [#6170](https://github.com/lushly-dev/afd/issues/6170)

Closed the cross-window stale-project-cache leak where another window restricting a project in the
shared store still let a window list, search, read, write, link, attach or run cross-app document
commands against that project's documents without reloading projects.

Chose the smaller fix from #6170 — deciding access against the project record as the shared store
holds it wherever document records come from the shared store — rather than adding cross-tab
project cache sync. Store checks are strictly narrow-only relative to `scope.projects`, coordinate
with same-window `putProject` writes through `scope.projectGate` so `record:project` journal
ordering stays exact, re-read matched warm-index document records before authorizing search hits,
and mark `context.replay = 'recorded'` whenever external-store narrowing overrides the local cache.

Verified on 2026-12-27: `pnpm check` passed (including all 17 affected packages),
`pnpm -F @lushly-dev/loam-kernel test:p7-a5-timing` passed, `@lushly-dev/loam-web` build and
`pnpm -F @lushly-dev/loam-web budget` passed within all ceilings, and all 12 valid review findings
with added checks proved `failed-as-expected` via `node scripts/findings.mjs prove`. Downstream
browser, mounted, hosted, plugin and desktop CI jobs are verified on the PR head before enqueueing.
