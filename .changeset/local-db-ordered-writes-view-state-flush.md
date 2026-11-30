---
"@lushly-dev/local-db": patch
"@lushly-dev/afd-view-state": patch
---

### Fixed

- **A `pagehide` view-state flush behind an in-flight flush now lands under IndexedDB** ([#3403](https://github.com/lushly-dev/afd/issues/3403)). `DataAdapter` gains an optional `readonly orderedWrites?: boolean` flag (set on `IndexedDbAdapter` and `SqliteAdapter`), `IndexedDbAdapter` caches its open `IDBDatabase` handle so blind-write batches open and commit synchronously inside `pagehide` once the database is open, and `DebouncedPersistence` starts a pending batch immediately on `orderedWrites` adapters instead of waiting for an earlier in-flight flush's completion event, preserving FIFO order, `flushedGeneration` fallback guards, and failed-record retries.
