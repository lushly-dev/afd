# Umbel bug sweep: memory WAL keeps its backup exclusion, live workspace backups say so

- Date: 2026-12-04
- Area: every other area
- Branch: `t3/umbel-bug-sweep` (its second session that day; the first is
  [2026-12-04-t3-umbel-bug-sweep.md](2026-12-04-t3-umbel-bug-sweep.md))
- Issues: [#4070](https://github.com/lushly-dev/afd/issues/4070),
  [#4251](https://github.com/lushly-dev/afd/issues/4251); looked at and left open:
  [#4123](https://github.com/lushly-dev/afd/issues/4123),
  [#4022](https://github.com/lushly-dev/afd/issues/4022),
  [#1175](https://github.com/lushly-dev/afd/issues/1175)

**The doctor found `memory.sqlite3-wal` unmarked on macOS (#4070).** The Time Machine exclusion is
an extended attribute of a file. A writer's pool sets it once, on its first write, on the
database, its WAL and shared-memory files and the key file. In
`doctor_stores::memory::the_seven_memory_checks_on_an_unwritten_and_a_written_store`, the write
gives the space a store id. The host's store cache then sees that the id on disk differs from the
cached one and drops the writer's pool. Closing its last connection makes SQLite delete `-wal` and
`-shm`, and the doctor's new pool, which only reads, creates them again without the mark. The
cache drops the old store before it opens the new one, so the failure needs nothing else; why it
showed only on some runs is not established (a caller still holding the old store, or the doctor's
own opens, may keep the files open). Every connection `memory/pool.rs`'s `connect` makes now sets
`SQLITE_FCNTL_PERSIST_WAL` (through rusqlite's safe `file_control`, so no new `unsafe`) and
`journal_size_limit = 0`: the last connection to close keeps both files and, because of the limit,
truncates the WAL to nothing, so the marked files stay and no frame that may hold erased text is
left in the WAL; the limit also trims it at the first commit after each WAL reset. Read-only opens
cannot checkpoint and so never delete the files. Three read-write opens of `memory.sqlite3` went
through the documents store's `connection::connect` instead, without the setting, and now use the
memory one: the freeze-mark sync that every documents-store open runs
(`move_state::sync_memory_frozen`), which is on the doctor's path and was found by the focused
review pass, the auxiliary import in `move_aux.rs` and `move_retire.rs`.

**`workspace-backup` while a server serves (#4251).** A `single`-mode `serve` holds
`state/locks/single-serve.lock` shared while it runs. `workspace-backup` now tries that lock
exclusively without waiting, before and after it copies, and creates no lock file
(`state::single_serve_running`); a `store-move --state`, which holds it exclusively, reads the
same. If a server held it at either check, the result carries
`serving: true` and a `BACKUP_WHILE_SERVING` warning, and the backup still succeeds. A
`shared`-mode server or a scheduled CLI job is not detected. The `v1` manifest schemas
forbid extra properties, so the manifest does not record it. `store-backup` is unchanged: it
already writes its archive from one consistent snapshot without freezing writes. The hosted
install guide's backup step 1 says what the warning means, and `store-restore`'s refusal of a
space that is not empty now names the `-wal`, `-shm` and `-journal` files, which a stopped
server now leaves behind.

**Left open.** #4123 needs `JournalRange.last` in the Rust `afd` crate. #1597 adds it, and the
factory holds that work (PR #3686 closed for the lane to reopen). #4022 needs release-mode
runs at 25,000 and 100,000 records on a run machine, as its 2026-12-04 comment says. #1175: none of the
8 failed `umbel.yml` runs since that day's earlier scan carries the handshake failure.

Verified on 2026-12-04 on Linux (Hero). The new
`the_wal_and_shared_memory_files_outlive_a_writers_close` failed on `main`'s `pool.rs` (the WAL
was gone after the writer closed), failed again once it also opened the documents store after the
writer, until the freeze-mark sync used the memory connection, and passes with both. The whole
`cargo test -p umbel-store-embedded` suite passed, as did
`a_workspace_backup_taken_while_a_server_serves_says_so` in `umbel`'s `store_commands`.
`archive::refusing_non_empty_memory_only_embedded_target_creates_no_store_db` listed memory's
sidecar files before the restore but not after it, and the now-persisting WAL failed it; it leaves
them out of both listings now, and `umbel`'s `archive::` tests passed (14). In a run of all of
`umbel`, `umbel-first-party` and the memory-using plugins under a load average of 20 to 25, the
component and mounted tests failed for want of the wasm fixtures this machine had not built, and
nine knowledge `relay`/`tasks` tests and one ideas test failed; those ten passed when run alone.
The macOS test `a_reader_after_the_writer_closes_finds_every_file_marked` was not run here: it
runs in the `knowledge` job's daily macOS leg.
