# Fix Windows ExitProcess TLS-destructor deadlock on Umbel shutdown (#4696)

- Date: 2026-12-14
- Area: every other area
- Pull request: [#5340](https://github.com/lushly-dev/afd/pull/5340), on `t3/windows-shutdown-eof-fix`

Closes [#4696](https://github.com/lushly-dev/afd/issues/4696) following the native Windows
diagnosis in issue comment 7711948651; keeps [#5170](https://github.com/lushly-dev/afd/issues/5170)
separate.

- Added `endpoints/umbel/windows/src/process.rs` (`cancel_stdin_io` via `CancelIoEx` on
  `STD_INPUT_HANDLE` and `terminate_current_process` via `TerminateProcess(GetCurrentProcess(),
  status)`), keeping all Windows FFI inside `umbel-windows` (using the existing `Win32_System_IO`
  feature on `windows-sys` 0.61 with no `Cargo.lock` change).
- Updated `umbel::cli::run_process` (`endpoints/umbel/src/cli/process.rs`, shared by every Umbel
  binary and `loam-os`) on Windows to cancel any pending synchronous stdin `ReadFile` on
  `serve || interrupted`, join Tokio worker and blocking threads with `shutdown_timeout(2s)` while
  tracking live threads, wait for Windows mounted-plugin runtimes, flush stdout/stderr, and fall
  back to `terminate_current_process(code)` (with a `tracing::warn!` diagnostic on stderr) only if
  any runtime thread fails to join within the budget. Unix/macOS preserves the existing
  `shutdown_background()` / `shutdown_timeout(2s)` branch and `store-postgres` teardown unchanged.
- Updated `MountRuntime` (`endpoints/umbel/src/plugins/mounted/client.rs` and
  `endpoints/umbel/src/plugins/mounted/windows_teardown.rs`) on Windows to track live instances and
  sync/async teardowns under a unified `Tracker::outstanding` count with `OutstandingGuard` and
  `wait_for_mount_runtimes_exit`, eliminating the `shutdown_background()` TLS-destructor race for
  servers hosting mounted plugins.
- Added bounded subprocess tests in `endpoints/umbel/tests/it/process.rs` (with `wait_within`,
  `finish_within`, and `wait_and_drain` in `endpoints/umbel/tests/support/process.rs`, removing the
  discarded `stdout.recv_timeout(0)` read from `wait` and `wait_within`):
  - `process::stdio::repeated_debug_stdio_clean_eof_exits_promptly_without_deadlock` (proven
    `failed-as-expected` against base `2a47d19cfaf1` via `report-test-changes.mjs --prove-added`).
  - `process::stdio::console_interrupt_stops_stdio_server_with_open_stdin_and_exit_code_0`
    (Windows `ctrl-c` and `ctrl-break` with stdin open, asserting exit code 0, clean stdout,
    flushed `DEBUG` stderr logs, and no forced-termination warning).

Verified 2026-12-14 on Windows (Node 26.13.1, Cargo 1.100.0): `cargo fmt --all --check`,
`cargo clippy --locked` across `umbel-windows`, `umbel` (`--all-targets`, `--no-default-features`,
`--features cli`, `--features mounted`), and `loam-os` (`--all-targets`); `umbel-windows` unit
tests (11 passed); `MountRuntime` Windows teardown unit test (1 passed); `umbel` `process::`
(24 passed), `binary_exits::` (1 passed), and mounted plugin tests; 20 consecutive stress runs
(2,560 clean-EOF debug stdio + 160 open-stdin console-interrupt subprocesses, 0 hangs); `loam-os`
`binary_exits::` (1 passed); `pnpm check` (30/31 passed; only `biome check .` failed on the
unrelated untracked `stronghold/web/biome.json` directory). Linux/macOS, `wasm32-wasip2`,
PostgreSQL backend suites, Loam web, and Specimen run in CI.
