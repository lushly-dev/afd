# Create empty memory.keys for keyless history-only embedded restores

- Date: 2026-12-28
- Area: phase 6, backends
- Branch: `t3/ready-lushly-dev-afd-6259`

For [#6259](https://github.com/lushly-dev/afd/issues/6259), `prepare_restore_keys` in
`endpoints/umbel/src/archive/keys.rs` now builds an empty `KeyfileExport` carrying the archive's
`storeId` (with `memoryKeys: "present"`) when restoring a history-only embedded archive (no live
memory records) with neither `keys=` nor a local `memory.keys` file. Live-memory archives still
refuse with `MEMORY_KEYS_MISSING` and write nothing. `resolve_embedded_keyfile_source` also checks
`fs::symlink_metadata` when `keys=` is omitted so a directory or dangling symlink at `memory.keys`
is refused with `STORE_RESTORE_INVALID` before `store.sqlite3` is written. Amended section 6.2 of
`endpoints/umbel/docs/phases/6-backends/spec.md` to record the history-only behaviour.

Added two failing-first integration tests in `endpoints/umbel/tests/it/archive/edge.rs`
(`history_only_embedded_memory_archive_restores_without_keys_flag_and_accepts_new_writes` with a
one-live-memory control, and `history_only_embedded_restore_refuses_non_regular_local_keyfile_entry`),
both proved `failed-as-expected` against base `1809dbc4d037` via
`node scripts/report-test-changes.mjs --prove-added`. Verified on 2026-12-28 with `pnpm check`,
Umbel `cargo fmt`/`clippy`/workspace and `store-postgres` tests.
