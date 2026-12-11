---
"@lushly-dev/local-db": minor
---

- Add `upsertTables` constructor option to `MemoryAdapter`, `HttpAdapter`, `IndexedDbAdapter`, and `SqliteAdapter`, and `includeDefaultPaths` to `HttpAdapter`, so applications configure their own upsert tables and path maps instead of relying on deprecated built-in defaults (#1753).
- Add typed batch operations (`TypedBatchOperation`, `batchTyped`, `runBatch`) across all built-in adapters so callers do not build or parse REST path strings (#1753).
- Push `list()` filtering, sorting, and pagination into SQLite (`json_extract` with optional `indexes` expression indexes) and IndexedDB (table and compound `indexes` cursors) with a 10,000-record benchmark (#1753).
