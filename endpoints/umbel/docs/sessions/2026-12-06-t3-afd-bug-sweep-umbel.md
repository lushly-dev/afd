# Umbel bug sweep: two store-postgres flakes, store-check's revisions, Loam OS's disk reading

- Date: 2026-12-06
- Area: phase 6, backends
- Branch: `t3/afd-bug-sweep-umbel`
- Issues: [#4455](https://github.com/lushly-dev/afd/issues/4455),
  [#4296](https://github.com/lushly-dev/afd/issues/4296),
  [#4319](https://github.com/lushly-dev/afd/issues/4319),
  [#4447](https://github.com/lushly-dev/afd/issues/4447),
  [#4454](https://github.com/lushly-dev/afd/issues/4454)

**`Busy` at the T0 rekey (#4455).** The `@state` rekey's rotate step loads each live epoch key
through the keyring cache. The tests built that cache with a 10 ms reload interval, against 30 s
in production. The cache's idle reaper evicts its keys once that interval passes, and a key load
an eviction overlaps is retried at most three times before it answers `Busy`; the state lookup
pair has a three-attempt `Busy` exit of its own. Checked in Docker (Ubuntu 24.04, PostgreSQL 16,
2 CPUs) on 2026-12-06: with the interval at 1 ms the test failed 10 of 10 with the issue's exact
`RekeySpaceError { ..., batches_run: 0, ... error: Busy }`; at 10 ms it passed 30 of 30 alone on
1 CPU, so the issue's rate needs CI's load. That shows the failure follows the reload interval;
which of the cache's retry loops answered `Busy` was not traced. `erasure_horizon_recovery.rs`
now uses one `KEYRING_RELOAD` of 5 s for its five keyrings (its tests advance a `TestClock`, so
none waits for expiry), and the whole module passed 20 of 20 runs. Other files that build
keyrings at 10 ms carry the same window: [#4474](https://github.com/lushly-dev/afd/issues/4474).

**A dead sibling left after a failed sweep (#4296).** `InstanceCacheRoot`'s sweep holds a dead
sibling's `.owner.lock` with `flock` while it removes the directory, and released it by closing
the descriptor. Other tests in the same process spawn processes, and a child forked while that
descriptor is open shares its open file description, and with it the lock, until it execs. So
after the test's deliberately failed sweep, the next open could find the sibling still locked
and skip it as live: "dead sibling swept once writable". The sweep now unlocks explicitly before
closing, which releases the lock for every copy; the owner lock's drop does the same. The race
itself was not reproduced, and no test holds a forked copy, so the unlock is untested. With the
change, the store-postgres lib suite passed 10 of 10 runs in the same Docker image on 4 CPUs on
2026-12-06.

**`store.revisions` on a space nothing indexes (#4319).** The store admin's check cannot see the
plugins. `store-check`, `store-restore` (physical and archive) and `workspace-restore` now judge
its finding in the host with the host's loaded plugins, as the doctor's `stores.lag` does since
#4217. A warning that the index or graph is behind is compared again
(`store_doctor::revisions_behind`): only what a loaded instance holds `index_write` or
`graph_write` for is compared, reading the index and graph before the head so a writer between
the reads can only make a lag look larger. A failure (ahead, unreadable) still fails, with a
suggestion from `store_doctor::rebuild_suggestion`: `knowledge-index` only where an instance that
maintains the space registers it, else `plugin show` for that instance, `plugin list` before the
plugins load, or that nothing rebuilds it. The restore warnings `STORE_RESTORE_INDEX_RETIRED` and
`STORE_INDEX_NOT_REBUILT` no longer tell a workspace without Knowledge to run `knowledge-index`.
Tests in `doctor_stores.rs`: store-check passing and warning, a failure's suggestion, and a
store-restore of a space nothing indexes. `store.index`'s checksum failure still suggests
`knowledge-index rebuild=true`; it was not part of #4319.

**Loam OS (#4447)** is recorded in its own status file.

**#4454** was already fixed on `main` by [#4413](https://github.com/lushly-dev/afd/pull/4413)
(D243's amendment of 2026-12-06: fail under 200 cmd/s, warn under 300); the issue's figures
(289.5, 298.0, 243.4) all clear 200, so it is closed with no change here.
