# Split the Windows plugins job

- Date: 2026-12-28
- Area: CI (`umbel.yml`)
- Branch: `t3/ready-lushly-dev-afd-6356`

For [#6356](https://github.com/lushly-dev/afd/issues/6356). After #6215 landed, 23 passing runs of
`Umbel (Windows, plugins)` on 2026-12-28 took 38 to 58 minutes of the job's 60, 18 of them 41 or more.
Its test steps took 21 to 32 minutes (stores and knowledge), 5 to 8 (knowledge without code) and
10 to 16 (memory, first-party and hook).

The first step now runs in a slice of its own, `stores`; `plugins` keeps the other two. The commands
and the 60-minute limit are unchanged. The two slices share the old slice's cache entry, because the
repository's caches are at their 10 GB limit; whichever finishes first on `main` saves it. By Cargo's
unit graphs, an entry saved by `plugins` lacks 16 small units of the 473 external ones `stores`
builds, and one saved by `stores` lacks 198 that `plugins` builds, wasmtime among them. That costs
`plugins` time and fails nothing. A test in
`scripts/repository-contract.test.mjs` fails when a step of the Windows job belongs to no slice or
to more than one. `ci-ok` waits on whole workflow runs and lists no jobs, so it needed no change.
