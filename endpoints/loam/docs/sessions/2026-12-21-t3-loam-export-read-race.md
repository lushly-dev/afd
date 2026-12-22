# P6-D8's export compared with a store the shell was still writing

- Date: 2026-12-21
- Area: phase 6, hosts and distribution
- Pull request: [#5563](https://github.com/lushly-dev/afd/pull/5563) on `t3/loam-export-read-race`, for
  [#3617](https://github.com/lushly-dev/afd/issues/3617)

Test only. P6-D8 exports the workspace, then reads the SQLite file and expects both to be equal. Two merge
groups failed on December 21 and 22 (UTC) with the file one `lastProjectedJournalSeq` ahead of the export (16
and 15).

- **The write:** a `project-list` with `limit: 12`, which only `loam-project-links` sends. Stage B imports
  that chunk without waiting for it, so the call can land after `ready()`, which ends at the
  `loam-stage-b` mark. [#5509](https://github.com/lushly-dev/afd/pull/5509) added it on December
  21, just before the first of the two failures, and both groups held it. The failure the issue was opened on is older, so
  this does not explain that one; [#3812](https://github.com/lushly-dev/afd/pull/3812) changed the export
  for it.
- **The export is right.** It holds the projection of every entry journaled before its snapshot. The test
  read the file later.
- **The fix:** the test waits until the shell's URL has booted and this page's own `project-list` is in the
  journal, then exports. It also expects the export to have projected the journal's head as read before
  the export. The comparison of every record and field is unchanged. The same wait comes before the
  journal's row count, which the first page's `project-list` could change in the same way.

Verified on 2026-12-21 on Linux, with the real app under `tauri-driver` and a new profile each run:

- The test's old order, in a temporary probe: 1 of 8 runs differed (15 exported, 16 stored). In all 8 the
  journal's last entry was that `project-list`.
- With a temporary build that held the import until the snapshot was taken, the old order differed 5 of 5
  times. With the same build holding it for 3 s, the fixed test passed 5 of 5.
- On the unchanged app the fixed test passed 10 of 10, and all of `test/store-file.test.ts` passed (9 tests).
