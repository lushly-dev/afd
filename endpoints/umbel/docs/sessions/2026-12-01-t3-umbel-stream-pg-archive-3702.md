# Streaming PostgreSQL archive export, digests, and import (#3702)

- Date: 2026-12-01
- Branch: `t3/umbel-stream-pg-archive-3702`
- Issue: [#3702](https://github.com/lushly-dev/afd/issues/3702) (follow-up from [#3315](https://github.com/lushly-dev/afd/issues/3315) / epic [#1546](https://github.com/lushly-dev/afd/issues/1546))

## Summary

Eliminated full-archive `Vec<ArchiveItem>` and `HashMap<(String, u32), ContentHash>` buffering in
`umbel-store-postgres` across snapshot capture/export, digest computation, import, and pending-key
binding verification:

- **Streaming `PgSpaceSnapshot` & digests (`store-postgres/src/archive_stream.rs`, `memory/archive_stream.rs`, `lane/archive.rs`):**
  - `PgSpaceSnapshot::capture` pins one `REPEATABLE READ READ ONLY` transaction on a dedicated
    connection (`PgDedicatedConnection`) with transaction-local
    `idle_in_transaction_session_timeout = '0'`, synchronous `ROLLBACK` on drop from blocking
    threads, and best-effort async `ROLLBACK` fallback from unguarded async threads.
  - `export`, `archive_digest`, `content_digest`, and `stream_digests_on_client` (reused by
    pre-commit verification in `import_items_with_keys` and `bind_pending_memory_keys`) scan only
    lightweight mirror/key headers via `NO SCROLL` cursors, fetch full payloads in bounded chunks
    (`<= 64` docs/records/memories, `<= 16` graph origins) plus chunked record-lane standings, and
    keyset-paginate `changes` and `memory_changes` (`WHERE rev > $1 ORDER BY rev ASC LIMIT 64`).
  - Memory plaintext hashes are computed on the fly only when `content_digest` is requested, and
    `SharedExportLease::verify_alive()` remains enforced before every item delivered to `sink`.
- **Streaming `import_items_with_keys` (`store-postgres/src/archive_import.rs`, `memory/archive_import_stream.rs`, `memory/archive_import.rs`):**
  - Streams bounded producer batches (`<= 64` items and `<= 4 MiB` zero-allocation estimate) over a
    capacity-2 `SyncToAsyncChannel` (safe from both plain OS threads and `in_blocking` on
    `current_thread` runtimes) into one ACID `head FOR UPDATE` PostgreSQL transaction (retaining
    lightweight O(n) per-item sort/validation metadata and at most one active record's tokenized
    memory columns).
  - Verifies `head.live_epochs` and empty target before pulling item #1 from the caller iterator,
    lazily preloads `MemoryKey::Wrapped` epochs on the sync thread, folds in-order `changes` in
    O(1), binds pending `Memory` rows in place when `MemoryKey` arrives (while also handling
    out-of-order `Graph`, `MemoryKey`, `MemoryChange`, and `Change` streams identically), and
    awaits explicit `tx.rollback().await` on any iterator, validation, or digest mismatch error.
- **Tests:**
  - Local unit tests in `archive_import.rs` (`SyncToAsyncChannel` backpressure, early receiver
    drop, `current_thread` + `spawn_blocking` + `in_blocking`, and `ChangeLogValidator` canonical /
    out-of-order / gap cases).
  - Live PostgreSQL integration test `store-postgres/tests/it/archive_stream.rs` crossing
    `CURSOR_FETCH_BATCH = 256` and all 64/16-item chunk boundaries (including declared lane
    records with decisions), MVCC snapshot isolation, early sink abort + snapshot reuse,
    mid-stream rollback across flushed batches, and canonical + reversed non-canonical imports.
