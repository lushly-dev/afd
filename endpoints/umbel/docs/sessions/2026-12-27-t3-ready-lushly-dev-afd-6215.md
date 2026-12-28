# Umbel tests: keep throwaway PostgreSQL servers in memory and limit concurrency

- Date: 2026-12-27
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-6215` (Closes [#6215](https://github.com/lushly-dev/afd/issues/6215))

Reduced disk I/O and server fan-out in Umbel's PostgreSQL test suites without changing Umbel
itself, CI's job list, or any time limit:

1. **`umbel-testkit-pg` (`/dev/shm` + `UMBEL_PG_TMPDIR` + non-durable defaults)**:
   - On Linux, `PgCluster` now creates throwaway cluster folders in `/dev/shm` when it exists, is
     writable, and has at least 4 GiB free (probed via `rustix::fs::access` and `statvfs`, zero
     `unsafe`), falling back to `std::env::temp_dir()` otherwise. `UMBEL_PG_TMPDIR` overrides both.
     macOS and Windows keep the normal temporary folder unless `UMBEL_PG_TMPDIR` is set.
   - By default, `initdb` runs with `--no-sync` and `postgresql.auto.conf` sets `fsync = off`,
     `synchronous_commit = off`, and `full_page_writes = off`.
   - `PgClusterOptions::with_durable(true)` keeps PostgreSQL's default durability settings
     (`fsync = on`, `synchronous_commit = on`, `full_page_writes = on`), omits `--no-sync`, and
     uses the normal disk temporary folder (unless `UMBEL_PG_TMPDIR` is set).
2. **`umbel-testkit-pg` (per-process concurrency limiter)**:
   - Added a FIFO `ClusterGate` capping concurrent clusters per test process at 8
     (`DEFAULT_MAX_CLUSTERS`, overridable with `UMBEL_PG_MAX_CLUSTERS`), releasing each permit
     only after the postmaster stops and its temp directory is removed.
   - Added `PgCluster::start_many` / `PgCluster::start_many_with` (atomic multi-slot acquisition)
     and `PgClusterOptions::with_concurrency_exempt(true)` (for mid-test extra clusters while
     still counting toward active clusters), preventing hold-and-wait deadlocks.
   - Updated multi-cluster call sites across `umbel-testkit-pg`, `umbel-store-postgres`, `umbel`,
     and `umbel-first-party` tests to take clusters in one call or mark late extra clusters exempt.
3. **Speed and durability-settings tests kept durable**:
   - `endpoints/umbel/first-party/tests/it/exit_backends/shared_machines.rs`
     (`point5_shared_machines_hosted_flows_nonces_refusals_and_throughput` via
     `SharedPgDeployment::start_durable`) — measured 271.5 / 334.3 / 331.6 cmd/s on PG 16.
   - `endpoints/umbel/store-postgres/tests/it/limits_async_commit.rs` (both D244 tests via
     `setup_hardening_env_durable`).
   - `endpoints/umbel/store-postgres/tests/it/event_batching.rs`
     (`journal_append_enforces_synchronous_commit_local_and_honors_queue_timeout` via
     `setup_hardening_env_durable`).
   - `endpoints/umbel/store-postgres/tests/it/memory_lookup.rs`
     (`measure_exit_scale_memory_recall_latency` via `setup_memory_space_durable`).
   - `endpoints/umbel/store-postgres/tests/it/cache.rs`
     (`prefix_timing_and_hidden_term_invariance_measurement` via `TestEnv::start_durable`).
   - Checked `endpoints/umbel/tests/it/limits_throughput.rs` (uses embedded SQLite, not PostgreSQL).

Measured before vs. after on PostgreSQL 16.16 (Linux, `/proc/diskstats` `nvme0n1` sectors written
× 512, pre-built test binaries):
- `umbel-testkit-pg --test it` (same 7 original tests): `27.76s -> 4.51s` (`6.2x` faster),
  host disk writes `2,014,023,680 B (1,920.7 MiB) -> 9,453,568 B (9.0 MiB)` (`-99.5%`).
- `umbel-store-postgres --test it -- connect::` (11 tests): `26.33s -> 12.84s` (`2.1x` faster),
  host disk writes `1,070,751,744 B (1,021.1 MiB) -> 42,037,248 B (40.1 MiB)` (`-96.1%`).

Verified on 2026-12-27 with `cargo fmt --all --check`, `cargo clippy --locked` across
`umbel-testkit-pg`, `umbel-store-postgres`, `umbel --features store-postgres`, and
`umbel-first-party --features store-postgres`, full `umbel-testkit-pg` + `umbel-store-postgres`
(11 + 10 + 130 + 339 passed), `umbel --features store-postgres` PG integration groups,
`umbel-first-party --release` `exit_backends::` (19/19 passed), and `pnpm check`.
