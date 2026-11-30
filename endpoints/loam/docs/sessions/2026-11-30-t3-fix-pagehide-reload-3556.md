# Fix pagehide editor reload persistence regression (#3556)

- Date: 2026-11-30
- Area: phase 2, documents
- Pull request: [#3559](https://github.com/lushly-dev/afd/pull/3559), on `t3/fix-pagehide-reload-3556`, for [#3556](https://github.com/lushly-dev/afd/issues/3556)

Under warm Chromium reloads, `IndexedDbAdapter.batch()` inside `pagehide` (#3399, landed in #3502)
can have its uncommitted IndexedDB transaction cut off during `Document::Shutdown` before commit,
causing `editor.test.ts:2730` (`pagehide reload save persistence (#3399)`) to fail on `main` and
evict unrelated pull requests from the merge queue.

`createPagehideSaves` and `wirePagehideSaves` in `endpoints/loam/packages/kernel/src/late/pagehide-saves.ts`
now mirror staged records synchronously into `window.localStorage` (scoped per store name) when
`storeKind === 'indexeddb'` and staging is enabled. `stage()` writes to `localStorage` before
calling `store.batch()` (removing any older mirror on quota/security error so it cannot shadow a
newer adapter write), `clear()` and `removeOne()` remove from both, and `runDrain()` merges rows
from `store.list()` and `localStorage` by `id` (keeping the newest finite `stagedAt`) while
enforcing all existing workspace, `provider` person, app-owner, document-chain, and staleness
checks.

Known limits of the `localStorage` mirror: mirrored rows for other workspaces or persons remain in
`localStorage` until that workspace or person drains (sharing the origin's ~5 MB quota with
`tab-sync`), and if `localStorage.setItem` throws (e.g. `QuotaExceededError`), the stale mirror is
removed and that draft relies solely on the IndexedDB `batch()`.

Verified on 2026-11-30: reproduced `editor.test.ts:2730` locally before the fix; with the fix,
`pagehide-saves` kernel unit tests pass 17/17 across 9 files (including new sync-storage tests in
`pagehide-saves-sync-storage.test.ts`), `editor.test.ts -t "P2-D7|pagehide reload"` passes 5/5
consecutive warm Chromium runs, and `@lushly-dev/loam-web budget` passes after raising
`lateMinified` under D115 (`198,500` → `199,800`, measured `198,998` bytes against `main` at
`083378d5dba3`).
