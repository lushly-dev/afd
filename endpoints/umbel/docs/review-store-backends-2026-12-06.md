# Architecture review: Umbel's two store backends

| Field | Value |
| --- | --- |
| Question | Should the store layer be restructured so each backend is as thin as possible and the logic is shared, or are smaller adjustments, or none, the better choice? |
| Asked by | The owner, 2026-12-06 |
| Date | 2026-12-06, against `main` at `144d62267` |
| Verdict | **Do not restructure.** Take a bounded set of targeted adjustments ([section 6](#6-recommendation)) and guard against new drift ([section 7](#7-keeping-the-backends-in-step)) |
| Status | A review. It decides nothing itself. The owner took its recommendation on 2026-12-07: the rule and the change checklist are [D245](decisions.md), and the other steps of section 6 are sub-issues of the [Umbel epic](https://github.com/lushly-dev/afd/issues/1546), listed in D245 |
| Sources | The code of `store/`, `store-embedded/`, `store-postgres/`, `store-lexical/`, `src/archive/` and `src/moves/`; the [phase 6 specification](phases/6-backends/spec.md); the [decision log](decisions.md) (D10, D131 to D149, D235, D240); [STATUS.md](STATUS.md); the git history since 2026-11-30 |

## 1. Summary

- The backends are not large because they repeat each other. Rules that should not depend on the storage engine are
  about 4,400 lines of the embedded backend (11%) and about 5,500 lines of the PostgreSQL backend (5%).
- The PostgreSQL backend is 107,500 lines because of what it alone has to do: roughly half is encryption and key
  handling, about 30% is storage mechanics and about 13% is the machinery for several servers on one deployment.
- Sharing every rule that can move without changing a trait removes about 3,000 lines. Folding the copies inside the
  PostgreSQL backend removes about as many again. Together that is about 4% of the store code, with no restructure.
- A restructure to thin backends could not remove much more. What is left in each backend rests on properties a shared
  layer above a simpler storage interface would lose: queries run inside SQLite, access filtered inside the PostgreSQL
  query, and one transaction per operation.
- The real finding is drift, not size. The two backends answer differently in 26 reported places, most at the edges
  the conformance suite does not reach. Ten were read again, by this review or its reviewers: nine hold as reported
  and one was restated.
- Drift will come back unless something guards against it. It arrived by three routes, and
  [section 7](#7-keeping-the-backends-in-step) proposes a guard for each: tests for refusals and for the domains the
  differential test leaves out, two small checks, a change checklist and a repeat of this review's read.

## 2. What the code shows

Non-blank lines, tests left out, at `144d62267`.

| Crate | Source | Tests | What it holds |
| --- | ---: | ---: | --- |
| `umbel-store` | 14,400 | 28,900 | The traits, shared types and rules, the conformance suite |
| `umbel-store-embedded` | 38,600 | 27,200 | SQLite and files |
| `umbel-store-postgres` | 107,500 | 51,900 | PostgreSQL, sealed rows, the keyring |
| `umbel-store-lexical` | 2,300 | | The tantivy index both backends use |

**The traits are domain operations, not storage primitives.** There are 21 traits with 164 methods, such as
`MemoryStore::recall`, `DocumentStore::match_records`, `PersonStore::finish_login` and `LimitStore::hit`. Each method
is one atomic operation, so a backend owns everything inside it.

**Much is already shared.** Both backends call `umbel-store` for input validation, the find and match plans and
cursors, extraction and normalisation, the scoring functions, the memory query parser and tokenizer, the erase plan,
archive item checks, sort keys and digests, and the task lifecycle (`TaskRecord::apply`). The lexical index is shared
whole in `umbel-store-lexical`.

**What each backend's lines are for.** Estimates, from classifying every file by its outline and reading the bodies
that carry behaviour; each figure is good to about a quarter either way.

| Category | Embedded | PostgreSQL |
| --- | ---: | ---: |
| Storage mechanics: SQL, row encoding, transactions, files, schema | 24,500 (63%) | 31,000 (29%) |
| Encryption and keys: sealing, lookup values, the keyring, rotation | 1,600 (4%) | 50,000 (47%) |
| Several servers on one deployment: fences, caches, batching, registries | none | 13,500 (13%) |
| Rules that should not depend on the engine | 4,400 (11%) | 5,500 (5%) |
| Other | 8,100 | 7,500 |

The PostgreSQL backend's size follows from two decisions of 2026-11-09. The owner decided several servers behind
one address (D145). A database whose operator cannot read content, with keys that can truly be destroyed, was
decided under the owner's delegation and is the owner's to revisit (D149, and the phase 6 review's blockers B1 to
B4). About 26,000 lines (the keyring, rotation, the key service, sealing and row
mirrors) have no embedded counterpart at all.

**History since PostgreSQL was certified (2026-12-01).** Of 36 commits to the two backends' source, 8 touched both.
Two were features: declared assurance on the person page (245 lines embedded, 138 PostgreSQL) and tasks that ask a
person (291 embedded, 36 PostgreSQL, where the feature was left out). The rest of the PostgreSQL work was its own:
the keyring, moves, shared state and throughput.

## 3. How much could be shared

A rule is counted here when its answer should not depend on the storage engine: validation, limits, ranking,
state transitions, expiry, canonical forms, cursor rules, the choice of error code. Three classes:

- **Moves as it is:** a pure function `umbel-store` can hold and both backends call, with no trait change.
- **Needs a trait change:** the method has to be split into fetch, decide and commit.
- **Stays:** moving it loses something the design depends on.

| Domain | Lines, both backends | Moves as it is | Needs a trait change | Why the rest stays |
| --- | ---: | ---: | ---: | --- |
| Memory | 23,000 | 450 to 600 | about 300 | Filters and recall counts run inside the query; PostgreSQL compares sealed lookup values; erasure is one transaction |
| Documents, records, lanes, graph, index | 27,000 | about 1,000 | 300 to 500 | The embedded backend counts only admitted records inside the statement; PostgreSQL must sort and rank in Rust because ids are sealed |
| Host state | 35,000 | 350 to 450 | none | Eviction and windows are pushed into SQLite; PostgreSQL uses row locks and row-level security |
| Archives, moves, administration | 28,700 | 900 to 1,200 | 200 to 300 | Sealing on insert, one transaction, key rewrapping, crash order across files |
| **Total** | | **about 3,000** | **about 1,000** | |

Separately, the PostgreSQL backend repeats itself: its archive importer and its move importer share about 450 lines,
its two exporters and its two consistency checks overlap, and the loop that retries an operation when the key epoch
changes is written out at dozens of call sites (`EpochMissing` is handled on 137 lines of the crate). Folding these removes 2,500 to 3,000 lines without touching the
embedded backend. The [bloat sweep](../../../.claude/skills/sweep-bloat/SKILL.md)'s check found about 5,200 lines of
line-for-line copies inside the crate and about 1,100 between the two backends.

The largest single cases that move as they are:

| Rule | Embedded | PostgreSQL |
| --- | --- | --- |
| Archive import: change-log density and agreement with documents and records | `store-embedded/src/archive/import.rs:869-995` | `store-postgres/src/archive.rs:386-535`, `move_stream_import.rs:490-713` |
| Archived standing: checks and the keep-or-stale decision | `store-embedded/src/archive/lane.rs:237-422` | `store-postgres/src/lane/archive.rs:587-805` |
| Match: pool, both-direction scoring, fused ranking | `store-embedded/src/lane/matching.rs:265-815` (parts) | `store-postgres/src/lane/matching.rs:45-605` (parts) |
| Person: the decision core, `render`, the login proof | `store-embedded/src/state/person.rs:476-604, 1285-1351` | `store-postgres/src/state/person.rs:213-362, 776-847` |
| Task change | calls `TaskRecord::apply` (`state/tasks.rs:921`) | rewrites a subset by hand (`state/tasks.rs:1318-1397`) |
| Memory: BM25 and rank order, receipt JSON, stored formats | `store-embedded/src/memory/rank.rs`, `write.rs:513-572`, `rows.rs` | `store-postgres/src/memory/recall.rs:47-198`, `write.rs:1026-1087`, `codec.rs` |

## 4. Where the backends answer differently

The four domain reads reported 26 differences, one to a row here. **Checked** means the row was read again against
the code, by this review or by one of its two reviewers; the others are as reported and need a second read before
anyone acts on them. Ten are checked: nine hold as first reported and one (row 2) was restated.

| # | Area | Difference | State |
| ---: | --- | --- | --- |
| 1 | Memory | Stored bytes are counted differently (embedded: the sealed body and the plaintext index copy; PostgreSQL: the padded sealed length), so the same batch reaches `QuotaExceeded` at different points | Checked |
| 2 | Memory | Both refuse a recall past 50,000 matches. PostgreSQL counts the readable records that hold the phrase's terms before it confirms the phrase, so it refuses queries the embedded backend answers | Checked, restated |
| 3 | Memory | A purge under a limit takes records in id order on embedded (`memory/erase.rs:449`) and in creation order on PostgreSQL (`memory/erase.rs:262`) | Checked |
| 4 | Memory | Embedded's counts still include a record whose key is destroyed and whose rows are not yet removed; PostgreSQL erases in one transaction and never has that state | Reported |
| 5 | Tasks | PostgreSQL does not keep a task's input (`keeps_input` is the trait's default `false`), so a shared deployment cannot ask a person inside a task. Known: STATUS.md's follow-up of 2026-12-03 | Settled ([#4544](https://github.com/lushly-dev/afd/issues/4544)): `PgTaskStore` calls `TaskRecord::apply`, seals `TaskInput` in `sealed_body`, returns `true` from `keeps_input`, and certifies suite version 5 on PostgreSQL 16 locally (PostgreSQL 16, 18, and 19 passed in CI run `49744962436` on head `3280f906103d`; matrix rerun pending on the rebased head) |
| 6 | Tasks | A refused create rolls everything back on embedded; PostgreSQL commits its purge and settlements | Settled on embedded's answer and pinned on both ([#4539](https://github.com/lushly-dev/afd/issues/4539)) |
| 7 | Tasks | Ties in eviction break by task id on embedded and by lookup value on PostgreSQL | Settled: ties go to the least task id, embedded's answer, pinned on both ([#4539](https://github.com/lushly-dev/afd/issues/4539)) |
| 8 | Tasks | An update to a finished task still purges expired rows on embedded; PostgreSQL returns before purging | Settled on embedded's answer and pinned on both ([#4539](https://github.com/lushly-dev/afd/issues/4539)) |
| 9 | Person | In a listing, a corrupt decision row is skipped on embedded and fails the call on PostgreSQL | Checked |
| 10 | Usage | A duplicate usage id fails the whole batch on embedded (a `UNIQUE` column) and is skipped on PostgreSQL (`ON CONFLICT DO NOTHING`) | Settled: a stored usage id is skipped, PostgreSQL's answer, pinned on both ([#4539](https://github.com/lushly-dev/afd/issues/4539)) |
| 11 | Usage | Embedded accepts `+hh:mm` offsets and a lowercase `z` in timestamps; PostgreSQL requires `Z` | Checked |
| 12 | Cursors | PostgreSQL validates every legacy key up front; embedded validates each as it reaches it | Settled: every key is checked first, by one check in `umbel-store`, pinned on both ([#4539](https://github.com/lushly-dev/afd/issues/4539)) |
| 13 | Lanes | PostgreSQL checks the declaration on every lane call; embedded's reads and status do not | Checked |
| 14 | Lanes | With no kind row and records present, embedded answers stale and PostgreSQL ready | Checked |
| 15 | Lanes | A refused derivation carries the same error code and a different message | Settled: one error from `umbel-store`, pinned on both ([#4539](https://github.com/lushly-dev/afd/issues/4539)) |
| 16 | Index | When a body becomes unindexable PostgreSQL clamps the postings count at zero; embedded does not. It matters only once the count has drifted | Reported |
| 17 | Graph | An edge-weight overflow is an explicit `Io` error on PostgreSQL and SQLite's own error on embedded (inferred by the read, not seen) | Settled: PostgreSQL's error, from `umbel-store`, pinned on both ([#4539](https://github.com/lushly-dev/afd/issues/4539)) |
| 18 | Archive import | PostgreSQL runs `GraphBatch::check` on each graph item (`archive.rs:1139`); the embedded importer does not, so the size and text limits are not enforced there | Settled: both refuse such an archive, pinned on both ([D247](decisions.md), [#4539](https://github.com/lushly-dev/afd/issues/4539)) |
| 19 | Archive import | PostgreSQL refuses unknown standing flags and evidence units that are not numbers; embedded checks only that each is an array | Settled: both refuse such an archive, pinned on both ([D247](decisions.md), [#4539](https://github.com/lushly-dev/afd/issues/4539)) |
| 20 | Archive import | PostgreSQL refuses a memory change log with gaps and a `createdRev` past the head; embedded has no such check | Settled: both refuse such an archive, pinned on both ([D247](decisions.md), [#4539](https://github.com/lushly-dev/afd/issues/4539)) |
| 21 | Archive import | PostgreSQL refuses unknown memory flags; embedded stores them as given | Settled: both refuse such an archive, pinned on both ([D247](decisions.md), [#4539](https://github.com/lushly-dev/afd/issues/4539)) |
| 22 | Archive import | The embedded importer refuses a memory record that is both live and erased; no such check was found on PostgreSQL | Settled: both refuse such an archive, pinned on both ([D247](decisions.md), [#4539](https://github.com/lushly-dev/afd/issues/4539)) |
| 23 | Archive import | PostgreSQL parses the freeze and retired timestamps; embedded checks only that they are not empty | Settled: one mark check in `umbel-store` parses the time on both, pinned on both ([#4539](https://github.com/lushly-dev/afd/issues/4539)) |
| 24 | Move | PostgreSQL's move import requires strict canonical order; both archive importers accept any order, and embedded holds every change summary in memory | Settled ([D253](decisions.md)): every importer requires canonical order, one rule in `umbel-store`, `ArchiveOrder`, that the three importers call, and the change log is checked as it streams by `ChangeLogCheck` on both, so embedded no longer holds every change summary; pinned on both ([#4808](https://github.com/lushly-dev/afd/issues/4808)) |
| 25 | Move | Embedded checks in the store that a move's state transition is legal; PostgreSQL compares only against the states the host passes in | Settled ([D248](decisions.md)): one rule in `umbel-store`, `MoveRecordState::check_step`, that both backends call before replacing a move record, pinned on both ([#4540](https://github.com/lushly-dev/afd/issues/4540)) |
| 26 | Restore and move | The same data restored into PostgreSQL keeps memory's associated data at version 1; moved, it is resealed at version 2. From PostgreSQL to embedded a missing key survives a restore and fails a move | Settled for missing keys ([D251](decisions.md), superseding [D248](decisions.md) (2)): fail closed. (a) A live record with no key descriptor is refused by a direct import on both, as by `store-restore`; (b) a descriptor without its key material is refused on both (`KeysMissing`, `KeyAbsent`, `EpochMissing`) instead of imported unreadable, so a restore never writes memory it cannot open and a refused restore writes nothing. One rule in `umbel-store`, `MemoryKeyCoverage`, pinned on both ([#4539](https://github.com/lushly-dev/afd/issues/4539)). The associated-data version half is settled too ([D252](decisions.md)): a keyed restore into PostgreSQL reseals embedded version 1 memory at version 2, as a move does |

Three notes on the table:

- **Not counted:** the memory read named snippets as a risk it did not confirm. Embedded uses SQLite's snippet and
  PostgreSQL its own copy; the differential test compares them.
- **Behind row 5,** PostgreSQL does not call the shared `TaskRecord::apply`; it carries its own copy of the 1.0
  rules (checked).
- **Behind rows 18 to 23,** the conformance suite has three bad-item cases for archive import
  (`store/src/conformance/v4/archive.rs`; checked), which is why those rows went unseen.

Four shared helpers exist that neither backend calls: `Retention::past_purge`, `AsOf::matches`, `ScopeQuery::admits`
and `MemoryCursor::precedes` (checked by search). PostgreSQL writes its own versions inline.

**Why this happened.** The backends were written separately, and the cross-backend differential test
(`store-postgres/tests/it/differential.rs`, D134) covers knowledge search and memory recall. Host state and archive
import have no differential test, and the suite's cases for them cover the main path.

## 5. Options

### A. Thin backends under a shared logic layer

Lower the traits to storage primitives (rows, ranges, a transaction) and move every operation into shared code.

- **Gain:** at most the 4,400 lines of rules the embedded backend holds, about 3% of the store code, and one place
  for each rule.
- **Cost:**
  - The embedded backend loses the work it now gives SQLite: full-text search, counts and limits inside the
    statement, and statistics that count only the records a reader may see. That last one is the no-leak property of
    D125, and it would need proving again.
  - PostgreSQL loses the access filter and row-level security inside the query and the single transaction per
    operation, which the phase 6 review made conditions of approval.
  - Both backends are recertified, 38 groups each, and about 146,000 lines certified in the last week are rewritten.
- **Assessment:** not worth it. The premise does not hold: the backends are fat with mechanism, not with shared logic.

### B. One engine: the embedded backend adopts sealed rows

The PostgreSQL backend already works as an engine over a store that cannot see content, because the database holds
only sealed values. Running that engine over SQLite would remove most of the embedded backend.

- **Gain:** up to roughly 30,000 lines, by estimate: the embedded backend less a thin SQLite adapter.
- **Cost:**
  - Every single-machine install, Loam OS included, takes on the keyring, and the cost of opening and ranking every
    readable row in the host on each match, for protection against a database operator who does not exist there.
  - The second, independently written implementation goes. It is what makes the differential test worth running.
  - D10 and D149 are reopened.
- **Assessment:** not worth it. It trades a local user's speed and simplicity for line count.

### C. Targeted adjustments (recommended)

Share the rules that move as they are, fold the PostgreSQL backend's own copies, settle the differences and widen the
tests. About 6,000 lines removed, no change of trait boundary, no property given up. Detail in [section 6](#6-recommendation).

### D. No change

- **Gain:** no work now.
- **Cost:** the differences in section 4 stay, and more arrive with each feature, since nothing says where a rule
  belongs. Two features in one week already produced one gap (tasks that ask a person).
- **Assessment:** acceptable for size, not for drift.

## 6. Recommendation

Option C, with the guards of [section 7](#7-keeping-the-backends-in-step), in this one order. A step stands alone
unless it names another, so the work can stop after any of them.

1. **Record the rule and the change checklist.** In the decision log: a rule whose answer should not depend on the
   engine is a pure function in `umbel-store` with a test against both backends; a backend owns storage, encryption
   and atomicity. With it, section 7's checklist. No code, so it goes first.
2. **Add the capability register and the default-body check** (section 7). Small, and it makes a feature left off
   one backend visible at once.
3. **Settle the differences.** Read section 4's reported rows again, decide for each which answer is intended, and
   pin it with a test against both backends: a row of section 7's refusal tables where it is a refusal. This comes
   before step 4 because a stricter shared import check would refuse archives the embedded backend accepts today.
4. **Move the pure rules into `umbel-store`**, a domain at a time, in the pattern `TaskRecord::apply` already sets:
   archive import validation first (the largest, and it settles most of the import differences), then the person
   decision core, the match and rank helpers, and memory's ranking and stored formats.
5. **Fold the PostgreSQL backend's own copies:** one epoch-retry helper, one importer for archive and move, one
   consistency check, one exporter.
6. **Widen the differential test** to host state, then to archive import, so a future difference fails a test and
   not a review.
7. **Suite version 5,** in one version: the refusal tables, the cases for a task's input that STATUS.md's follow-up
   of 2026-12-03 asks for, and a behaviour case for each other optional capability. With it, take away the default
   bodies that mean "not supported"; whether that raises the traits version is the owner's decision.
8. **Give PostgreSQL the task input (tasks 1.1).** It needs step 7's input cases to certify. The work is calling the
   shared `TaskRecord::apply`, storing the input sealed, and lifting the refusals the backend's 1.0 rules carry.
9. **Try the shared-rule report** (section 7), as a report before it is a check.
10. **Repeat this review's read:** first when steps 3 to 5 have landed, to confirm them; then at each phase exit
    and before a release that ships the PostgreSQL backend. It files only what a failing test against both
    backends shows.

Steps 3 and 8 remove today's differences, and steps 4 and 5 about 6,000 lines of copies. The others are what
stops the next ones, and section 7 gives their reasons and their cost.

Not recommended: sharing the move state policy (about 250 lines, security-critical under D240), and any change of
trait boundary for the reindex driver or the match pipeline until a second reason for it appears.

## 7. Keeping the backends in step

Section 6 removes the differences found. This section is about the next ones: two backends written separately will
drift again unless a difference fails something. Each guard below answers a route the drift is seen to have taken,
and none is proposed without one.

### How the drift arrived

| Route | What happened | Seen in |
| --- | --- | --- |
| 1. A feature lands on one backend | The trait method has a default body, so the other backend compiles and certifies without it | `TaskStore::keeps_input` (default `false`); `StoreAdmin::memory_change_traces` (default `Unsupported`) |
| 2. A rule is written twice | A shared function exists, or could; one backend calls it and the other writes its own | `TaskRecord::apply`; `Retention::past_purge`; the archive import checks |
| 3. An edge is not specified | For a refusal, an order under a limit, a tie or a count, each backend does what its engine makes natural, and no case says which is right | A duplicate usage id (a `UNIQUE` column against `ON CONFLICT DO NOTHING`); purge order; most of section 4 |

On route 1: 24 of the 164 trait methods carry a default body. Most are conveniences that both backends override or
that are right as they stand, such as `SpaceSnapshot::digests`. PostgreSQL leaves two at a default that means "not
supported": `keeps_input`, and `memory_change_traces`, which was found while writing this section and is not in
section 4's count. `store-check` uses the second to compare memory's changes with the journal. On PostgreSQL that
check does not run at all and leaves no line in the report: `src/commands/store_check.rs` runs it only after a
`store.memory_rows` finding, which only the embedded backend emits. So closing the gap takes both the method and a
trigger that does not depend on the embedded backend's finding. This was read, not run. The conformance suite has
no case for either method, so certification passed.

### What already holds

- **The conformance suite, with no skip allowed** (D134). `umbel.yml` runs it against the embedded backend (its
  `knowledge` job) and against PostgreSQL 16, 18 and 19 (its `backends` job), on a pull request that changes
  Umbel's code and in the merge group.
- **The differential test** (`store-postgres/tests/it/differential.rs`): one seeded corpus, 5,000 knowledge queries
  and the memory recalls, with ids, scores and snippets compared. Section 4 has no row for a result it compares.
  That is consistent with this kind of test working, though the four reads were not aimed at what it compares.

The gap is in what they cover, not in how they work: the suite is thin on refusals and order, and the differential
test stops at search and recall.

### Tests

| Guard | What it is | Route | Cost |
| --- | --- | --- | --- |
| **Refusal tables** | For archive import first, then each write operation: a table in `umbel-store` of bad inputs and the error each must give, run against both backends. A refusal added to either backend adds a row. Archive import has three such cases today | 3 | Small for each row. Section 6's step 3 writes the first rows, so it is the same work |
| **Differential scripts for host state and archive import** | A seeded sequence of operations (limits, nonces, usage, tasks, person decisions; then archives with seeded faults) run on both backends, comparing every answer: the value, the error code and the order. Being seeded, it reaches ties, duplicates and limits nobody thought to write a case for | 3 | The largest item here. The harness and the throwaway PostgreSQL cluster exist. The `backends` job already takes 43 to 53 minutes of a 90-minute cap, so the default run stays small and the full run goes on the schedule, as the full recall run does |
| **A behaviour case for each optional capability** | Where a backend says it supports a capability, the suite tests what that promises, as it does for key rotation and as the 2026-12-03 follow-up plans for a task's input. A backend that says no runs only the check that it claims nothing it lacks, and its "no" is in the register below | 1 | Small for each capability; joins the suite at version 5 |

**New suite cases arrive in batches.** A space is served only under a certification report that matches the suite:
the traits version and the suite's version (both 4 today) and its counts of groups and cases (`suite_matches` in
`store/src/conformance/certify.rs`;
phase 6 specification, section 4.11). So any case added to the suite makes every shared deployment run
`store-certify` again when it upgrades, and by convention cases are added with a new version. The refusal tables
and the capability cases therefore join the suite together, as version 5. Until then the tables run as an ordinary
test against both backends, beside the differential test, which makes no report stale. The differential scripts
stay outside the suite for good: they need both backends at once, and certification is of one.

### Tools

| Guard | What it is | Route | Cost |
| --- | --- | --- | --- |
| **No default body that means "not supported"** | Take the default away, so each backend writes its answer and the compiler refuses a backend that has none. It applies today to `keeps_input` and `memory_change_traces`, which PostgreSQL leaves at the default, and to memory's erase methods, which both backends override | 1 | A few lines for each method. PostgreSQL, and any backend outside this repository (D10) that leans on a default, must then write its `false` or `Unsupported` out, so it should land with suite version 5. Whether that also raises the traits version, which a certification report names, is the owner's decision, as the trait's own note on `keeps_input` says |
| **Capability register and default-body check** | A checked-in register lists each optional capability and each in-tree backend's answer. A "no" names one of two things: the decision that makes it permanent, as the embedded backend's is for key rotation (it keeps per-record key files), or an open issue. An entry with an issue is open, and stops being accepted when the issue closes or the backend gains the method. A test outside the suite holds each backend to the register, and a source scan fails on a trait method with a default body that the register does not name as a convenience right for every backend | 1 | Small: 24 default bodies to sort to start, and two open entries |
| **Shared-rule report** | For each public function and method in `umbel-store`'s rule modules, count the callers in each backend, and list those that one backend calls and the other does not, or that neither calls. It covers only a rule that is already shared; a rule written twice with no shared function is for the checklist, the differential scripts and the repeated read | 2 | Small for free functions and methods with distinctive names. The examples in section 4 are methods, and names such as `matches` and `admits` are used on several types, so a search by name is not enough for them: those need the caller's type. How much it reports that is not a fault is unknown, so it starts as a report |
| **The cross-backend read, repeated** | This review's read of the four domains, as a mode of the [bloat sweep](../../../.claude/skills/sweep-bloat/SKILL.md), run when section 6's step 10 says. Under that skill's rule it files only what a failing test shows: here a refusal-table row, a differential script or a conformance case | all | Four agent reads. It is what found section 4, and it is the backstop for what the tests and checks miss |

The checks follow the [gate rules](../../../.claude/skills/maintain-gates/SKILL.md): each is watched failing before
it is trusted, and an exemption is tied to evidence that expires, an issue or the code itself, never to a date.

### Guidelines

Agents write this code and agents review it, so a guideline works only where one of them loads it. Two places:
a short "Changing a store operation" list in the [architecture](architecture.md)'s cross-cutting rules, and the same
list as questions for the reviewer of any change under `store/`, `store-embedded/` or `store-postgres/`.

1. **Does the answer depend on the engine?** If not, the rule is a function in `umbel-store` with a test against
   both backends, and both backends call it.
2. **No default body that means "not supported".** A new optional capability is a method each backend writes out, so
   leaving a feature off one backend is a line in the change and not an absence.
3. **Every refusal and every order under a limit has a case.** A new error path adds a row to its refusal table,
   which runs against both backends at once and joins the suite at its next version.
4. **A change to one backend says what the other does.** One sentence in the pull request: the other backend already
   behaves so, does not need it, or gets it in a named issue.
5. **A known difference is in the register,** with its issue or the decision that makes it permanent, and not only
   in a comment.

### Considered and not recommended

- **A check that refuses a change to one backend alone.** Of 36 commits since certification, 28 touched one backend,
  most of them rightly, on PostgreSQL's own machinery. A check that is wrong most of the time gets exempted by habit.
  The sentence in guideline 4 asks the same question without the false alarms.
- **Having the suite assert the register.** The suite is one contract for any backend, in this repository or not
  (D10), and runs on a deployer's server with no checkout (D141). The register is held by a test in this
  repository instead.
- **Recording every store call the conformance suite makes and comparing the two recordings.** It would make every
  existing case a differential one, but it needs a forwarding wrapper over all 164 methods and a way to compare
  answers that rightly differ (store ids, revisions, sealed values). Worth a second look only if the differential
  scripts keep finding differences.
- **Generating both backends' operations from one description.** This is option A by another road, with the same
  losses.

### How to tell it works

Section 6 gives the order. The measure is the repeated read: it should find no difference that the register does
not already hold. The count of open register entries, those waiting on an issue, is two today and should fall to
none and stay there.

## 8. What would change this verdict

- **A third full backend.** None is planned. The git-backed knowledge store has its own specification to come and
  holds documents only; a dedicated search engine plugs in at `SearchIndex`, which is already shared (phase 6
  specification, section 10).
- **A high rate of store features.** Since certification, two features in a week needed both backends, and the rule
  code each needed was small.
- **A change to the threat model.** Encryption and keys are about half of the PostgreSQL backend. If a deployment
  could trust its database operator, that is where the size would fall. This review does not recommend it.

## 9. Method and limits

- Line counts are exact (`git ls-files`, non-blank lines). The category splits in sections 2 and 3 are estimates from
  four read-only passes, one per domain, each classifying files by outline and reading the bodies that carry
  behaviour. No Rust was built or run; the bloat sweep's script and two source scans were.
- Section 4's rows marked reported were not read a second time. The rows marked checked were read by this review
  (3, 5, 10 and 18) or by one of its two reviewers (1, 2, 9, 11, 13 and 14).
- Section 7's count of default bodies comes from a source scan of `store/src` outside the conformance suite, and
  which backend overrides each from a search by method name. Its costs are judgements; none of its guards was built,
  and the time the differential scripts would add to the `backends` job was not measured.
- The review did not measure performance, and did not read the plugins or the host outside `src/archive/` and
  `src/moves/`.
