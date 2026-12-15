# Umbel Windows os error 33 in `exit_hosted::person` workspace scan (#5241)

- Date: 2026-12-14
- Area: phase 5, auth and hosted
- Pull request: [#5248](https://github.com/lushly-dev/afd/pull/5248), on `t3/windows-locked-file-scan`

Fixes [#5241](https://github.com/lushly-dev/afd/issues/5241). `exit_hosted::person::forget_at_a_terminal_still_holds_after_the_person_page` panicked in `Umbel (Windows, plugins)` (run `49372277108`, job `151948529247` on PR #5207) at `endpoints/umbel/first-party/tests/it/exit_hosted/person.rs:771` with Windows `ERROR_LOCK_VIOLATION` (`os error 33`) while scanning a live workspace with `std::fs::read(&path)`.

Reproduced on native Windows against the unchanged `anywhere` scan logic (`origin/main` at `ea394b2fb755`) using a disposable `tempfile::tempdir()` file locked with `std::fs::File::try_lock()` (mandatory byte-range lock on `0..u64::MAX`, matching SQLite WAL `-shm` exclusive locks during concurrent writes/checkpoints):

- Running the unchanged scan against the locked file panicked with `scanning the workspace: The process cannot access the file because another process has locked a portion of the file. (os error 33)`, matching the CI failure text.
- Comparison with [#5062](https://github.com/lushly-dev/afd/issues/5062) (`3b630cfc`): `person_page.rs` and `person_page_gateway.rs` only scanned once at the end of each test, so stopping the server(s) and dropping the host before scanning eliminated concurrent writer locks without losing coverage. `exit_hosted::person` scans while both `serve --http` processes stay live (`confirmed_on_the_page` pre-forget control and `forget_at_a_terminal_still_holds_after_the_person_page` `"after the forget, while serving"` privacy assertion), so stopping the servers beforehand is not possible here. Skipping locked files would weaken the privacy assertion.

Changes (`endpoints/umbel/first-party/tests/it/exit_hosted/person.rs`, no production storage or CI gate changes):

- Added `read_workspace_file` (backed on Windows by `read_workspace_file_with_retry_hook`): on Windows, retries `std::fs::read` on `ERROR_LOCK_VIOLATION` (`raw_os_error() == Some(33)`) for a bounded window (80 retries at 25 ms, ~2 s max per file) and returns all other errors (including `NotFound` and persistent locks) immediately once exhausted; on non-Windows, delegates directly to `std::fs::read`.
- Factored `try_scan_workspace_with` / `try_scan_workspace` beneath `anywhere`, preserving the 5-attempt `ErrorKind::NotFound` rescan retry from the workspace root and reporting the failing file path in panics. Updated `in_shared` to read via `read_workspace_file` (continuing only on `NotFound` and panicking on persistent unreadable errors).
- Added `workspace_scan_retries_windows_lock_violation_and_fails_when_persistent` (`#[cfg(windows)]`: asserts raw `std::fs::read` gets `os error 33`, unlocks synchronously inside the first retry hook and verifies `retries == 1` and canary detection once unlocked, and verifies a persistent lock via `try_scan_workspace` fails with `os error 33` instead of being skipped) and `workspace_scan_retries_transient_not_found_and_fails_when_persistent` (all platforms: verifies transient `NotFound` rescan retry, 5-attempt `NotFound` exhaustion, and immediate failure on `PermissionDenied`).

Verified on 2026-12-14 on Windows (clean standalone delivery clone against `origin/main` `edac627ecc2f`):

- `pnpm lint` (`biome check .`): passed (4,538 files, 0 errors).
- `pnpm check`: 32 of 32 checks passed (`lint`, `skills`, `boundaries`, `doc-lines`, `tooling-tests`, etc.).
- `cargo fmt --all --check` and `cargo clippy --locked -p umbel-first-party --all-targets -- -D warnings`: clean.
- `cargo test --locked -p umbel-first-party --test it -- exit_hosted::person::`: 4 passed, 0 failed.
- `exit_hosted::gateway::gateway_mode_on_a_pinned_channel` failed on the workstation's `AppData\Local\Temp` extra-SID Windows ACL check (`WORKSPACE_CONFIG_INVALID` on `auth.gateway.keys`), verified to fail identically on unchanged `origin/main` (`edac627ecc2f`) with no access or assertion changes.
- `pnpm verify --keep-going`: aborted at preflight due to missing local `openssl` (for `loam.yml`); `wasm32-wasip2` target is also not installed locally.
- Not run locally (covered by CI): `specimen.yml`, `loam.yml`, `umbel-release-build.yml`, full `umbel.yml` workspace/wasm/mounted/conformance suites, `loam-os`, and Linux/macOS/PostgreSQL legs.
