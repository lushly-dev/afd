# Phase 6 step 4c: PostgreSQL DocumentStore, GraphStore and StoreAdmin (`umbel-store-postgres`)

- Date: 2026-11-30
- Area: phase 6, backends
- Issue: [#3308](https://github.com/lushly-dev/afd/issues/3308)
- Pull request: [#3653](https://github.com/lushly-dev/afd/pull/3653)
- Branch: `t3/umbel-postgres-documents-graph-admin`

Implemented the production PostgreSQL `DocumentStore`, `GraphStore`, `StoreAdmin` and
`SpaceSnapshot` in `endpoints/umbel/store-postgres/` (`umbel-store-postgres`), replacing step 4b's
temporary rotation harness (`tests/it/rotation_docs.rs`), passing all 9 step-4c conformance
groups against separate PostgreSQL content/keyring clusters and SoftHSM (`Pkcs11KeyService`), and
passing `canary.rs` against separate PostgreSQL clusters with `TestKeyService`:

- **Shared space context and host-side sorted-id cache (`space.rs`):**
  - `PgSpaceContext` shares the content `PgPool`, `Keyring` cache, `SchemaName`, `PgKeyAdmin`
    wiring, epoch-preload/retry helper (`with_read_snapshot`), and `SortedIdCache`.
  - `SortedIdCache` caches sorted UTF-8 ids per `(doc_rev, live_epochs, reader, prefix)` with a
    60-second idle TTL enforced by a `Drop`-stopped exact-deadline reaper thread (disabling caching
    if the thread cannot spawn), a `DEFAULT_ID_CACHE_MAX_IDS` (100,000) total-id memory cap, and
    monotonic `generation` + `min_doc_rev` watermarks rejecting stale in-flight fills after writes,
    deletes, imports or retires.
  - Added `pub id_cache_size: Option<usize>` to `umbel_store::admin::SpaceShow` (`Some(...)` on
    PostgreSQL, `None` on embedded) per section 4.6.
- **Documents, records and changes (`documents_codec.rs`, `documents.rs`, `records.rs`):**
  - `PgDocumentStore` implements documents (`get`, `get_meta`, `put`, `put_held`, `hold_document`,
    `unheld_documents`, `delete`, `list_documents` in byte order with cursor/prefix/collection),
    records (`get_record`, `put_record`, `delete_record`, `list_records`, `forget_record_history`
    re-sealing redacted change rows under a freshly minted 256-bit `DataKey`), changes (`changes`,
    `head`, `readable_head`), and cross-epoch replacement/update across all `live_epochs` so
    `rotate_step` never hits a primary-key collision.
  - Synchronises `graph_nodes`/`graph_edges` access columns atomically when a document's access
    changes or when a document is deleted (`[]` access, visible only to derivation until
    `graph.apply(None)`).
  - B1 records-lane methods (`lane`, `standing`, `matching`, `quota`, `doc_own`) return
    `StoreError::Unsupported` on schema v1 and are tracked as a phase 6 follow-up ahead of step 4f
    certification.
- **Graph (`graph.rs`):**
  - `PgGraphStore` implements `apply`, `clear`, `applied` (in a `REPEATABLE READ` snapshot),
    `subgraph`, and `neighbors` with cross-epoch `readable_node_set` endpoint verification so edges
    whose endpoints are unreadable are never leaked even mid-rotation.
- **Admin, MVCC snapshots, archive and crash-safe retirement (`admin.rs`, `archive.rs`,
  `rotation.rs`):**
  - `PgSpaceAdmin` implements `show` (single `REPEATABLE READ READ ONLY` transaction computing
    `head`, `graph_applied`, `index`, `database_bytes` via `pg_class`/`pg_namespace`, verified
    `counts`/`totals` with cross-epoch edge endpoint filtering, and `id_cache_size`), `check`
    (verifying mirrors, dense changes, two-way live document/record agreement against the replayed
    change log to catch revived/rolled-back/withheld rows, graph `applied <= head`, and RLS),
    `freeze`/`thaw`, `retire`/`retire_resume` (with `testkit`-gated `UMBEL_TEST_CRASH_AT=retire-mark`
    crash point and `open_and_roll_forward()` verifying the live epoch key on non-retired spaces),
    and `keys`.
  - `PgSpaceSnapshot` captures in one `REPEATABLE READ READ ONLY` transaction and holds a shared
    PostgreSQL advisory lock (`SharedExportLease` on `AdvisoryNamespace::RotationLease`) plus a
    non-retired head check across `export`, `archive_digest` and `content_digest` (checking lease
    liveness before each item), preventing `retire()` from returning while the export lease session
    stays connected and streams plaintext.
  - `PgSpaceAdmin::import` validates dense changes, change `AccessSet`s, two-way document/record
    consistency with changes, and `graph.rev <= max_change_rev` before committing in one
    transaction.
- **Tests (`tests/it/conformance.rs`, `tests/it/canary.rs`, `tests/it/rotation.rs`):**
  - Runs all 9 step-4c conformance groups (`documents`, `records`, `changes`, `envelope`, `access`
    with the 1 expected `index` skip until step 4d, `graph`, `admin`, `archive`, `rotation`)
    against separate PostgreSQL clusters and SoftHSM (`Pkcs11KeyService`).
  - `canary.rs` (against separate PostgreSQL clusters with `TestKeyService`) scans raw `PGDATA`
    heap files (`base/`), `pg_wal/` segments, and `pg_dump` output across all 3 base64/base64url
    alignment offsets with separate positive controls in `pg_dump`, `base/`, and `pg_wal/`,
    verifying zero plaintext leakage across document ids, bodies, frontmatter, envelopes/principals,
    record bodies, graph labels, and deleted document ids.
  - Focused PostgreSQL regressions cover cache hits/invalidation, held docs, `forget_record_history`
    distinct-DataKey proof, cross-epoch `show` edge filtering, `check` detection of revived,
    rolled-back and withheld rows, import integrity checks (including mismatched change access),
    canonical RFC 3339 change-feed archive round-trip, deterministic old-epoch replacement,
    export-vs-retire serialization (including lease-session disconnect fail-closed), and live
    reopen `EpochMissing` refusal.
