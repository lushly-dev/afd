# Phase 6: PostgreSQL record-lane methods (`umbel-store-postgres`, schema v2)

- Date: 2026-12-01
- Area: phase 6, backends
- Issue: [#3655](https://github.com/lushly-dev/afd/issues/3655)
- Pull request: [#3685](https://github.com/lushly-dev/afd/pull/3685)
- Branch: `t3/postgres-record-lane-methods`

Implemented `DocumentStore`'s declared record-lane methods on PostgreSQL in
`endpoints/umbel/store-postgres/` ahead of step 4f certification (`#3311`):

- **Schema v2 & idempotent migration (`schema.rs`, `migrate.rs`, `seal.rs`):**
  - Bumped `SCHEMA_VERSION` from `1` to `2` and added 10 per-space tables (30 total, zero `jsonb`):
    3 shared (`record_kinds`, `record_lane_meta`, `doc_standing`), 6 access-checked (`record_lane`,
    `record_terms`, `record_keys`, `record_vectors`, `record_evidence`, `record_decisions`), and
    1 privileged (`record_charges`); 25 epoch-bearing tables in total.
  - Added identity surrogate `records.rec_uid` with `ON DELETE CASCADE` from `record_lane (rec_uid)`
    and child lane tables so logical record deletes cascade derived rows while in-place updates
    preserve `rec_uid`.
  - `migrate_meta` and `migrate_space` upgrade existing v1 spaces idempotently (`Upgraded { from: 1 }`),
    seed stale `record_kinds` sentinels for pre-v2 `(ns, kind)` pairs, fail closed (`Corrupt`) if
    an existing v2 space is missing `record_lane_meta` or has `next_lane < max(lane)`, grant runtime
    DML/sequence usage, and apply all four per-command forced RLS policies across all 30 space tables.
  - Added `LookupDomain::LaneTerm`, `LookupDomain::LaneKeyValue`, and `LookupDomain::LaneMatchDigest`.
- **Record-lane implementation (`src/lane/`, `store/src/traits.rs`, `src/plugins/record_services.rs`):**
  - Implemented all 12 methods plus `DocumentStore::lane_state` (used by `svc_record_match` over
    shared `record_kinds` metadata so corrupt hidden rows cannot break unrelated matches; `lane_status`
    runs as a read-only `admin` aggregate query) with D212 mirror-verified write quotas, `#3406`
    explicit unmark principal, `#3417` `inherit_access_from`, BM25 ranking and bidirectional
    word+vector matching (verifying returned `record_terms` postings against authenticated
    `sealed_lane.texts` and streaming oversized rarest-term gathers via server-side portal), and
    generation-fenced chunked rebuilds that preserve legacy v1 `records.sealed_meta.standing` and
    resync retained evidence/vector/decision access after undeclared access changes.
  - Every reader query on all 6 access-checked lane tables enforces both forced RLS and explicit
    `AND access OPERATOR(pg_catalog.&&) $reader`; `record_decisions` and `record_evidence` lookups
    fetch by primary key without filtering on plain `decision`/`verbatim` so tampered plain columns
    fail closed with `StoreError::Corrupt`.
  - `doc_standing` (`SPACE_SHARED_TABLES`) carries sealed attestation facts only so `read` mode
    computes `OwnBasis` for unreadable cited documents without escalating `umbel.mode`, while
    cross-checking against reader-filtered `documents` and lazily backfilling pre-v2 documents.
  - Undeclared `put_record` writes a stale sentinel in `record_kinds` so forced-RLS reads always
    observe staleness.
- **Rotation, archives, `check()`, and retirement (`lane/{rotation,archive,check}.rs`, `rotation_rows.rs`, `archive.rs`, `admin.rs`, `memory/testkit_carry.rs`):**
  - `rewrap_lane_units` atomically rotates each lane unit's 6 tables together; `rewrap_doc_standing`
    and `rewrap_record_decisions` rotate independently; mid-rotation mutations (`put_declared_record`,
    `put_record_vector`, `reindex_records` vector writes, `decide_record`, `mark_document_own`,
    `unmark_document_own*`, `hold_document`) move old-epoch units/rows onto `current_epoch`;
    `destroy_epoch` enforces zero references across all 25 tables.
  - `PgSpaceSnapshot::export` and `PgSpaceAdmin::import` round-trip document `own`/`held` and
    record `standing` payloads (including stale kinds with `laneWordingHash`/`laneMatchDigest`,
    unindexable stale bodies, and unindexed retained decision history) identically to
    `store-embedded` in both directions, rebuilding derived indexes and `doc_standing` on import;
    `carry_memory_keys_after_import` rewraps `doc_standing` and all lane tables alongside memory;
    `PgSpaceAdmin::check()` verifies every lane table's seals, mirrors, `rec_uid` linkage, derived
    terms/keys, posting totals, charges, `affirmed_seq` targets, and `doc_standing`.
- **Verification:**
  - Conformance groups `lane` (18), `standing` (17), `matching` (18), and `quota` (7): 60/60 passed,
    0 skips against separate PostgreSQL clusters and SoftHSM (`Pkcs11KeyService`).
  - Extended `tests/it/canary.rs` (12 record-lane canaries, cluster stopped before `PGDATA` scan),
    `tests/it/rls.rs` (all 30 space tables), `tests/it/migrate.rs` (v1→v2 upgrade, legacy v1 standing
    preservation, `record_lane_meta` fail-closed checks), and added `tests/it/lane.rs` and
    `tests/it/lane_regressions.rs` (rotation, tamper, archive round-trip, carry-keys, cascade,
    corrupt-hidden isolation, access resync, and generation-fenced reindex).
