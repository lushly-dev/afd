# Umbel bug sweep: canonical item order for every archive import (#4808), and two recurrence checks (#1175, #4696)

- Date: 2026-12-09
- Area: phase 6, backends
- Pull request: [#4842](https://github.com/lushly-dev/afd/pull/4842), on `t3/umbel-bug-sweep-2`

- #4808, review section 4 row 24, settled by the owner as [D253](../decisions.md): every importer
  requires canonical item order. `umbel-store` adds `ArchiveOrder` and `ChangeLogCheck`
  (`store/src/archive/order.rs`). The embedded import, PostgreSQL's import and PostgreSQL's move
  import call both. Embedded no longer keeps a `Vec` of every change summary, and PostgreSQL's
  import drops `StreamChangeTracker` and its buffer for revisions out of order. The conformance
  `archive` group refuses items in reverse order on both backends. The differential's
  `items-reversed` is now row 24 in `SETTLED_REFUSED`, replacing the row 22 pair, whose refusal
  the order check now comes before.
- Hero has no PostgreSQL: `umbel-store`, `umbel-store-embedded` and the differential's
  embedded-only self-test ran here. The PostgreSQL suites this change rewrites run only in CI's
  backends job on the pull request, which must be green before it lands.
- #1175 and #4696: no recurrence. #1175 found nothing in the 2 failed `umbel.yml` runs since
  2026-12-08T20:00Z. #4696 found no `did not exit` in 33 Windows runs on Hero. Its first 3
  `process::` runs timed out on a server's first line while Hero was loaded by a second stress
  run. Findings are on [#1175](https://github.com/lushly-dev/afd/issues/1175#issuecomment-7569219306)
  and [#4696](https://github.com/lushly-dev/afd/issues/4696#issuecomment-7569219875).
- #4251 stays held by the owner until they decide the live-backup design's opt-in `requireQuiet`.
