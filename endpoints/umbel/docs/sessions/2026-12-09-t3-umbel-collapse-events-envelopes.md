# One event, envelope, proposal and memory record version: phase 7 step 1, pull request 2 of 3

- Date: 2026-12-09
- Area: every other area
- Issue: [#1931](https://github.com/lushly-dev/afd/issues/1931)

**Owner decisions recorded here** (relayed through Focus on 2026-12-09, after
[the first pull request's](2026-12-09-t3-35724f1d.md)). They answer two questions this pull request
raised under item 10 of the phase 7 specification's section 1 (proposed in
[#4519](https://github.com/lushly-dev/afd/pull/4519), at its commit `3b6e3df`):

1. "Each collapsed version accepts every old value as written (open authority, optional assurance,
   bare principal, empty access meaning no reader), and today's stricter rules apply only to what
   the host writes from now on, checked at write time."
2. "The migrator may rewrite every `dev.umbel/` envelope key of a journal line (`provenance`,
   `authority`, `delegation`), plus the one new host-only key for version 0's bare principal."

The second **widens item 10's "provenance stamps"**: the migrator rewrites a journal line's
`dev.umbel/provenance`, `dev.umbel/authority` and `dev.umbel/delegation`, adds
`dev.umbel/bare-principal` to a line of event version 0 alone, and sets `dev.umbel/event-version`
to 5; nothing else of a line changes, and a line that does not become an event keeps its bytes.
#4519's item 10 needs the same amendment; this pull request does not edit #4519's branch.

**What collapsed** (D259: each takes the number after its highest version):

| Shape | Was | Now |
| --- | --- | --- |
| Event | 0 to 4 | 5 (`event.v5.json`) |
| Provenance envelope | 0 to 4 | 5 (`provenance-envelope.v5.json`) |
| Proposal | 1 to 4 | 5 (`proposal.v5.json`) |
| Memory record | 1 and 2 | 3 (`memory-record.v3.json`) |
| Store traits | 4 | 5 (the conformance suite with them) |

Each version 5 shape is the union of its old versions, as decision 1 says: an open `authority`
string (versions 0 and 1), a confirmation without its `assurance` (envelope 2), a bare principal
(envelope 0), and an empty `access`, which no caller reads (D233's plugin event with no writer).
The stricter rules apply where the host writes: `umbel_store::Envelope::check_written_fields` and
the plugin gate are unchanged in what they let a command write (a confirmation's assurance rule is
version 4's, unchanged). A row carried from another store as it was written, by `store-restore` or
a space move, passes `Envelope::check_carried`: every rule but the closed `authority`, so a space
migrated with an open authority backs up and restores (decision 1: it is not a new write).
`event-view.v1.json` and `document.v1.json` keep their version and point at the version 5
envelope: a shape with one version is untouched by the collapse (item 1), only its reference moves.

**The migrator** (`umbel workspace migrate`, extended, not a second command). It reads and checks
everything before its backup and writes nothing on a refusal:

- The journal (`state/journal.jsonl` and the closed segments; the required policy's write-ahead
  file holds intents, outcomes and approvals, no journal entry, and keeps its bytes): each line that
  becomes an event and was stamped 0 to 4 is read by the old reader, kept in
  `src/commands/collapse/retired.rs`, and its envelope keys rewritten so version 5 reads the same
  envelope; the line is refused unless version 5's reader gives exactly that envelope back.
- Each event stream: each line of version 0 to 4 becomes version 5, its envelope moved as a stored
  one is, D233 made explicit (`["principal:<writer>"]`, or `[]`), a version 0 event given the
  plugin its journal entry was stamped with, a memory-erase event's `erasure` notice carried as
  written; a missing `access` reads as `["space"]` at version 0 alone and as no reader at 1 to 4, as
  the old readers did; it is refused unless it equals what the moved journal
  entry projects, when the journal still holds it. `events.idx` and `events.vis.sqlite3` are
  removed and rebuilt.
- Each declared embedded space's stores (`umbel_store_embedded::collapse`; an undeclared space's
  stores are not in the backup, so they stay as they are until the space is declared again and the
  command runs again): every record's, document's and
  memory version's envelope, the knowledge plugin's proposals (only in a namespace of a knowledge
  instance: `knowledge`, or an instance whose source is `compiled:knowledge`; the change log's hash at each
  record's revision follows a body that changed), and store traits 5 in both databases, each row
  compare-and-set in one transaction a database. Sealed memory fields are not re-sealed: their
  associated data never bound the envelope's version, so `memory.keys` is untouched; a memory row
  imported from an archive whose key is still wrapped is refused. The plan opens each database for
  writing so that the `-wal` and `-shm` files it creates go when it closes, and turns the checkpoint
  on close off when a `-wal` was there first (an unclean shutdown's), so a plan never folds it in;
  then SQLite leaves the `-shm` it made, an index of the `-wal` that holds nothing of its own.
- An unknown or newer version anywhere, nested envelopes included, is `WORKSPACE_VERSION_UNKNOWN`;
  a line or row it cannot move unchanged in meaning is `WORKSPACE_UNHEALTHY`, as is a temporary file
  an interrupted run left (found before the backup). A PostgreSQL space's rows are not read: the
  journal, streams and embedded spaces are planned all the same, and the command refuses the
  workspace while any of them needs moving, naming `store-move`.
- Every `migrated` entry gives `shape`, `file`, `from` and `to`, and `count` for the shapes counted
  by line or row (a memory version's record version follows its envelope: 2 or older was record 1).

**Old backups and archives.** A `workspace-backup` taken before the collapse restores as it was
taken, with a `WORKSPACE_MIGRATION_REQUIRED` warning for each space whose store needs the migrator
and that space's check skipped; `store-restore` of a physical copy opens without the traits gate.
`umbel workspace migrate` then brings it forward. `store-restore` (the "space-import" of the brief)
of a space archive whose items hold an envelope before version 5, or a proposal before version 5,
is refused before anything is written, with a suggestion naming that route.

**The host** refuses an embedded space whose store traits are below 5 when it opens it for a
command (`WORKSPACE_MIGRATION_REQUIRED`, naming the migrator), and one above 5 as
`STORE_VERSION_UNSUPPORTED` (upgrade umbel); a journal line or stream line of an older version
answers `WORKSPACE_MIGRATION_REQUIRED` with the migrator's suggestion, a newer one
`WORKSPACE_UNHEALTHY` (upgrade umbel), and `workspace doctor`'s events check fails on either, naming
the migrator. The knowledge plugin answers a stored proposal of a retired version with
`WORKSPACE_MIGRATION_REQUIRED`, not `PROPOSAL_NOT_FOUND`.

**Review.** The first review (Opus 5.5 high and GPT-6.2 Astra high) found 16 and 5 findings, two
overlapping; the fixes above answer them, but one. The knowledge plugin writes a proposal's next
version (approve, reject, review, redact) with the envelope it read, so a proposal holding an open
`authority` would be refused by the write-time rule. No written workspace holds one: the plugin has
written every proposal envelope with `authority` null since `umbel-v0.1.0-preview.0` (whose fixture
shows it), and only the hand-written `shapes` fixture gives a proposal an open authority. The finding
is declined, with that reason, rather than settled by a design choice item 10 does not make.

A focused pass (Opus 5.5 high) on the fixes found three more, all fixed: the archive restore's
proposal check had reached into the embedded-only collapse module, so the PostgreSQL-only library
no longer built (the check of which records are knowledge proposals is now
`src/commands/proposal_kind.rs`, built for either store); the fixture comparison accepted a gained
envelope field at any value, and now accepts only the value the collapse gives it; and a plan over a
database whose `-wal` was there first leaves SQLite's `-shm`, which this log now says.
