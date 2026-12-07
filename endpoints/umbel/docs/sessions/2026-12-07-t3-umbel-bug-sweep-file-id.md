# Umbel bug sweep: 128-bit Windows file identities, and triage (#4588, #4578, #4539, #4284, #1175)

- Date: 2026-12-07
- Area: every other area
- Pull request: [#4614](https://github.com/lushly-dev/afd/pull/4614), on `t3/e7a7ffe1`

- #4588: every Windows check for a file replaced at its path now compares
  `umbel_windows::file_id::file_identity`, the volume serial number and 128-bit file id from
  `GetFileInformationByHandleEx(FileIdInfo)`, which ReFS keeps unique. The 64-bit `file_id` is
  gone. Callers: the move inventory, the SQLite write freeze, the PostgreSQL cleanup's snapshot and
  verified unlinks, and the visibility index, which folds the id into its two 64-bit columns.
  `open_dir_no_reparse` no longer returns the identity no caller read. On NTFS the id's high half
  is zero, so only the volume part of a stored identity changes. A move receipt written by an older
  binary therefore refuses cleanup (`Conflict`) instead of deleting: finish or settle a Windows
  state move before upgrading, or remove its leftover `projection.lock` and `events.vis.sqlite3`
  by hand. A visibility index is rebuilt. Windows tests were added in `umbel-windows`, `vis.rs`,
  `fs_cleanup` (the snapshot, both verified unlinks, now in `fs_cleanup_windows_tests.rs`), the
  state freeze (`state_stores.rs`) and `moves/inventory.rs`. SQLite opens without
  `FILE_SHARE_DELETE`, so nothing can be renamed over a frozen database; the freeze test puts a
  different file at the path instead. Windows clippy compiles all of it but
  `moves/inventory.rs` (no Windows job builds `umbel` with `store-postgres`), and the dispatched
  Windows job runs the `umbel-windows` and `umbel-store-embedded` tests (results in the pull
  request). The `fs_cleanup` and inventory Windows tests run on no CI machine and were not run on
  Windows here; both are in [#4612](https://github.com/lushly-dev/afd/issues/4612). No ReFS run.
- #4578: options weighed on the issue, recommending to document the shared timeout. Left for the
  owner.
- #4539: the sixteen Reported rows re-read (all hold, four restated), with the intended answers
  and three owner questions on the issue. No code yet; the tasks rows (6 to 8) come first.
- #4284: no recurrence on heads with #4508 (102 successful `umbel.yml` runs since). Left open for
  the owner's call.
- #1175: no recurrence in 33 failed runs from 2026-12-05 to 2026-12-07. Left open.
