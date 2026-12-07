# The embedded store keeps its connections on Windows, under a lease (#4520)

- Date: 2026-12-07
- Area: phase 6, backends
- Pull request: on `t3/umbel-windows-pool-4520`

On Windows the embedded store opened a SQLite connection for every operation (#3810, for
[#3738](https://github.com/lushly-dev/afd/issues/3738)): SQLite opens its files without
`FILE_SHARE_DELETE`, so an idle connection would keep a move, a retirement or a rollback from
deleting them. Each open costs about 10 ms there, and plugin calls ran past their 25 s deadline
([#4520](https://github.com/lushly-dev/afd/issues/4520)).

`store-embedded/src/idle.rs` now keeps the idle connections of `Pool`, `MemoryPool` and `KeyFile`
on every platform. On Windows a set keeps them only under a lease, `handle.lock` held shared,
taken without waiting when its first connection is put back; one background thread closes a set
idle for 500 ms (or a quarter of its lock timeout, if less) and gives the lease back.

- Retirement, its roll-forward and a move target's `prepare` Step 0 already took `move.lock` and
  then `handle.lock` exclusively. Another process cannot refresh its sets while such a step waits,
  so the step gets `handle.lock` once they lapse. `lock_handle_exclusive` closes this process's
  own sets first.
- An import's rollback and its crash cleanup remove only files the import created under its
  exclusive `move.lock`, which no other process has opened; they close this process's sets.
- The host's undo of a failed `store-restore` or `workspace-restore` removes the files it placed,
  which the restore's own checks had opened in this process: it now calls the new
  `umbel_store_embedded::close_idle_connections` first. A `store-restore` holds `move.lock`
  exclusively throughout, so no other process opened them; a `workspace-restore` holds only the
  journal's and the projection locks, so its undo assumes no other process used a space being
  restored, and one that did would leave its files for up to 500 ms longer than before.
- Two key-file reads (`keys_integrity_check`, the erasure outbox's `unremoved_markers`) now run
  under `move.lock`, as every other one does.

Pooling alone left one connection opened per operation, and under the ideas plugin's own test load
a 64-idea capture still passed 25 s. The move gate and the host's identity probe read each
database's `meta` by path, to catch a connection that outlived its file's name. On Windows an open
file cannot be deleted, renamed or replaced, but a link on its path can be pointed elsewhere. So
each set notes the identity (volume and file index) of the file its connections opened
(`Idle::connect`), and while the path still names that file (`idle::is_file_at`) the gate takes the
operation's own connection as the file at the path, and a read by path borrows an idle connection
to it before it opens one (`idle::with_idle_connection`). Checking the identity costs one handle
open, far less than a SQLite connection.

On Linux and macOS nothing changes: connections are kept as before, with no lease and no thread.
Tantivy readers still open per operation on Windows: the timed tests make no index reads, and a
cached reader would keep segment files mapped. PostgreSQL (D245 (d)) holds no files in the space
directory, so it does not need this.

The limit: a step whose `store.lock_timeout_ms` is shorter than another process's idle time answers
`Busy`, as it does beside a live snapshot. Processes on one workspace share the setting, so this
needs a deliberately shorter timeout; prompt release across processes is
[#4578](https://github.com/lushly-dev/afd/issues/4578).

Verified on Windows 11 (Hero), 2026-12-07, with `TMP`, `TEMP` and `TMPDIR` set to an owner-only
folder (Hero's own temp folder grants other accounts access, which Umbel's key-file checks refuse):

- `admin_review::retire_deletes_the_files_while_another_process_keeps_the_space_open_and_idle`,
  new: a child process uses the space's documents, memory and key file and stays open, idle, while
  this process retires it; every file is deleted. With the lease turned off it fails with OS error
  32 on `store.sqlite3`.
- `commands::backup_files::tests::undo_removes_a_restored_database_the_checks_left_open`, new:
  without the close it fails, the database left in place.
- `ideas_first_use::staging_500_and_applying_250_on_the_page_are_timed`, release build. #4520
  reported 51.6 s to stage 500 unpooled and 16.7 s pooled; on `main` here a call passed its 25 s
  deadline (`OUTCOME_UNKNOWN`). Pooling alone staged 500 in 15-17 s and applied 250 in 9.4-10.5 s.
  With the meta reads on open connections, on a quiet machine: 2.9-3.2 s and 1.7-2.0 s. With the
  identity check, interleaved with the path-only check while other work held about 45% of the
  CPU: 4.1-5.0 s and 2.2-2.7 s, against 4.8-5.9 s and 2.8-4.0 s, so the check costs nothing
  measurable.
- The link tests in `move_gate_tests.rs`: a `store/` link pointed at another store, a `store/` link
  replaced by a plain directory holding one, and the space directory's own link pointed at another
  space. Each refuses the retained handle's document read (rule 2) and memory read (rule 3).
- `umbel.yml`'s and loam-os's local steps on the final code: the Umbel workspace 3536 passed, 0
  failed, 18 ignored (benchmarks and tests that need a prebuilt binary), with every test #4130
  lists passing; `umbel-store` and `umbel-store-embedded` 528 passed, 1 ignored; loam-os 374
  passed, 7 ignored. Formatting and clippy are clean in both.
