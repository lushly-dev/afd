# Verified limit windows survive a keyring reload that retires no key

- Date: 2026-12-09
- Area: phase 6, backends
- Pull request: [#4754](https://github.com/lushly-dev/afd/pull/4754), on `t3/umbel-window-cache-keyset-epoch`

Every 30 s keyring reload emptied every limit window cache, so each host re-fetched and AEAD-re-verified
its full windows at once: the dip at bursts 6 and 7 of the phase 6 exit throughput test
([#4422](https://github.com/lushly-dev/afd/issues/4422)). The window caches were stamped with the keyring
cache's `(generation, reconcile_epoch)`, and `reconcile_epoch` advances on every periodic live-set
reconciliation, including one that finds nothing changed.

Built as the owner's approach on the issue (2026-12-07) lays out: `KeyringCache` keeps a key-set epoch that
advances on everything that advances `reconcile_epoch` except a same-generation reconciliation that loses
nothing (no cached epoch key dropped by `retain`, no epoch from the previous reconciliation's live set
missing), and on a `state_lookup` pair republished at the same generation with different bytes. The window
caches are stamped with `(generation, keyset_epoch)`. The approach's argument for the erasure bound was
checked against the code on `main` before building, and held. The first review added three things:
`bytes_admit` retries when a reconciliation withdrew the pair between its two keyring checks, `sha2` builds
with `zeroize`, and idle expiry erases the pair's digest.

Verified on 2026-12-09 on shadow-1: the new unit tests in `keyring/cache_tests.rs` and
`state/limits_cache_tests.rs`, and the PostgreSQL tests in `store-postgres/tests/it/limits_window.rs` (a
window stays on the fast path across a reload; after its epoch key row is deleted out of band, no admission
started `reload_interval` later succeeds and the next re-fetches and fails closed; a mid-admission
reconciliation makes `bytes_admit` reload the pair). Each was seen failing with the old stamp. `pnpm verify`
passed except Loam OS's two `--locked` steps, which refused its stale lockfile; with the lockfile updated
they passed by hand.

Statement logs, measured: one logged run of each build (`main` as A, this change as B, release builds, PostgreSQL 16,
every statement logged) on a loaded host (1-minute load 17 to 35). The keyring reconciled at 28-29 s, 58-60 s and 89 s
in both. At those marks A re-fetched whole windows, `SELECT ... WHERE id = ANY($1)` statements of 6,100 to 15,300 ids
on `limit_hits` and `limit_bytes` (37,000 ids in second 58 alone); B's largest single fetch in the whole run was 95 ids,
and no second near a mark exceeded 650. Over the run A fetched 160,000 window rows and B 33,000.

Not done: the throughput half, the interleaved A/B of the phase 6 exit throughput test (15 bursts, runs ordered
A B B A A B B A) on a quiet host, to show bursts 6-7 no longer dip. The runner waited six hours for a 1-minute load
under 2 on two checks in a row; it got one pair (A, then B) before the host's load rose to 7-35 for the rest of the
night. Per-burst cmd/s, with the logged pair for comparison:

| Run | Load during | Bursts 3-5 | Bursts 6-7 | Bursts 13-15 |
|-----|-------------|------------|------------|--------------|
| A, unlogged | 5.7 (median) | 312 | 304 (-2%) | 128 |
| B, unlogged | 5.6 (median) | 255 | 234 (-8%) | 153 |
| A, logged | 17-35 | 338 | 320 (-5%) | 152 |
| B, logged | 31-34 | 323 | 279 (-14%) | 147 |

Under that load neither build shows the bursts 6-7 dip the issue reports, and both fall by 40-63% over bursts 11-15,
so the figures do not separate the builds (the unlogged pair ran at the same median load; the logged B ran under
the heavier one). The issue stays open until a quiet-host A/B is recorded here.
