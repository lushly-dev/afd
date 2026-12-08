# Both store backends refuse the archives of review rows 18 to 22

- Date: 2026-12-08
- Area: phase 6, backends
- Pull request: [#4680](https://github.com/lushly-dev/afd/pull/4680), on `t3/umbel-archive-import-4539`

The [store backends review](../review-store-backends-2026-12-06.md) reported five places in section 4 where the two
archive importers answer one archive differently. The owner chose on 2026-12-07 that both refuse
([D247](../decisions.md), [#4539](https://github.com/lushly-dev/afd/issues/4539)):

- Row 18: the embedded importer now runs `GraphBatch::check` on each graph item, as PostgreSQL does.
- Row 19: embedded's `check_standing` now parses the standing's flags as findings the store knows and its evidence
  units as numbers, as PostgreSQL's does.
- Row 20: embedded now checks, before it commits, that the memory change log has no gap and that no live version's
  `createdRev` is past its head. It counts every live version, as PostgreSQL does, not only a record's first.
- Row 21: embedded now refuses a live memory record whose first version has a flag it does not know, where it stored
  it as given. As on PostgreSQL, flags that are not a list are refused and a missing `flagged` is taken from the
  flags; it was `false` before.
- Row 22: PostgreSQL's streaming memory importer, which both its restore and its move import use, now refuses a
  memory record that is both live and erased, as embedded does.

Each refusal is `Invalid` (a graph item over a write's node or edge count is `TooLarge` on both) and writes nothing.
The archive-import differential (`store-postgres/tests/it/differential_archive.rs`) has no `KNOWN` entry left. Its
corpus now holds a record with a lane row, so two new faults, an unknown standing flag and evidence units that are not
numbers, reach row 19, which no planted fault reached before, and a second version of one memory record, so a fault
can put a later version's `createdRev` past the head. The test imports each row's faults into both backends, row 22 in
both item orders, and requires from each an `Invalid` whose message is the row's own check's, so an earlier check
refusing the archive does not pass for it. With the new check taken out for one run, it failed on row 22 (PostgreSQL)
and on the later-version case of row 20 (embedded). It does not read the target back after a refusal: both reviewers
traced that nothing is written (embedded checks before its commit and removes a memory file it created; PostgreSQL
checks inside its transaction).

PostgreSQL also refuses a negative `createdRev` (as `Corrupt`), which embedded stores. That is outside rows 18 to 22
and is left for [#4539](https://github.com/lushly-dev/afd/issues/4539).

On 2026-12-08, on shadow-3, `cargo clippy` for both store crates was clean; `cargo test -p umbel-store-embedded`
passed, and in `umbel-store-postgres`'s `it` the `differential_archive`, `archive` and `move_stream` tests passed.
The rest of the PostgreSQL suite was not run here.

Rows 25 (embedded checks that a move's state transition is legal, PostgreSQL only compares with the states the host
passes) and 26 (whether a restore refuses live records whose keys are missing) wait for the owner. Rows 7 and 10 are
still `KNOWN` in the host-state differential.
