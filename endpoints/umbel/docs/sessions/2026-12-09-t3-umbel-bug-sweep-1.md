# Umbel bug sweep: pending-key AD v2 reseal, lock guard unlock, and PG handshake floor (#4749, #4635, #4683)

- Date: 2026-12-09
- Area: every other area
- Pull request: [#4767](https://github.com/lushly-dev/afd/pull/4767), on `t3/umbel-bug-sweep-1`

- #4749: `bind_pending_memory_keys_in_space` (`store-postgres/src/memory/archive_bind.rs`) and
  `bind_one_staged_memory_record_in_tx` (`store-postgres/src/memory/archive.rs`, when
  `preserved_wrapped_key.is_none()`, keeping same-keyring verbatim restores' `archive_digest` intact)
  now reseal staged AD v1 memory records and versions to native AD v2 on bind, updating
  `aad_version` in both `UPDATE` statements, computing bucketed `stored_bytes`, stripping
  `_v1Envelope`, and preserving `_archivedStoredBytes` so `content_digest` stays unchanged.
  `tests/it/archive/pg.rs` pins AD v2 on both tables, `store-check`, and `contentDigest` parity
  across keyless restore followed by binding restore.
- #4635: `MoveLock` (`src/moves/record.rs`), `StateLockGuard` wrapping the state-move and workspace
  locks (`src/moves/state_abort.rs`), `SingleServeGuard`, and `StateMoveWriteGuard`
  (`store-embedded/src/state/mod.rs`) now call `File::unlock()` in `Drop` before closing their file
  descriptors, and the shared-lock guards construct the guard before the post-lock fence re-check so
  early error returns unlock too. Unit tests verify immediate release and Unix concurrent-spawn
  release.
- #4683: `PgConnectConfig::handshake_timeout` (`store-postgres/src/connect.rs`) now floors the
  initial TCP + TLS + SCRAM-SHA-256 + `SELECT 1` handshake timeout at `2000` ms while keeping
  `lock_timeout_ms` for PostgreSQL session `lock_timeout` and pool wait/recycle timeouts. This stops
  short `store.lock_timeout_ms` values (such as `pass12`'s `200` ms) from starving cold handshakes
  under load.
