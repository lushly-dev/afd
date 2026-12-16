# Mail plugin pack timeout (#5354)

- Date: 2026-12-16
- Area: phase 5, bus, copilot and mounted servers
- Pull request: [#5357](https://github.com/lushly-dev/afd/pull/5357), on `t3/bound-loam-mail-pack-timeout`

With the built mail app and local fixture engine, the isolated Vitest case timed out at
5.304 s while sharing one CPU with 18 busy processes. A timed run took 6.658 s, including
2.590 s packing the apps, 0.652 s checking the source, 0.953 s packing and rechecking
the directory and 1.647 s packing and rechecking the archive.

Only this case gets 10 s. Both digest checks passed under the same load in 6.504 s.
From the mail app, `pnpm exec vitest run test/plugin.test.ts --reporter=verbose` ran the
isolated case and its sibling. The full `pnpm test` run passed all 8 Node tests and
980 Vitest tests across 164 files. All local `pnpm verify --keep-going` gates passed.
