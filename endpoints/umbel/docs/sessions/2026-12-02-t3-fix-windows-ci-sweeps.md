# CI bug sweep: Windows store-embedded, store-certify teardown, and macOS timing

- Date: 2026-12-02
- Area: phase 6, backends
- Pull request: [#3810](https://github.com/lushly-dev/afd/pull/3810), on `t3/fix-windows-ci-sweeps`
- Issues: [#3738](https://github.com/lushly-dev/afd/issues/3738),
  [#3761](https://github.com/lushly-dev/afd/issues/3761) (also addresses
  [#3767](https://github.com/lushly-dev/afd/issues/3767))

Fixed the Windows `umbel-store-embedded` failures and the remaining scheduled Umbel workflow
failures from run 46814405380:

- **Windows file identity for event streams (`#3738`).** Added `umbel_windows::file_id::file_id`
  calling `GetFileInformationByHandle` for `(volume_serial, file_index)` and wired it into
  `umbel-store-embedded`'s `state::events::vis::file_dev_ino` (behind the optional `sqlite`
  feature's `dep:umbel-windows`) so atomic same-length stream swaps are detected on Windows, and
  added `-p umbel-windows` to the Windows store test step in `umbel.yml`.
- **Windows retire and import rollback handles (`#3738`).** Stopped retaining idle SQLite
  connections in `Pool`, `MemoryPool`, and `KeyFile` on Windows; held `move.lock` shared in
  `Pool::write_tx`; scoped Windows `TantivyIndex` readers to each operation under `move.lock`
  shared; added a same-process `CloseHandle` registry plus cross-process `handle.lock` in
  `move_state` for `TantivyIndex`, `CheckedWriterSession`, and `EmbeddedSpaceSnapshot` (with
  re-entry-safe `try_lock` in `export_unlocked`) so retirement releases same-process handles or
  fails cleanly with `Busy` when another process pins files; called `memory.reset_cached()` before
  deleting files in interrupted-import cleanup; and dropped `dst_space` before removing
  `memory.keys` in `import_rollback.rs`.
- **`store-certify` child exit crash (`#3761` / `#3767`).** Ran `run_certify_child_cli` on a
  dedicated OS thread outside Tokio so `PgRuntime::drop` shuts down synchronously rather than
  falling back to `shutdown_background()`, and replaced `#[tokio::main]` in `src/main.rs` with an
  explicit runtime whose non-`serve`, non-interrupted runs call bounded `shutdown_timeout(2s)`
  before `std::process::exit` runs SoftHSM/OpenSSL `atexit` destructors.
- **macOS timing margins (`#3761`).** Raised `CHUNK_PAUSE` in `lane/reindex.rs` from 120 ms to
  150 ms, opened and synchronized the writer thread entry before starting the contention hold in
  `lane_rebuild.rs`, and scaled the idle-expiry keyring test in `store-postgres/tests/it/keyring.rs`
  from 120 ms / 220 ms to 300 ms / 550 ms (still strictly below `2 * interval`).

Local Linux verification ran `cargo fmt`, `cargo clippy`, `umbel-store-embedded`, `umbel` unit/CLI
tests, and the `FilesKeyring` idle-expiry test. Windows native, macOS, WebKit, and
PostgreSQL+SoftHSM suites did not run locally and remain pending remote CI on the pull request.
