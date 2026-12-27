# Phase 8 step 6, the exit record

- Date: 2026-12-27
- Area: phase 8, guides and the first consumer
- Issue: [#4993](https://github.com/lushly-dev/afd/issues/4993) (epic [#4986](https://github.com/lushly-dev/afd/issues/4986))
- Pull request: [#6166](https://github.com/lushly-dev/afd/pull/6166), on `t3/loam-phase-8-exit-record`

Phase 8 exited on 2026-12-27. Manual runs of `loam.yml` 52081039071, `ci.yml` 52081042014 and
`loam-desktop.yml` 52081044767 on `main` at `d93e1b9b` all passed on attempt 1, and
`node scripts/loam-exit-check.mjs 52081039071 52081042014 52081044767 --phase 8` exited 0 the
same day, with every `P8-` row and every bundle row passing. The counts are in the
[specification's exit section](../phases/8-guides/spec.md#phase-8-exit-2026-12-27).

Two earlier sets of runs on `main` at `c138fab` (2026-12-20) failed outside phase 8's rows: the
long Editor walk's seed 702 (#5471; #5477 fixed a reduced reproduction, and the long walk passed
on the exit run), the hosted P3-H4 count (#5480, fixed by #5483) and
`ci.yml`'s Node 22 job. The Node 22 timeouts came from Violet's `MemoryDatabase`, which made an
`AsyncLocalStorage` per database; on Node 22 each one slowed every later promise. #5505 gave
every database one shared store, the fix the owner chose over longer test limits
([#6054](https://github.com/lushly-dev/afd/issues/6054), its Decision section).

Newcomer trials A and B and their transcript summaries are in the
[step 6 trials record](2026-12-19-t3-loam-p8-step6-trials.md). Nothing of phase 8's exit is left;
its open items are the specification's follow-ups.
