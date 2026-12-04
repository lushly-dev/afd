# CI bug sweep: the Windows store job's WAL test and dead code

- Date: 2026-12-04
- Area: phase 6, backends
- Branch: `t3/fix-ci-bug-sweep` (#4067)
- Issues: [#3952](https://github.com/lushly-dev/afd/issues/3952); filed
  [#4057](https://github.com/lushly-dev/afd/issues/4057),
  [#4070](https://github.com/lushly-dev/afd/issues/4070),
  [#4071](https://github.com/lushly-dev/afd/issues/4071)

**The WAL checkpoint test on Windows (#3952).** Since #3810 the embedded store's pool keeps no
idle connection on Windows, so SQLite checkpoints and deletes the write-ahead log when each
call's connection closes, and `checkpoint_truncates_the_wal_and_is_best_effort_beside_a_reader`
never saw a log with bytes in it. The test now holds a connection that has read once: in WAL mode
that keeps a shared lock on the database file, so the closing connection cannot delete the log,
and since it holds no transaction the TRUNCATE checkpoints still empty it.

**Dead code on Windows.** After 3b3a6226d moved every index call to `with_open_locked`,
`IndexSlot::with_open` was used only on Unix, and `IndexSlot.space_dir` was read only by its
Windows branch, so the scheduled Windows job's clippy (`-D warnings`) refused both before any test
ran. Each caller already takes the shared move lock itself. `with_open` is now Unix-only and the
field is gone.

**Left open.** Two macOS failures in a dispatched run of the same workflow are filed:
`doctor_stores::memory` finds `-wal` and `-shm` without the Time Machine exclusion (#4070), and
the store-postgres `sorted_id_cache` test relies on a 90 ms sleep (#4071). #4057 is a
`journal_required` move-lock test that failed once under local load.
