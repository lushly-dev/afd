# Phase 6 step 2, PR 5: conformance suite version 4 and the embedded backend certified

- Date: 2026-11-29
- Area: phase 6, backends
- Pull request: [#3513](https://github.com/lushly-dev/afd/pull/3513), on `t3/umbel-conformance-suite-v4`
- Issue: [#3284](https://github.com/lushly-dev/afd/issues/3284)

The last of step 2's five pull requests. The conformance suite is version 4: 38 groups
(`conformance::GROUP_NAMES`), the 22 it had and the 16 of section 3.3. `run_suite` takes the
stores' factory, the writer children and a state factory; a space's stores now carry its
`StoreAdmin` and the backend's `Hooks` (carrying memory keys to an imported copy, seeding a fault
for `check`, starting an epoch). The writer child gains kinds that hold a handle, retire the space,
forget or erase records, rotate a batch or repeat a write until killed, and stops at three named
crash points, `retire-mark`, `erasure-before-keys` and `forget-keys`. The state groups run on the
suite's own `Projection`, with state children racing among processes.

The embedded backend passes it whole: 38 groups, 244 cases, no failure and no skip
(`store-embedded/tests/it/conformance.rs`, `cargo test -p umbel-store-embedded --test it
conformance::`, macOS, 2026-11-29). `Report::assert_certified` holds a run to that and answers the
`certification.v1.json` report, which `Certification::sign` gives its `mac`; a host test validates
it against the schema. For the suite the embedded backend gained `EmbeddedBackend::open_space_in`
(a space opened from its own directory, an unfinished retire rolled forward first), the
suite's crash point names beside its own, and an `import-memory` fail point.

Every new group catches a broken backend. `store/tests/it/conformance_v4.rs` shows a store that
ignores the blocking guard failing `instances`, and runs `rotation`'s epoch branch, which the
embedded backend never reaches, against an in-memory key admin with epochs, passing it correct and
failing each of four faults. `umbel-store` cannot use the embedded backend in its own tests, so
`store-embedded/tests/it/suite_v4_detects/` breaks the embedded backend one way at a time with a
decorator for every other new group. Two faults first went uncaught and changed the suite: the
crash children were always killed just after a write finished (they are now killed 0, 5 and 40 ms
after their second, fourth and sixth), and the state cases crossing processes used fixed early
times that a store purging by the wall clock at open threw away (they now use the wall clock).

Carried items: PR 2's import rollback after a late memory failure, which no input reaches past the
import's checks, is `import_rollback.rs`, a child importing with `import-memory` failing (it fails
without the rollback). The erasure group's copy case goes through `StoreAdmin`'s export and import
for a version 4 backend. `partitioned_stats.rs`'s differential probes moved into `exactness` and
`memory_exactness`; it keeps the embedded index's tie window and recall's ceiling. Four of the
access fixture's ids are now non-ASCII or differ from another only in case.

The specification's amendments from step 2 list each choice, among them that an archive file's
`sha256` and digest checks are `store-restore`'s (step 6), since `StoreAdmin::import` reads items;
and a new follow-up for step 6: an import killed between its two databases leaves the documents
without the memory, and nothing marks it.

The review (GPT-6.2 Astra and Opus 5.5, both `high`) asked for changes twice. The first pass found
18 blockers between them, among them a certification that accepted invented or missing cases, a
crash case whose reader was narrower than the child's writes (a real flake on a lightly loaded
host), recovery checks that `repair` or a later writer could mask, interrupted index and graph
writes never inspected, rotation counted by an estimate and stopped by a graceful close, an archive
case assuming key files, snapshot and catch-up cases that could pass without the concurrency they
test, and fault tests accepting any failure. The re-check (Opus approved; GPT found seven more:
duplicate groups, a retire checked one open late, a crash point not proven reached, a created
record allowed to vanish, the rotation child's handle closing early, event timing and an archive
race) led to a second round, and its re-check to a third: a catch-up stopped inside the suite's own
projection rather than by timing, the archive writer always stopped, readable crash records held to
the log, a `sealed_under` hook because rotation counts can cancel, and backends naming the crash
point they stop at. Each fix is in the amendments; certification, fault detection and the whole
embedded suite pass after it.
