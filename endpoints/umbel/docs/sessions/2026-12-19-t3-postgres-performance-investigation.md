# Map the sustained PostgreSQL throughput decay before profiling it (#5412)

- Date: 2026-12-19
- Area: phase 6, backends
- Pull request: [#5415](https://github.com/lushly-dev/afd/pull/5415), on `t3/postgres-performance-investigation`

[#5412](https://github.com/lushly-dev/afd/issues/5412) records the exit test's `plugin-list`
throughput falling from about 405 to about 135 cmd/s across 15 back-to-back bursts on an idle
`shadow-3` (head `569ebcbc6`, PostgreSQL 16.16, release builds), both before and after
[#4754](https://github.com/lushly-dev/afd/pull/4754). This session read that evidence and the code
and wrote a falsifiable profiling plan. It measured nothing and changed no code. The host was
loaded (1-minute load 5.9) and the [#4422](https://github.com/lushly-dev/afd/issues/4422) rerun
was building there. The Factory Manager agreed to the plan
([comment](https://github.com/lushly-dev/afd/issues/5412#issuecomment-7866650008)) and set the
host window: `shadow-3`'s first naturally idle window after the #4422 rerun's session confirms it
has finished or released the host. The #4422 idle-host run, its host window and its working files
are left as they are, and its comparison is not repeated.

## What the existing bursts show

The analysis uses runs 1 A, 2 B, 3 B and 4 A from the issue's table, which does not give the
runs' date. Run 5 A emitted all 15 bursts but failed the journal-count assertion, so it is kept
apart (see the last section). Each burst is 1,280 calls from 64 callers on one token and one
address. Successive bursts start within 0.01 s of the previous burst's end, so the reciprocal of
a burst's rate is its elapsed time per completion. That is an inverse of aggregate throughput,
not the latency of any one request, which with 64 callers in flight is much longer.

Row counts below are at each burst's midpoint, counted from burst 1, and leave out the 64
warm-up calls and the test's earlier setup calls.

| Bursts | Elapsed | Rows in each key's 60 s window | Journal rows so far | Elapsed time per completion |
| --- | --- | --- | --- | --- |
| 1-2 | 0-6 s | 640-1,920 | 640-1,920 | about 2.4 ms |
| 7 | about 25 s | 8,320 | 8,320 | about 3.6 ms |
| 12 | about 55 s | 14,720 | 14,720 | 5.0-5.7 ms |
| 13-15 | 61-89 s | 16,000 falling to 10,100-12,800 | 16,000-18,560 | 5.9-8.0 ms, about 7.3 ms median |

Until 60 s nothing expires, so the window and the journal hold the same number of rows and these
bursts cannot tell the two apart. From burst 13 the oldest limit rows expire and purges begin.
The window shrinks by about a quarter, but the time per completion does not fall back. A
straight-line fit over the 59 bursts (run 1 A burst 8, a lone dip to 140 cmd/s, excluded) gives:

- against rows in the window: 1,643 µs + 299 µs per 1,000 rows, R² 0.68;
- against journal rows so far: 1,527 µs + 288 µs per 1,000 rows, R² 0.88.

A second 15-burst set, recorded on 2026-12-19 at head `8c87fda87` by the #4422 rerun's session
and not on the issue, gives the same picture. Fitting its clean runs 1 A, 3 B, 4 A and 5 A gives
R² 0.66 against the window and 0.84 against the journal, with about 7.2 ms per completion at
bursts 13-15. That set's run 2 B, hit by outside load, and its run 1 A burst 5 are left out.

The fits are descriptive, not attribution. The two regressors are the same until 60 s, and after
60 s purges begin, which adds work of its own (below). So the flattening at bursts 13-15 is not
evidence for or against a window cost, and the better journal fit does not name a cause.
Attribution comes from the counter deltas and controls in the plan.

## What one call does

Read from the code, not measured. The test runs two Umbel server instances on one database.

- **Two count limits.** Layer 3 (`ip_requests_per_minute`) and layer 6 (`calls_per_minute`) are
  separate `SlidingLimit`s (`src/surfaces/http/layers.rs`). Each has its own per-process drain,
  which decides up to 256 waiting requests in one `LimitStore::hit_all` transaction (D216). Both
  keys see every call here.
- **Inside one such transaction** (`PgLimitStore::decide`, `store-postgres/src/state/limits.rs`):
  `share_state_head`, then a `pg_advisory_xact_lock` for each key in the batch, held to commit.
  Under that lock it loads the key's verified window. On the cache's fast path,
  `prepare_fast_path` or `finish_fast_path` (`limits_cache.rs`) copies every cached row of the key
  into a `Vec` while holding the cache-wide `Mutex`, once per batch. `eval_hit_admission`
  (`limits_batch.rs`) then filters that `Vec` once per request, outside the `Mutex`. The
  database side of the fast path is the documented O(log n + delta) scan on
  `(key_lookup, write_xid, id)`.
- **Once rows expire.** A transaction that writes also purges up to `PURGE_BATCH` (64) expired
  rows per counted write. Only a transaction that deletes fires the `AFTER DELETE` trigger, which
  advances `limit_delete_gen` for the keys' buckets: 256 buckets on the first byte of
  `key_lookup`, so two keys may share one. A purge by one instance breaks the other instance's
  cached watermark, so that instance falls back to the index-only `(id, write_xid)`
  reconciliation over every row of the key, with `lookup_matching_xids` under the cache `Mutex`.
  That is O(window) database and lock work, which starts only after 60 s.
- **The read limit.** The caller is a non-operator in a hosted mode, so the read-limit
  middleware (`src/shared/read_limit.rs`, `read_bytes_per_minute`, default 64 MiB) also calls
  `bytes_admit` and `bytes_add` on `limit_bytes`. They follow the same copy, filter and purge
  pattern on a byte window.
- **The journal** (`[journal] reads = "all"`). `plugin-list` is read-only and names no space, so
  its append inserts a `journal` row and nothing into `events`, `event_heads` or the GIN index on
  `events.access`. Appends that arrive together share one group-commit transaction of up to 64
  entries (`events_batch.rs`), which updates the single `head` row once per batch. `journal` is
  not trimmed during the test.

## Hypotheses

- **H1, window copy and filter.** The time per completion grows with the rows in the windows:
  the per-batch copy under the cache `Mutex` and the per-request filter, both inside the advisory
  lock that serializes a key across both instances.
- **H2, journal growth.** It grows with the rows in `journal` and its indexes.
- **H3, dead row versions.** Updates to `head` (per journal batch) and, after 60 s, to
  `limit_delete_gen` (per purging transaction) leave dead versions that each access walks until
  HOT pruning or autovacuum removes them. `head` is also locked at once by the limit transactions'
  `FOR KEY SHARE` and the journal's `FOR NO KEY UPDATE`, from both instances, which creates
  MultiXacts on it.
- **H4, peer-purge reconciliation.** After 60 s, each instance's purges push the other into the
  O(window) reconciliation, so bursts 13-15 do not recover as the window shrinks.
- **H5, background spikes.** Autovacuum or a checkpoint explains isolated dips (run 1 A burst 8,
  run 5 A burst 13), not the trend.

## Profiling plan

**Setup.** Every experiment uses local synthetic fixtures: a disposable `initdb` cluster in a
private `TMPDIR`, with PostgreSQL 16's `bin` on `PATH`, started for the run and removed after it.
The cluster is configured with `shared_preload_libraries = 'pg_stat_statements'` and runs
`CREATE EXTENSION pg_stat_statements`. Patches that change the burst count, add a pause, seed rows
or read testkit counters stay in the experiment's scratch copy and are never committed. The
committed test keeps `BURSTS = 3`.

**Host and permissions.** Runs happen only within the window the Factory Manager set: idle means
a 1-minute load under 2.0 and CPU busy under 5%, with no overlap with the #4422 comparison while
it waits or runs, and no reservation or interruption of other work. Profiling is unprivileged and
process-local. A counter or profile the host does not allow is reported as unavailable, without
changing any host setting.

**Counters read after every burst, in every experiment:**

- `pg_stat_user_tables` deltas (live and dead rows, updates, HOT updates, autovacuum and vacuum
  counts and times) for `head`, `journal`, `limit_hits`, `limit_bytes` and `limit_delete_gen`;
- table and index sizes for the same tables;
- `pg_stat_statements` mean and total time per statement, with the advisory-lock `SELECT`, the
  reconciliation scan, the purge `DELETE`, the `journal` insert and the `head` update tracked
  separately;
- checkpoint counters and `pg_stat_slru` (MultiXact members and offsets);
- the limit store's testkit counters per instance: `verify_rows`, `digest_fast_path_hits`,
  `reconcile_fallbacks` and `fast_path_delta_rows`;
- the D216 batch sizes each drain decided, so per-batch costs can be divided into per-request
  costs.

| Experiment | What it does | Reading |
| --- | --- | --- |
| E1, pause | 15 bursts, a 65 s idle gap so the window empties, then 4 bursts | The first burst after the gap pays the purge backlog and peer reconciliations, so it is judged only with the purge and reconciliation counters. H1 or H4 predicts that bursts 2-4 after the gap, once the counters show the backlog cleared, come back to the run's own bursts 2-4 (about 355-390 cmd/s). H2 predicts no recovery. H3 predicts recovery only if the dead row counts on `head` or `limit_delete_gen` fell in the gap, by vacuum or by HOT pruning, which moves no vacuum counter. |
| E2, seeded journal | append 20,000 `journal` rows straight through the store's append path, bypassing HTTP and the limit layers so no window rows exist, then `VACUUM` `head`, then 3 bursts at once | Seeding churns `head`, so the vacuum is the control for H3; `head`'s vacuum and dead row counts are read between the seed and burst 1. H2 predicts burst 1 at 6 ms per completion or more. H1 predicts burst 1 near 2.4 ms. A second run without the vacuum, checked for no autovacuum in between, gives the H3 effect as the difference. |
| E3, window cost alone | `hit_all` on one key in one process, with 0 to 20,000 cached rows and batch sizes 1, 16, 64 and 256; times the `Mutex` copy, `eval_hit_admission` and the whole `decide` separately | Gives the window's per-request cost at each batch size, compared with the observed 299 µs per 1,000 rows (about 0.3 µs per row). Both keys' copies take the one cache `Mutex` of their process, so their costs add; each key's filter runs on its own drain, so filters do not add. H1 meets the decision rule below if the two copies plus one filter, at the batch sizes the bursts recorded, reach half of that, about 0.15 µs per row. |
| E4, two instances, counters only | the 15 bursts as recorded, with the counters above | H1 predicts a growing advisory-lock wait while the statements inside the lock (the `limit_hits` insert, the purge `DELETE`, the reconciliation scan) and `reconcile_fallbacks` stay flat, and flat `journal` and `head` statement times. H2 predicts the `journal` insert's time growing with its rows. H3 predicts dead rows on `head` or `limit_delete_gen` growing until a vacuum. H4 predicts `reconcile_fallbacks` and the reconciliation scan's time rising from burst 13. |
| E5, profiles | `perf` on-CPU and off-CPU profiles of one instance at burst 2 and burst 14 | H1 predicts the growth on CPU in the copy and filter frames. Off CPU, a whole limit transaction parks in one `block_on`, so the profile separates only the limit path from the journal append path; E4's statement times say which statement the waits are on. |

The fix is chosen from the measured attribution, not from the fits. A change is proposed only
for a cause that accounts for at least half of the growth in time per completion from burst 2 to
burst 14. Its measured numbers and the proposed change are recorded on the issue before any code
changes. Whatever the result, the 3-burst CI floor (200 cmd/s) and target (300 cmd/s), the
journal-count assertion and every refusal path stay as they are.

## Kept apart: run 5 A's journal count

In the issue's table, run 5 A emitted all 15 bursts and then failed the post-burst assertion with
19,232 journaled commands against 19,264 expected (15 x 1,280 + 64 warm-up calls). It is 32 short,
half of one round of 64 callers. The 2026-12-19 set reports its own run 5 A exiting 0. That is a
correctness question about the journal count, not throughput. The Factory Manager filed it as
[#5413](https://github.com/lushly-dev/afd/issues/5413), and this plan does not investigate it.
