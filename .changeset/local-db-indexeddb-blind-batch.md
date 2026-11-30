---
"@lushly-dev/local-db": patch
"@lushly-dev/afd-view-state": patch
---

### Fixed

- **A view-state flush in `pagehide` no longer waits for an IndexedDB event before its writes are requested** ([#660](https://github.com/lushly-dev/afd/issues/660)), which a page that unloads no longer gets. `IndexedDbAdapter.batch` now requests every write that reads nothing (a `POST` without `createOnly`, a `DELETE`) at once, and a batch of only those calls `IDBTransaction.commit()` without waiting for an event, once the connection is open. The batch stays all or nothing. `DebouncedPersistence` (and so `ViewStateRegistry.flush()`) writes every pending record in one `batch` of `POST`s, which replace each record whole, and falls back to the per-record `update` and `create` when the batch fails or rejects. A flush that starts while an earlier one is still being written still waits for it, so that window, about one transaction long, can still be lost ([#3403](https://github.com/lushly-dev/afd/issues/3403)). Checked with fake-indexeddb, not with a reload in a real browser.
