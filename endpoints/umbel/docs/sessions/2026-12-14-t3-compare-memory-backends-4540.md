# Both store backends share memory ranking and stored format rules in umbel-store

- Date: 2026-12-14
- Area: phase 6, backends
- Pull request: [#5269](https://github.com/lushly-dev/afd/pull/5269), on `t3/compare-memory-backends`

The fourth domain of [#4540](https://github.com/lushly-dev/afd/issues/4540) under
[D245](../decisions.md): how both store backends compute reader-scoped FTS5 BM25 scores and
recall tie-breaking order, serialize and parse idempotency receipts, encode and decode D82 sealed
body and version envelope JSON, convert memory wire enums (`InvalidationReason`,
`MemoryChangeKind`, `Sensitivity`, `MemoryFlag`), extend renewal expiries, and enforce memory
storage/rate quotas. Embedded's `store-embedded/src/memory/{rank,write,rows}.rs` and PostgreSQL's
`store-postgres/src/memory/{recall,write,codec}.rs` each carried their own copies of these pure
rules.

- `umbel_store::memory::rank` now holds `Phrase`, `Columns`, `Corpus`, `score`, `rounded`,
  `RecallRankKey`, and `cmp_recall_rank` (with `idf` flooring non-positive and `NaN` values to
  `1e-6`).
- `umbel_store::memory::format` now holds `StoredBody`, `encode_body_plain`, `decode_body_plain`,
  `split_version_envelope`, `merge_version_envelope`, `receipt_to_json`, and `receipt_from_json`,
  preserving exact persisted JSON bytes across both backends (pinned in unit tests).
- `InvalidationReason::parse`, `MemoryChangeKind::{as_str,parse}`, `Sensitivity::{as_str,parse}`,
  `Renew::extended_expiry`, and `Quota::check` now live once in `umbel-store`.
- Both `SqliteMemoryStore` and `PgMemoryStore` call these pure helpers while preserving their own
  SQL/FTS5/portal queries, RLS/keyed lookups, sealing, locking, and transaction boundaries
  (removing `store-embedded/src/memory/rank.rs` and 688 net source lines across the two backend
  crates: 188 added, 876 deleted).
- Two strictness/error-alignment notes on `merge_version_envelope`:
  - Valid decrypted JSON that is neither `null` nor a JSON object (e.g., `123`, `[]`) is now
    refused with `SealInvalid { id }` on both backends instead of silently leaving all sealed
    fields empty.
  - Malformed fields inside an already-decrypted sealed version payload now return
    `SealInvalid { id }` on both backends (previously `Corrupt` on embedded, `SealInvalid` on
    PostgreSQL). Because embedded `recall` counts `SealInvalid` as `unreadable` and skips it
    while PostgreSQL `recall` propagates `open_full_version`'s error, this widens a pre-existing
    bad-JSON recall difference to mistyped fields; recorded in [STATUS.md](../STATUS.md#follow-ups-phase-6-backends).

Comparing both backends before extraction showed matching behavior across BM25 column weights,
length normalization, reader-scoped IDF, multi-word phrases, short and `> 6`-char prefixes (with
a `"rollbar"` distractor), four-level tie-breaking (including an IDF-floor four-decimal rounding
tie), idempotency receipt JSON round-trips, and stored format round-trips.
`store-postgres/tests/it/memory_ranking_formats.rs` pins that behavior against both
`SqliteMemoryStore` and `PgMemoryStore`, passing before extraction and after extraction alongside
`umbel-store` unit/integration tests, `umbel-store-embedded` (including full conformance and
`memory_conformance::`), and `umbel-store-postgres` (`memory_ranking_formats::`, `memory_lookup::`,
`capability_register::`, `archive_memory_confirmation::`, `differential::`, and full PG
conformance).

No store traits, conformance suite cases, or D240 move policy were changed. `#4540` stays open for
wiring the four remaining uncalled shared helpers (`Retention::past_purge`, `AsOf::matches`,
`ScopeQuery::admits`, and `MemoryCursor::precedes`).
