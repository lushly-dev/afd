# Umbel bug sweep: the grace-window cache test and the bench's checkout path

- Date: 2026-12-03
- Area: phase 6, backends
- Branch: `t3/umbel-bug-sweep`
- Issues: [#3901](https://github.com/lushly-dev/afd/issues/3901),
  [#3897](https://github.com/lushly-dev/afd/issues/3897);
  checked [#1175](https://github.com/lushly-dev/afd/issues/1175) (left open)

- **PostgreSQL grace read (#3901).** The purge cutoff and `deleted_at` both come from
  PostgreSQL's clock (`storage_gc.rs`), so the grace logic is consistent. The test, though,
  assumed B's fetch would finish within 300 ms of the delete. It failed in CI again on
  2026-12-03 (run 47017160360). `deferred_deletion_allows_grace_reads_and_purges_after_expiry`
  now records the time just before each delete, which is no later than the delete's timestamp. A
  purge or a miss fails the test only when its call returned inside the window. A miss that
  returned after the window purges that segment and starts a new attempt with a new one, up to
  five. The purge deadline is now the grace plus 3 s. Both bounds allow 1 ms for `pg_clock_ms`
  truncating to whole milliseconds. A first version measured from the start of each call and
  failed 1 time in 43 under load: the early purge reads PostgreSQL's clock inside the call, so
  only the time it returns bounds it. The drain after a miss came from review: B's own cache
  prune can unlink the fetched file before PostgreSQL purges its row.

  Verified on 2026-12-03 against PostgreSQL 16 locally (CI's failure was on 19), with 64 busy
  loops on 32 cores. The version timed by return, without the 1 ms allowance or the drain, passed
  42 of 42 and then 30 of 30 at load 80 to 115. The final version passed 59 of 59 at load up to
  80. On the final version, forcing attempts 0 and 1 to sleep past the window sent both through
  the drain, and attempt 2 read the segment.
- **Bench checkout path (#3897).** `refuse_inside_git_checkout` names the checkout as it was
  given, on purpose. The test expected the canonical form, which differs on macOS, where `/var`
  links to `/private/var`. The test now expects the given form. A new Unix test,
  `a_checkout_reached_through_a_link_is_named_as_it_was_given`, reaches a checkout through a link
  so Linux CI covers the same case. Reproduced on Linux on 2026-12-03 by setting `TMPDIR` to a
  link: the old test failed and the new tests passed (`refusals::`, 18 of 18).
- **Stdio discover handshake (#1175).** Not reproduced in this session. None of the 32 failed
  `umbel.yml` runs from 2026-12-01 to 2026-12-03 showed `discover response` or a failed
  handshake. The issue stays open until a recurrence carries ChildWatch's diagnostics.
