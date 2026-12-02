# Phase 6 step 6: space archives (`store-backup` and `store-restore`)

- Date: 2026-12-01
- Area: phase 6, backends
- Issue: [#3315](https://github.com/lushly-dev/afd/issues/3315)
- PR: [#3706](https://github.com/lushly-dev/afd/pull/3706)
- Branch: `t3/umbel-phase6-space-archives`
- Follow-ups: [#3701](https://github.com/lushly-dev/afd/issues/3701), [#3702](https://github.com/lushly-dev/afd/issues/3702)
- Decisions: [D82, D83, D87, D143, D214](../decisions.md)

Implemented portable `space-archive.v1` backups and cross-backend `store-restore` across embedded and PostgreSQL backends, closing step 6's two 2026-11-29 follow-ups:

- **Incremental digests & streaming embedded import (`store/src/archive.rs`, `store-embedded/src/{archive/,memory/keys.rs,move_state.rs,admin.rs}`):**
  - Added `ArchiveDigestHasher`, `ContentDigestHasher`, and `SpaceSnapshot::memory_store_id()` in `umbel-store`.
  - Streamed embedded snapshot digest computation and `import`, added `is_space_empty_readonly` (checking `record_kinds` too without provisioning missing files), applied macOS machine-backup exclusion (`D87`) to `memory.sqlite3`/`-wal`/`-shm` before `erase::rebuild`, populated `memory.keys` directly at mode `0600` without ever writing live keys to temporary files (§6.2), and added durable `meta.import_in_progress` crash recovery fencing already-open handles with `StoreError::Busy` and pinning post-import WAL snapshots before clearing the fence (`import_archive_verified`).
- **PostgreSQL cross-backend key helpers, atomic verification & production pending-row binding (`store-postgres/src/{archive.rs,archive_keys.rs,memory/{archive_import,archive_bind}.rs}`):**
  - Added `unwrap_archive_memory_keys` / `unwrap_archive_memory_keys_multi` (multi-backend and multi-keyring duplicate-epoch resolution, `preferred_keys` tracking for same-keyring digest preservation), `open_archived_memory_v2` (authenticating every mirror field including required `flags`/`flagged`, `agent`, `observations`, and version envelope), `PgSpaceAdmin::import_archive_verified` (verifying `archive_digest`/`content_digest` inside the write transaction before commit), and production `PgSpaceAdmin::bind_pending_memory_keys` (authenticating pending rows via `_pendingArchiveDigest` and per-row AEAD, applying D83 forget/purge markers including marker-only keyfiles, and reporting post-bind `archive_digest`/`content_digest` before commit).
- **Host space archive writer, streaming verifier & `store-restore` (`src/archive/{mod,backup,stream,keys,restore}.rs`, `src/commands/{store_backup,store_restore}.rs`, `Cargo.toml`):**
  - Switched `store-backup` to `space-archive.v1` with `0700`/`0600` permissions, `rustix` `O_NOFOLLOW | O_NONBLOCK` and `renameat_with(NOREPLACE)` across all Unix builds (and Windows `FILE_FLAG_OPEN_REPARSE_POINT`), `keys: "excluded"`, and plaintext-knowledge disclosure.
  - Built k-way streaming `CanonicalArchiveStream` (shared 32 MiB line cap for non-graph files and 512 MiB for `graph.jsonl` enforced on both write and read, per-file SHA-256/count, strict canonical order, cross-item rev-continuity and 1-to-1 `memory-keys.jsonl` / `manifest.memoryKeys` checks) and in-process key handling across all four directions (`embedded↔embedded`, `embedded↔postgres`, `postgres↔postgres`), D214 physical backup backwards compatibility on embedded spaces, `KEYRING_EPOCH_MISSING`, `knowledge-index` rebuild (`STORE_INDEX_NOT_REBUILT`/`STORE_INDEX_REBUILD_FAILED`), and post-restore `store-check`.
- **Tests & CI (`tests/it/archive/{mod,edge,pg}.rs`, `tests/it/store_commands.rs`, `store-embedded/tests/it/import_rollback.rs`, `store-postgres/src/archive_keys.rs`, `.github/workflows/umbel.yml`, `scripts/affected/suites.generated.mjs`):**
  - Verified all four restore directions against live PostgreSQL + SoftHSM with complete multi-actor (`ada`/`ben`) recall parity, zero secret leakage, D83 pre-forget & marker-only pending bind, `_pendingArchiveDigest` mismatch refusal, mixed PG→Embedded refusal, destroyed-epoch `KEYRING_EPOCH_MISSING`, crash-recovery & `Busy` fencing, history-only embedded restores, oversized-line/cross-item tamper checks, concurrent-write snapshot prefix exclusion, and failing `knowledge-index` warnings; wired `archive::` into `umbel.yml`'s `backends` job.
