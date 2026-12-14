# Umbel on Windows: idle lease reaper clock and equal-timeout retire headroom (#5196)

- Date: 2026-12-14
- Area: every other area
- Pull request: #5228

#5196: `admin_review::retire_deletes_the_files_while_another_process_keeps_the_space_open_and_idle`
failed in the Windows plugins job with `StoreError::Busy` at `admin_review.rs:908` when both
processes used `opts()` (`lock_timeout_ms = 2_000`).

Reproduced on native Windows under 1-CPU load (`ProcessorAffinity = 0x1`, 96 concurrent
parent/child pairs) and traced across `move.lock`, `handle.lock`, `ConnectionLimit`, and the
child's idle reaper:

- `move.lock` (`lock_space_exclusive`) always succeeded in 0-5 ms (1 attempt).
- `handle.lock` (`lock_handle_exclusive`, `admin.rs:747`) was the first failing step, returning
  `StoreError::Busy` after exhausting the 2 000 ms wait. `ConnectionLimit` (`limit::enter`) was
  never reached.
- The child released its three `handle.lock` leases (`store.sqlite3`, `memory.sqlite3`,
  `memory.keys`) in 2 045-2 403 ms under load: the 500 ms `idle_for` wait plus reaper scheduling
  delay and synchronous `FULL` SQLite WAL checkpoints on closing `store.sqlite3` (293-1 458 ms)
  and `memory.sqlite3` (3-198 ms). Under 4-CPU load alongside three full `it` runs, `handle.lock`
  wait ranged from 461 to 760 ms on local NVMe.

Changes:

- `endpoints/umbel/store-embedded/tests/it/admin_review.rs`: both parent and child in
  `retire_deletes_the_files_while_another_process_keeps_the_space_open_and_idle` now share
  `shared_opts()` (`StoreOptions::default()`), keeping equal timeouts (#4578), the 500 ms Windows
  idle lease, and every file-deletion assertion while giving loaded Windows runners realistic
  headroom past the 500 ms lease for reaper scheduling and WAL checkpoints. This timeout change
  is the primary fix for the 2 000 ms exhaustion under load.
- `endpoints/umbel/store-embedded/src/idle.rs`: updated the module doc to note that the deleter's
  `handle.lock` wait also covers closing the other process's connections (including any WAL
  checkpoint on last close), so heavy load can still answer retryable `Busy` with equal timeouts.
  As an incidental cleanup, `Reaper::run` now reads `Instant::now()` per set through `lapse_pass`
  and skips a zero-duration condvar wait when the next deadline is already past, with unit test
  `idle::tests::a_slow_close_in_one_set_does_not_defer_another_set_already_due`.

Verified on 2026-12-14 on Windows:

- `cargo fmt --all --check` and `cargo clippy --locked -p umbel-store -p umbel-store-embedded
  --all-targets -- -D warnings`: clean.
- `cargo test --no-fail-fast --locked -p umbel-store -p umbel-store-embedded`: `umbel-store` 105
  unit + 50 integration passed; `umbel-store-embedded` 84 unit (including 10 `idle::tests`) + 340
  integration passed, 1 ignored.
- 480/480 passes across 5 rounds of 96 concurrent parent/child pairs pinned to 1 CPU (measured
  with both the shared default timeout and the reaper cleanup together).
- `node scripts/check-doc-lines.mjs`: passed (329 documents).
- `pnpm check`: 30 of 31 lefthook checks passed; only `lint` (`biome check .`) failed due to an
  unrelated untracked nested `stronghold/web/biome.json` in this workspace.
- Not run locally (covered by CI): full `umbel.yml` workspace, wasm/mounted/conformance suites,
  `specimen.yml`, `loam-os`, and Linux/macOS/PostgreSQL legs.
