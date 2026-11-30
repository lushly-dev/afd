# Phase 6 step 2, PR 4: the event log

- Date: 2026-11-29
- Area: phase 6, backends
- Pull request: [#3432](https://github.com/lushly-dev/afd/pull/3432), on `t3/umbel-event-log-trait-amend`
- Issue: [#3284](https://github.com/lushly-dev/afd/issues/3284)

On the owner's decision of 2026-11-29 the event log took a pull request of its own, amending its
trait first. PR 1's `EventLog` described one atomic append of a journal entry and its events. The
host's segmented journal (D230, changed by #3369) does two things instead: an append writes the
entry and a pending mark for its space under `state/lock`, committing concurrent appends together,
and the space catches up later under its own lock.

The amended trait says both. An append hands the log the entry's line for the `seq` it is given,
and the space its event joins; the log returns the `seq`. The log never reads what an entry or an
event says: it is opened with the host's `Projection`, which reads each stored line and builds an
entry's event line for its number. Catching up, repairing and rebuilding are the log's, and so are
the reads under a reader filter. A PostgreSQL log (section 5.3) writes the entry and its event in
one transaction, with the same projection, and has nothing pending.

`FileEventLog` in `umbel-store-embedded` is that trait over the host's files, moved from
`src/journal.rs` and `src/events/{projector,stream,index}.rs` with their formats, locks, messages
and tests unchanged: the segments and their retention, the group commit, the pending marks, each
stream with `events.idx` and `projection.lock`. Every host build has it, as it has the key and
cursor files. The host keeps what entries and events say (`src/events/projection.rs`), calls the
log through `Arc<dyn EventLog>`, and holds the blocking guard where it always did this work inline.
The doctor's `events.consistent`, `store-check`'s journal pass, the testkit's replay and
`workspace-backup` use the log's own methods instead of reading the files themselves.

The specification's amendments from step 2 record the trait, the move and what the suite's
`state_events` group (PR 5) now checks; the follow-up PR 3 left for this pull request is settled,
and a new one names the event log calls that still run on the caller's thread before step 9.
PR 3's `#PR3` placeholders now name #3400.

The review (GPT-6.2 Astra and Opus 5.5, both `high`) found eight blockers, all fixed and re-checked:
age retention again dates a segment by its last line's time alone (`Projection::timestamp_ms`);
`WorkspaceJournalSink` now marks the declared space a mutation names, as the projecting sink does,
so the log's `space` is always the projection's; every line of a batch is built before any pending
mark is written; `JournalScan` says it counts what was read; the workspace lock's error keeps its
old wording; `stream_journal`, `closed_segments` and `check_streams` check the blocking guard and
`check_streams` refuses a name that is not a space id; and the bare `--no-default-features` build's
unused re-export. The focused re-check found that the guard then refused the doctor's journal
checks on the CLI's runtime thread; the doctor now holds the guard, as it does for key files. A new
`EventsError::Internal` reports a refused call as `INTERNAL_ERROR`, and `event-list`'s unfiltered
page uses the log's reader rule. Each added check was shown failing on the reviewed tree.
