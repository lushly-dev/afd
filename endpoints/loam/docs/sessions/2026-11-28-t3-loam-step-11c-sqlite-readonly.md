# Phase 6 step 11c, AFD's read-only SqliteAdapter and the support entry

- Date: 2026-11-28
- Area: phase 6, hosts and distribution
- Pull request: [#3210](https://github.com/lushly-dev/afd/pull/3210), on `t3/local-db-sqlite-readonly-11c` ([#1928](https://github.com/lushly-dev/afd/issues/1928))

Step 11c of [10.5](../phases/6-hosts/spec.md#105-the-store-and-d52s-measurement), the first
step after the coordinator approved 10.5's amendment on 2026-11-28 (#3154). `SqliteAdapter`
gains `readOnly`, so a tool can read the desktop's `loam.sqlite` while the app writes it. The
new `@lushly-dev/local-db/support` entry exports the shared rules that step 11d's
`DesktopStoreAdapter` will reuse. The record and the three deviations are in the
specification's status block.

How it was checked, on 2026-11-28:

- `pnpm -F @lushly-dev/local-db test`: 249 passed, 1 skipped (the existing hosted integration
  file).
- Each of the four write guards was removed in turn, and each removal turned a unit red.
- Opening without `node:sqlite`'s `readOnly` turned the "creates none" case red.
- A probe of `node:sqlite` 3.54.1 established the behaviour the README now describes. A read-only
  connection reads a live WAL file and sees each commit. Its writes fail as `SQLITE_READONLY`. A
  missing file fails to open. With the owner closed, it creates `-wal` (empty) and `-shm` (32
  KiB) beside the main file.

Steps 11d and 11e are not started.
