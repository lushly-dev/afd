# Store backends rows 6 and 8 settled: PostgreSQL task refusals and finished-task updates

- Date: 2026-12-08
- Area: phase 6, backends
- Pull request: [#4648](https://github.com/lushly-dev/afd/pull/4648), on `t3/umbel-bug-sweep-1`

The first of [#4539](https://github.com/lushly-dev/afd/issues/4539)'s pull requests, a domain at a time:
the two task rows of the [store backends review](../review-store-backends-2026-12-06.md)'s section 4
that need no owner input. Both take the embedded backend's answer, as the approach posted on #4539
said, so only PostgreSQL changes.

- **Row 6.** A create refused at a limit now rolls back on PostgreSQL. Before, it committed its purge,
  the leases it settled as `TASK_LOST` and a finished task it had evicted for the owner's limit, then
  created nothing. The trait's `create` documentation now says a refusal commits nothing.
- **Row 8.** An update to a finished task now purges what has gone by its clock on PostgreSQL, as the
  trait says and the embedded backend does. It still changes nothing and answers `false`.

**Tests.** `umbel_store::conformance::run_settled` runs a `settled_state` group that is not one of the
certified groups, so no certification report goes stale before suite version 5
([#4543](https://github.com/lushly-dev/afd/issues/4543)). Each backend calls it as an ordinary test:
`conformance::the_settled_backend_rows_hold_on_the_embedded_backend` and
`settled::the_settled_backend_rows_hold_on_the_postgres_backend`. It has three cases: row 6's purge and
eviction, row 6's `TASK_LOST` settlement of a lapsed lease, and row 8's purge. On 2026-12-08, with
PostgreSQL 16 on shadow-3, each failed on PostgreSQL without its change (the purge and the settlement
were committed; the finished-task update left an expired task) and passed on embedded. With the
change, all three pass on both.

**Left for later.** Row 7, the eviction tie-break, waits for
[#4619](https://github.com/lushly-dev/afd/pull/4619): its host-state differential excuses row 7 with a
`KNOWN` entry that fails as stale once the difference is gone, so the fix lands after it and removes
the entry. The other rows follow #4539's plan.
