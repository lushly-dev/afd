---
"lushly-botcore": minor
---

### Added

- **`lane-prioritize {branch, reason, session?}`** moves a queued or held branch to the front of the factory lane's queue, so it is the next one validated, without dropping anyone else's entry. It goes ahead of every branch still waiting its turn and behind every branch under way (validating, validated, merging, merge-queued, or queued again with its pull request open), so no running validation stops and no merge order changes. A branch held `queue-full` is admitted at the front when `lane.queueMax` has room; with the queue full it goes first among the held and the lane admits it at the front when room opens, never past the cap. Each move is a `prioritized` record (who, from, to, reason; records `SCHEMA` 7). The owner or the foreman holding the lane's lease may call it, as for `lane-drop`; the `factory-cell` host and no gateway route serve it. It refuses `ALREADY_AT_FRONT`, `ENTRY_MERGING`, `ENTRY_UNDER_WAY`, `HELD_FOR_OWNER` and `NOT_FOUND`, each with a suggestion.
