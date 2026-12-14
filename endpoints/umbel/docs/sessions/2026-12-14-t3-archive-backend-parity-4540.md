# Both store backends read an archived standing and own mark with one rule

- Date: 2026-12-14
- Area: phase 6, backends
- Pull request: [#5185](https://github.com/lushly-dev/afd/pull/5185), on `t3/archive-backend-parity`

The first domain of [#4540](https://github.com/lushly-dev/afd/issues/4540) under [D245](../decisions.md): how an
archive import reads a record's `standing` and a document's `own` mark. Embedded's `archive/lane.rs` and PostgreSQL's
`lane/archive.rs` each parsed the raw JSON and each decided which lane rows survive a restore.

- `umbel_store::archive` now holds `ArchivedStanding::parse`, which checks every member and gives typed fields before
  anything is written, `ArchivedStanding::plan_import`, the keep-or-stale decision (unindexed promotion, wording and
  match bindings, fail-closed clearing of unproven evidence, vectors and affirmation), `ArchivedKindDecls`, which refuses
  two declarations for one `(ns, kind)` in one archive, and `ArchivedOwn::parse`. `unindexed_standing_json` is the
  export shape both backends write for an unindexed record.
- Both importers call these and keep only their writes, inside the import's transaction. Locking, encryption and the
  rows themselves stay with each backend.

Malformed members that one or both importers accepted are now refused as `Invalid` on both, with nothing written: a
`kindStale` that is not a boolean (both read it as `false`), an `unindexed` or `verbatim` that is not a boolean, an
`affirmedSeq` that is not an integer, a `speaker` or `traceId` that is not a string on evidence, a decision or an `own`
mark (embedded stored `NULL` for a non-string `own.speaker`; PostgreSQL failed as `Corrupt`), and a negative
`createdRev`, decision `seq` or `own.rev`. No exporter writes any of these. PostgreSQL's legacy schema-v1 reindex reads a
sealed standing with the same parser, so such a row there now fails as `Corrupt`; v1's writers produced typed values.

PostgreSQL seals the archived `own` mark unchanged, as before, because a verified restore compares the re-export with the
archive's digest. Standing flags are stored sorted and once each on both backends: PostgreSQL already did, embedded kept
them as written, and every exporter writes them sorted.

`store-postgres/tests/it/archive_standing.rs` imports the same acceptance and refusal archives into both backends and
requires the same answer: the same lane state for each accepted archive, and `Invalid` with no rows for each refused one.
Its first run on the base (2026-12-14) showed the differences above; with the shared rule it passes, as do
`lane_regressions`, `migrate`, `differential_archive` and the `umbel-store` and `umbel-store-embedded` suites.

The D240 move policy, the store traits and conformance suite version 5 ([#4543](https://github.com/lushly-dev/afd/issues/4543))
are not part of this step; #4540's other domains stay open. Four differences the review found in this domain predate it
and are open in [#5158](https://github.com/lushly-dev/afd/issues/5158): vector lengths and repeated models, timestamps,
repeated decision `seq`, and embedded rewriting a sparse `own` mark on export.
