# Phase 6 step 11 follow-up: rate-limit writes commit without waiting for the disk (D244)

- Date: 2026-12-06
- Area: phase 6, backends
- Pull request: [#4475](https://github.com/lushly-dev/afd/pull/4475)

## What was found

Exit point 5 measured 288.1 cmd/s on CI's PostgreSQL 16 leg against the 300 target (D243). A
per-statement PostgreSQL log of the 64-caller burst on PostgreSQL 16.15 (statement durations from
`log_min_duration_statement = 0`, grouped per transaction) showed the journal was not the limit.
In a 15 s window, the transactions were:

| Transaction | Count | Total ms | Commit ms | Advisory-lock wait ms |
| --- | --- | --- | --- | --- |
| `limit_hits` admission | 402 | 37,912 | 9,928 | 21,433 |
| journal batch (D242) | 322 | 14,709 | 6,829 | 0 |
| `limit_bytes` sample | 337 | 9,320 | 8,675 | 0 |
| usage (off the request path) | 188 | 6,438 | 4,427 | 8 |

Every request's two admissions (by address, by principal) serialize on one per-key advisory lock
across both instances and held it through a durable commit. With the server's
`synchronous_commit = off` (diagnostic only; the journal forces `local`), the median of four
interleaved runs on a shared host rose from about 213 to about 299 cmd/s.

## What changed

The owner decided D244 on 2026-12-06: rate-limit writes commit with `synchronous_commit = off` for
their own transaction. Because crash recovery can reuse the transaction ids and `limit_delete_gen`
values the verified window caches trust, each rate-limit transaction also reads a server start
marker and takes caches scoped to it (`store-postgres/src/state/limits_commit.rs`). Both ride on
the setup query each transaction already runs (`store-postgres/src/tx.rs`).

On PostgreSQL 16.15, a backend `kill -9` leaves `pg_postmaster_start_time()` unchanged and resets
`pg_stat_archiver.stats_reset`; a clean restart does the opposite, so the marker uses both.
`tests/it/limits_async_commit.rs` crashes a backend, moves transaction ids past the cached
snapshots, and checks the next `hit` and `bytes_admit` reconcile instead of trusting the cache.

## The change measured

Ten interleaved rounds of exit point 5 on shadow-1 (PostgreSQL 16.15, release build, load 4 to 10,
not quiet), each round the best of the test's three bursts, base `b4b160c5a` against this branch:

| Build | Median | Lowest | Highest | Rounds ahead |
| --- | --- | --- | --- | --- |
| base | 252.1 cmd/s | 225.4 | 358.8 | 3 |
| change | 298.0 cmd/s | 221.5 | 410.2 | 6 (one tie) |

The spread is wide on a shared host, so CI's PostgreSQL 16 leg is the confirming figure.

## How to reproduce the profile

Point `UMBEL_PG_BIN_DIR` at a directory of symlinks to the PostgreSQL binaries whose `postgres` is
a wrapper adding `-c logging_collector=on -c log_destination=csvlog -c log_min_duration_statement=0`
(command-line settings override the test kit's `postgresql.auto.conf`), run
`exit_backends::shared_machines::point5_shared_machines_hosted_flows_nonces_refusals_and_throughput`
in `--release`, and group the CSV log's statements per backend between `START TRANSACTION` and
`COMMIT`. Compare figures only as interleaved A/B medians on a quiet host.
