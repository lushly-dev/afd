# Umbel tasks: re-checking a result's documents

> **Goal**: An Umbel task is shown only to a reader whose access to its space's documents still covers
> what its creator had, not just the space, so losing a claim group takes away what the group let a
> task see. A document made private after the run is the one exception, until the task expires.

| Field | Value |
| --- | --- |
| Status | Phase 1 implemented 2026-11-30 ([#3593](https://github.com/lushly-dev/afd/pull/3593)), following [#3391](https://github.com/lushly-dev/afd/issues/3391) ([#3476](https://github.com/lushly-dev/afd/pull/3476)); proposed 2026-11-29 ([#3392](https://github.com/lushly-dev/afd/pull/3392)), open question decided the same day ([#3412](https://github.com/lushly-dev/afd/pull/3412)). Progress is in [STATUS.md](STATUS.md) |
| Epic | [#2497](https://github.com/lushly-dev/afd/issues/2497) |
| Packages | `endpoints/umbel` (`src/shared/tasks.rs`, `src/access.rs`, the phase 5 specification) |
| Raised by | GPT-6.2 Astra's review of [#3011](https://github.com/lushly-dev/afd/issues/3011), recorded in the phase 5 specification's Follow-ups (2026-11-28) |

## Problem

Since #3011, Umbel's shared task store shows a task only to its owner while they may read its space
(`get_for` and `space_of_row` in `src/shared/tasks.rs`). Within a readable space, documents carry
readers of their own: a document is readable when its reader tokens meet the caller's
[reader filter](../../../../endpoints/umbel/src/access.rs) (`reader_filter`), which holds `space`,
`principal:<id>` for the caller and its equivalents, and `group:<id>` for each static or claim group
the caller holds (phase 5, 5.3). A claim group comes from the token, so a refreshed token can lose
one while keeping the space.

`knowledge-index`, the one task command whose result names documents, reports totals and the ids the
caller's filter admitted at the run (`plugins/knowledge/src/index.rs`; for a sealed caller, the
totals too are meant to count only readable documents, which
[#3391](https://github.com/lushly-dev/afd/issues/3391) shows does not yet hold). Its task result is kept for an hour after it finishes. A
caller who lost a group in that hour still reads, by the space check alone, the ids and counts the
group made visible. `sources-sync`'s results are labelled content and kept by no task since #3010,
and `knowledge-refresh` keeps only the host's notice, so `knowledge-index` is the case today; a later
task command that names documents would be another.

## The design

1. **Record the creator's filter, once.** When the store creates a task it records the creator's
   reader filter for the task's space as the task's **readers**, and never changes them. The run's
   caller and configuration are fixed for the run (phase 5, 12.2: the host guard rebuilds the
   caller's filter before every host service of a task, and stops the task with
   `TASK_SPACE_UNREADABLE` when the caller can no longer read the space), so the creator's filter is
   the one the result is computed under. One immutable set also means every read of the row, the
   working row and the finished one, the result's load and a lost lease's re-read, is checked against
   the same requirement. Each token is stored as a keyed digest that also binds the task's id
   (`keyed_name` with the key the owner digest uses), so the `readers` column names no principal or
   group (the row's `owner_json` already names its owner, as before), and two rows' digests cannot be
   matched to find a shared group.
2. **Show a task only within it.** `get_for` builds the reader's current filter for the space, as it
   does for the space check, digests each token for this row, and requires the result to hold every
   recorded digest. A filter is a set and a document is readable when its tokens meet the filter, so
   a reader whose filter contains the recorded one can read every document the run could, and sees
   nothing new. A reader who lost a token finds the task unknown, working or finished, exactly as
   #3011's narrowed token does: no status, no times, no cancel. A refreshed token that kept its
   groups reads the task as before. The check is conservative: losing a group the run never used
   hides the whole task, the host's own notices and cancelling included. Each poll digests each of the
   reader's current tokens, at most the filter's bound of 1,000.
3. **The same answer, one place.** The check sits beside #3011's in `get_for`, on the row as it is
   read, before the result is decoded and before any write a read makes, so the two checks give one
   answer and a hidden task leaves no trace.
4. **What a task command must return.** Containment protects what the command returns only when every
   part of the result is computed from a document version its caller's filter admits. Hosted
   `knowledge-index` mostly does: its listed ids and a sealed caller's totals come from caller-filtered
   reads and deletion history (`plugins/knowledge/src/index.rs`), although derivation services can read
   every document (`src/plugins/store_services.rs`), and `as_reader`, which reads as another
   principal, is limited to CLI-only commands such as `knowledge-eval`. One gap broke it until
   [#3391](https://github.com/lushly-dev/afd/issues/3391) landed in [#3476](https://github.com/lushly-dev/afd/pull/3476):
   a readable earlier deletion at a document's id let a later, private version's chunk and graph totals count,
   and the id be reported. That affected the inline call too, and lay outside the exception below, so phase 1
   waited for its fix. A new task command whose result is derived from documents, its ids or only its counts, must
   establish the same property, and the phase 5 specification says so beside 12.2.
5. **Rows from before, and hosts still on version 2.** A row written before this change has no readers
   and is unknown to everyone (it fails closed); such rows are at most a run budget and a retention
   period old. Version 3 keeps its rows in a table of its own, `tasks3`, with a `readers` column (a
   JSON array of digests). Opening a version 2 store replaces `tasks2` with an empty view that takes no
   write or index and keeps version 2's columns (`content_until_ms` included, which version 2's
   queries still select), as #3011's upgrade did with `tasks`, so a version 2 host still holding a connection
   reads no task and records none, and one opening the store afresh fails on its own open rather than
   serving rows under the space check alone. As with #3011, a version 2 statement already holding a
   read snapshot from before the upgrade (WAL) can finish on version 2's rows; any it begins later
   reads none. The column `content_until_ms`, read by nothing since D228, is left out of
   `tasks3`.

### What it does not cover

- **A document whose own readers change after the command read it.** The check follows the reader,
  not the documents: a document made private after the command read that version (while the task is
  still running, or after it finished) is still named in a result its reader could read then, until
  the task's TTL ends (an hour after it finished). The reader may first fetch the result after the
  document became private, so this allows a first disclosure, within the retention, that
  the reader's authorization at the run permitted. Re-filtering every id against the documents'
  current readers on each read (option B below) would close it.

### Options considered

- **A. Record the filter and require containment** (the design above). Conservative: it hides the task
  from a reader who lost any token, used or not; cheap, since the store already builds the filter; no
  change to `knowledge-index` beyond #3391's fix.
- **B. Re-filter the result's ids on read.** Covers a document's own changes too, but the task store
  would read the document store, each read costs a lookup per id (up to the 100 a result lists), and
  ids in warnings, deleted documents and totals derived from unlisted documents cannot be re-derived
  from the listed ids alone.
- **C. Keep no ids in a task's result.** `knowledge-index` as a task would report counts only. The
  simplest, but a sealed caller's counts still follow its filter, so they would still need A, and an
  agent loses the ids it asked for.

## Phases

| Phase | Scope |
| --- | --- |
| 1 | After [#3391](https://github.com/lushly-dev/afd/issues/3391)'s fix. `src/shared/tasks.rs`: `tasks3` with `readers` (schema 3), recorded once at creation and checked in `get_for` on every read; the version 2 table replaced by an empty view; `src/shared/tasks/tests.rs` (a narrowed claim group finding a finished and a working task unknown, a refreshed token with its groups reading it, a pre-change row unknown, a new statement on a version 2 connection held open across the upgrade, running version 2's own row query, reading nothing, digests that differ per row for the same group) and `tests/it/tasks.rs` (end to end over two processes); the phase 5 specification's amendment, 12.2's rule for task commands, and its Follow-ups row marked done |

## Decisions

1. **A document's own changes** (the owner, 2026-11-29): accepted. A result may name a document made
   private after the command read that version, to a reader who first fetches it then, until the
   task's TTL ends; ids are not re-checked on each poll (option B is not taken). The reader's
   authorization at the run covered it, the window is an hour after the task finishes, and B's cost
   would fall on every poll without covering warnings and totals.
