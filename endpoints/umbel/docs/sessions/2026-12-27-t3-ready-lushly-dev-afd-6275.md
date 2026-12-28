# Four faults in embedded backup and restore

- Date: 2026-12-27
- Area: phase 6, backends
- Branch: `t3/ready-lushly-dev-afd-6275`

For [#6275](https://github.com/lushly-dev/afd/issues/6275), found by study #6236. Each fault has a
test that failed first, on Linux with PostgreSQL 16 for the frozen space.

1. `workspace-restore` renumbered the journal while a space outside the backup still held events
   under the old numbers. It now refuses with `STORE_RESTORE_NOT_EMPTY`, before it writes, while
   any folder under `state/spaces/` holds an `events.jsonl`.
2. A physical `store-restore` reported stores of a newer version healthy. It now checks the version
   as `workspace-restore` does: a newer one is undone with its error, and one from before the
   collapse (D259) stays for `umbel workspace migrate`, with a warning.
3. `workspace-backup` failed with `SPACE_MOVING` on a space frozen for a move. A lock only the
   backup guard can take now allows it, and cannot write. The normal writer still refuses.
4. A failed `workspace-restore` left open store handles in the process, so a later good one served
   the removed files. It now evicts every restored space before it deletes them, and also removes
   the index folder whose leftover lock files made the retry fail as not empty.

With no `[backends]` in `umbel.toml`, a frozen space is still refused earlier, with
`STORE_UNAVAILABLE`, by the check that keeps a moved space from being served twice.
