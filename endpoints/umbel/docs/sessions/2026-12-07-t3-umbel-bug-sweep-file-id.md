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

## Later, 2026-12-08

- #4612: landed in [#4641](https://github.com/lushly-dev/afd/pull/4641). Every pull request that
  reaches the host runs the Windows Clippy job, which lints `umbel` with `store-postgres`. The daily Windows job lints it too and
  runs the PostgreSQL store's `fs_cleanup` tests and the host's `moves::` tests, skipping
  `moves::guard_tests`, which starts PostgreSQL. Each test step fails when its filter matched no
  test. Building and running that code on Windows for the first time found four defects, all
  fixed there: an unused `PathBuf` import in `host_keys.rs`; unix-only imports in two keyring
  tests; the 1 GiB lock-byte test probing `0x4000_0000`, where SQLite in exclusive WAL mode locks
  only `[0x4000_0002, 0x4000_0200)`, which the test now asserts exactly; and the empty-target scan
  test writing `\` paths into `umbel.toml`. All of the #4588 Windows tests now pass on CI. Still no
  ReFS run.
- Unrelated failures met on the way, filed: [#4683](https://github.com/lushly-dev/afd/issues/4683)
  (a macOS PostgreSQL move test found its backend unreachable) and
  [#4691](https://github.com/lushly-dev/afd/issues/4691) (a Loam hosted passkey test read its
  message before it rendered, in a merge group). The macOS throughput floor
  ([#4476](https://github.com/lushly-dev/afd/issues/4476)) failed again and is noted there.
- #4539 row 26: traced (restore refuses a live record with no key descriptor; importers do not;
  a missing key file imports unreadable by design). The owner decided both importers refuse a live
  record with no descriptor and a missing key keeps importing with a warning (D248). Row 25 is the
  shared rule of #4540, not a PostgreSQL-only table. Rows 6 to 8, 10, 12, 15, 17 to 23
  and 25 were settled or built by other sessions (#4648, #4680, #4693, #4701).
- #4284: closed after a day with no recurrence (250 `umbel.yml` runs from 2026-12-07 20:40Z).
- #4578: documented by another session in #4665 (processes share `store.lock_timeout_ms`).
