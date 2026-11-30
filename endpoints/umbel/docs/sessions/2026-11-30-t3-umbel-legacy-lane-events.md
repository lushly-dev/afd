# Phase 5's exit: ideas events written before #3296's fix

- Date: 2026-11-30
- Area: phase 5, auth and hosted
- Issue: [#3415](https://github.com/lushly-dev/afd/issues/3415), on `t3/umbel-legacy-lane-events`

#3446 gave a records-lane plugin's event its records' access from the moment it landed. Events written before it
keep `space` in the stream and again on a rebuild from the journal. The owner chose to protect them at read time,
with an event version bump, rewriting nothing. The choices are in the phase 5 specification's
[Amendments from #3415](../phases/5-auth-hosted/spec.md#amendments-from-3415-events-written-before-3296s-fix).

- **Event version 4** marks a host that sets lane-writer access. A plugin event of version 3 whose access is
  exactly `["space"]` is read as its writer's alone (`access_of`), through the event log's view too. The visibility
  index (`events.vis.sqlite3`) caches access tokens, so its schema version went to 2 and old indexes are rebuilt.
- **Why every plugin, not ideas alone.** A stored line cannot tell ideas from another plugin, nor the default `space`
  from one a plugin meant. Knowing which instances declare record kinds would need either a new access-token kind in
  the store contract (phase 6 step 2's) or a read rule that follows `umbel.toml`, which lets the derived index disagree
  with the stream. So other plugins' old space-wide events lose their other readers too; records keep their own
  access.
- **Flagged:** #3446 did not bump the event version, so ideas events of shared records written between it and this
  change read as their writer's. #1931's collapse to one v1 erases the marker, so its migrator must apply the rule.

Tests: `adas_ideas_events_from_before_the_fix_stay_hers` (hosted: bo neither lists nor counts ada's old ideas events
through either process, and ada still reads them); three unit tests in `events/projection.rs` read old journal entries
back through the log's view, as a rebuild does.
