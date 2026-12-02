# Embedded memory schema v3: preserve unresolved PG wrapped descriptors and AD v2 mirrors

- Date: 2026-12-01
- Area: phase 6, backends
- Issue: [#3701](https://github.com/lushly-dev/afd/issues/3701)
- Branch: `t3/umbel-embedded-schema-v3-3701`
- Decisions: [D82, D83, D143, D214](../decisions.md)

Preserved unresolved PostgreSQL epoch-wrapped memory descriptors and AD v2 mirrors across `PG -> Embedded -> PG` archives without relabeling AD v2 ciphertext as AD v1:

- **Embedded memory schema v3 (`store-embedded/src/memory/{schema,pool,rows}.rs`, `store-embedded/src/archive/{checks,mod,export,import,unresolved}.rs`):**
  - Bumped `MEMORY_SCHEMA_VERSION` from `2` to `3` with `MEMORY_MIGRATE_V2_TO_V3` (`unresolved_pg_records` and `unresolved_pg_versions`, both `STRICT, WITHOUT ROWID`) under D214 pre-migration copy protection.
  - Added both staging tables to `BACKUP_TABLES`, `erase_rows`, `clear_memory`, and `is_memory_empty`.
  - Added `UnresolvedPgStage` (`unresolved.rs`) to validate `aad`, `sealed["recordMirror"]`, `sealed["versionMirror"]`, and `ArchiveMemoryKey::Wrapped` during embedded import and stage them atomically inside `PendingMemTx`.
  - Updated `export_memory_items` and `export_memory_keys` to join the staging tables (falling back cleanly on unmigrated v1/v2 read-only snapshots) so staged records re-emit their exact `aad`, mirrors, and `Wrapped` key descriptors.
- **Host archive restore (`src/archive/{restore,keys}.rs`, `docs/first-hosted-release.spec.md`):**
  - Permitted `ArchiveMemoryKeys::Keyfile` archives carrying staged unresolved `Wrapped` descriptors (symmetric with PostgreSQL archives carrying pending `Keyfile` descriptors), and taught `prepare_for_embedded` / `prepare_embedded_from_keyfile` to preserve staged `Wrapped` records with `KEYRING_EPOCH_MISSING` across `Embedded -> Embedded` restores.
  - Updated `docs/first-hosted-release.spec.md` to record `memory.sqlite3` v3.
- **Tests (`store-embedded/tests/it/{lane_schema,admin_archive,import_rollback}.rs`, `tests/it/archive/{mod,edge,pg_unresolved}.rs`):**
  - Added embedded unit/integration tests for v2 -> v3 migration + pre-migration read-only export, multi-version AD v2 + legacy AD v1 wrapped staging/export/re-import/D214 backup/`forget` cleanup, and tamper/orphan rejections.
  - Added host `Embedded -> Embedded` mixed-descriptor test (`edge.rs`) and end-to-end live PostgreSQL `PG -> Embedded (missing epoch) -> store-backup -> PG (restored epoch)` test (`pg_unresolved.rs`, runs in CI `Umbel backends` jobs).
