# Streaming PostgreSQL archive export, digests, and import (#3702)

- Date: 2026-12-01
- Area: phase 6, backends
- Branch: `t3/umbel-batch-patterns-pg-schema` ([#3777](https://github.com/lushly-dev/afd/pull/3777))
- Issue: [#3702](https://github.com/lushly-dev/afd/issues/3702) (batch companions: [#2824](https://github.com/lushly-dev/afd/issues/2824) already landed in [#3735](https://github.com/lushly-dev/afd/pull/3735), [#3711](https://github.com/lushly-dev/afd/issues/3711) already landed in [#3765](https://github.com/lushly-dev/afd/pull/3765), [#3701](https://github.com/lushly-dev/afd/issues/3701) covered by [#3773](https://github.com/lushly-dev/afd/pull/3773), [#1931](https://github.com/lushly-dev/afd/issues/1931) deferred per [D213](../decisions.md))

Phase 6 backend follow-up shipped from the planned Umbel batch:

- **[#3702](https://github.com/lushly-dev/afd/issues/3702) (Streaming PostgreSQL archive export,
  digests, and import):** Replaced `PgSpaceSnapshot`'s full `Vec<ArchiveItem>` buffer with a pinned
  `REPEATABLE READ READ ONLY` transaction on a dedicated connection (`idle_in_transaction_session_timeout = '0'`)
  streamed through PostgreSQL `NO SCROLL` cursors (`CURSOR_FETCH_SIZE = 256`), `EXPORT_BATCH_SIZE = 64`
  `ANY($1)`/`unnest` chunks, and `BoundedBridge` (`Condvar` + `tokio::sync::Notify`) under
  `SharedExportLease` with unwind-safe abort guards and re-entrancy rejection. Refactored
  `import_items_with_keys` and `StreamingMemoryImporter` to stream 64-item batches directly into
  one `head FOR UPDATE` ACID transaction with keyset-paginated in-place pending binding, deferred
  out-of-order change validation, orphan early-key / mixed live+tombstone rejection, immediate abort
  rollback, and streaming pre-commit digests
  (`store-postgres/src/{archive,archive_stream}.rs`, `store-postgres/src/memory/{archive,archive_bind,archive_import,archive_import_tail}.rs`,
  `store-postgres/tests/it/conformance.rs`).
- **Batch dispositions (not in this PR):**
  - **[#2824](https://github.com/lushly-dev/afd/issues/2824):** Already closed via [#3735](https://github.com/lushly-dev/afd/pull/3735) on `main`.
  - **[#3711](https://github.com/lushly-dev/afd/issues/3711):** Already open with green checks in [#3765](https://github.com/lushly-dev/afd/pull/3765).
  - **[#3701](https://github.com/lushly-dev/afd/issues/3701):** Already open in [#3773](https://github.com/lushly-dev/afd/pull/3773); dropped to avoid duplicate work and merge conflicts.
  - **[#1931](https://github.com/lushly-dev/afd/issues/1931):** Not started; deferred per [D213](../decisions.md) because generated `architecture.json` surfaces already landed in `#2649` and the one-v1 collapse is phase 7's first step after phase 6 exits (steps 7–11 remain not started).
