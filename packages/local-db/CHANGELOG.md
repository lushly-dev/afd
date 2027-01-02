# @lushly-dev/local-db

## 3.4.0

### Patch Changes

- [#6108](https://github.com/lushly-dev/afd/pull/6108) [`5086ed2`](https://github.com/lushly-dev/afd/commit/5086ed2d757c02a2cb2b7abd9ab2180d12858488) Thanks [@Falkicon](https://github.com/Falkicon)! - `SqliteAdapter.list()` and an indexed `IndexedDbAdapter.list()` match a filter on a field that holds an array or object by its string form, as `MemoryAdapter` does: `{ tags: 'red' }` finds a record whose `tags` is `['red']`. An index still answers the filter while the field holds no such value; otherwise the query reads the table. `SqliteAdapter` filters through an index only when its own `indexes` option declares it, a `readOnly` one included. `IndexedDbAdapter` also reads the table for a filter whose comma-separated parts include an empty string, `true`, `false`, `null`, `undefined` or `[object Object]`, and when there is no `IDBKeyRange` ([#5725](https://github.com/lushly-dev/afd/issues/5725)).

- [#6232](https://github.com/lushly-dev/afd/pull/6232) [`0e21783`](https://github.com/lushly-dev/afd/commit/0e21783c70f7b759b40d426c0d883e48e488953a) Thanks [@Falkicon](https://github.com/Falkicon)! - `normalizeBatchOperation()` and local adapters' `batch()` ignore blank or whitespace-only `limit` and `offset` query parameters on legacy batch `GET` list paths instead of coercing them to `0` and returning zero rows, matching other non-integer values ([#6221](https://github.com/lushly-dev/afd/issues/6221)).

- [#5916](https://github.com/lushly-dev/afd/pull/5916) [`85fde36`](https://github.com/lushly-dev/afd/commit/85fde36f40df63cab160ee2eb182dec76f01c0f6) Thanks [@Falkicon](https://github.com/Falkicon)! - `IndexedDbAdapter.list()` with `sort: 'id'` compares IDs with `localeCompare`, as `MemoryAdapter` and `SqliteAdapter` do, instead of by code unit. It now reads every matching record to sort them, even with a `limit`. An indexed numeric sort with `order: 'desc'` keeps tied records in ascending ID order, as `SqliteAdapter` does; a page reads every record that ties with one of its own ([#5724](https://github.com/lushly-dev/afd/issues/5724)).

- [#6180](https://github.com/lushly-dev/afd/pull/6180) [`ebc37fe`](https://github.com/lushly-dev/afd/commit/ebc37fe1f50f1d7213969845a20959ad062e1cc9) Thanks [@Falkicon](https://github.com/Falkicon)! - Count each distinct filtered field once in `IndexedDbAdapter.list()` when matching compound indexes, so an index that repeats a field (such as `['kind', 'kind']`) does not skip remaining filters ([#6028](https://github.com/lushly-dev/afd/issues/6028)).

## 3.3.0

### Patch Changes

- [#5245](https://github.com/lushly-dev/afd/pull/5245) [`ff72e1e`](https://github.com/lushly-dev/afd/commit/ff72e1ec57644bf96f6859bc9d2a6b6b75b05d02) Thanks [@Falkicon](https://github.com/Falkicon)! - Omit JavaScript and declaration maps that pointed to TypeScript sources missing from the npm packages. JavaScript, type declarations and public entry points stay the same.

## 3.2.0

### Minor Changes

- [#4897](https://github.com/lushly-dev/afd/pull/4897) [`ef46da1`](https://github.com/lushly-dev/afd/commit/ef46da18d972a31e4493fea55096c3e3cdee5559) Thanks [@lushly-factory-gateway](https://github.com/apps/lushly-factory-gateway)! - - Add `upsertTables` constructor option to `MemoryAdapter`, `HttpAdapter`, `IndexedDbAdapter`, and `SqliteAdapter`, and `includeDefaultPaths` to `HttpAdapter`, so applications configure their own upsert tables and path maps instead of relying on deprecated built-in defaults ([#1753](https://github.com/lushly-dev/afd/issues/1753)).
  - Add typed batch operations (`TypedBatchOperation`, `batchTyped`, `runBatch`) across all built-in adapters so callers do not build or parse REST path strings ([#1753](https://github.com/lushly-dev/afd/issues/1753)).
  - Push `list()` filtering, sorting, and pagination into SQLite (`json_extract` with optional `indexes` expression indexes) and IndexedDB (table and compound `indexes` cursors) with a 10,000-record benchmark ([#1753](https://github.com/lushly-dev/afd/issues/1753)).

## 3.1.1

No changes in this release.

## 3.1.0

### Minor Changes

- [#3215](https://github.com/lushly-dev/afd/pull/3215) [`465f4e1`](https://github.com/lushly-dev/afd/commit/465f4e1779d673cac9885cc6dc521c0aaff8667e) Thanks [@Falkicon](https://github.com/Falkicon)! - A `batch()` `POST` can now be create-only: with `createOnly: true` it fails with a 409 (`CONFLICT`) and rolls the batch back when a record with that ID exists, instead of replacing it. `MemoryAdapter`, `IndexedDbAdapter` and `SqliteAdapter` implement it, and `createOnly: true` on any other method is a 400 (`false` is the same as leaving it out). `HttpAdapter` sends the flag in the batch body, so a server behind it must honour it, and `runDataAdapterContract` now checks these rules, so a custom adapter run against it must too. The to-do example uses it to stop two processes from writing one history number ([#1317](https://github.com/lushly-dev/afd/issues/1317)).

- [#3210](https://github.com/lushly-dev/afd/pull/3210) [`5366e55`](https://github.com/lushly-dev/afd/commit/5366e55a454e8e3212b3053fcb38e8d7092f3222) Thanks [@Falkicon](https://github.com/Falkicon)! - `SqliteAdapter` takes `readOnly: true`, for a tool that reads a SQLite file another program owns and may be writing, such as the Loam desktop's store. A read-only adapter opens the file with `node:sqlite`'s `readOnly`, creates no database and never changes the main file (SQLite may create `-wal` and `-shm` files beside a WAL file it reads, the `-wal` empty). It changes no setting, refuses a file whose `user_version` is not 1, ignores tables beside `records`, and answers every write with `STORAGE_ERROR`. A `batch` of `GET`s alone still runs.

  The new `@lushly-dev/local-db/support` entry exports the rules every adapter shares, for an adapter written elsewhere that must match them: `queryRows`, `asRow`, `recordId`, `requireId`, `UPSERT_TABLES`, `parseBatchPath`, `rolledBack`, `assertValidName` and `jsonCopy`, with the `Row` type. It is browser-safe and loads no adapter. Nothing that already exists changes.

- [#3351](https://github.com/lushly-dev/afd/pull/3351) [`f3b4224`](https://github.com/lushly-dev/afd/commit/f3b422472eaaf39d919c1d8c24f099139706ddd5) Thanks [@Falkicon](https://github.com/Falkicon)! - `@lushly-dev/local-db/support` now also exports `isCreateOnly` and `recordExists`, so external adapters (such as Loam desktop's `DesktopStoreAdapter`) share the same `batch()` `createOnly` validation and 409 `CONFLICT` error rules as the built-in adapters ([#3190](https://github.com/lushly-dev/afd/issues/3190)).

### Patch Changes

- [#3424](https://github.com/lushly-dev/afd/pull/3424) [`2fefe8e`](https://github.com/lushly-dev/afd/commit/2fefe8ef2fefaed48ade71fa6e729bdde233a580) Thanks [@Falkicon](https://github.com/Falkicon)! - ### Fixed

  - **A view-state flush in `pagehide` no longer waits for an IndexedDB event before its writes are requested** ([#660](https://github.com/lushly-dev/afd/issues/660)), which a page that unloads no longer gets. `IndexedDbAdapter.batch` now requests every write that reads nothing (a `POST` without `createOnly`, a `DELETE`) at once, and a batch of only those calls `IDBTransaction.commit()` without waiting for an event, once the connection is open. The batch stays all or nothing. `DebouncedPersistence` (and so `ViewStateRegistry.flush()`) writes every pending record in one `batch` of `POST`s, which replace each record whole, and falls back to the per-record `update` and `create` when the batch fails or rejects. A flush that starts while an earlier one is still being written still waits for it, so that window, about one transaction long, can still be lost ([#3403](https://github.com/lushly-dev/afd/issues/3403)). Checked with fake-indexeddb, not with a reload in a real browser.

- [#3502](https://github.com/lushly-dev/afd/pull/3502) [`d401f3d`](https://github.com/lushly-dev/afd/commit/d401f3d4854e65340c8999d3c30c710f0a28cd65) Thanks [@Falkicon](https://github.com/Falkicon)! - ### Fixed

  - **A `pagehide` view-state flush behind an in-flight flush now lands under IndexedDB** ([#3403](https://github.com/lushly-dev/afd/issues/3403)). `DataAdapter` gains an optional `readonly orderedWrites?: boolean` flag (set on `IndexedDbAdapter` and `SqliteAdapter`), `IndexedDbAdapter` caches its open `IDBDatabase` handle so blind-write batches open and commit synchronously inside `pagehide` once the database is open, and `DebouncedPersistence` starts a pending batch immediately on `orderedWrites` adapters instead of waiting for an earlier in-flight flush's completion event, preserving FIFO order, `flushedGeneration` fallback guards, and failed-record retries.

## 3.0.0

### Minor Changes

- [#2643](https://github.com/lushly-dev/afd/pull/2643) [`c34838d`](https://github.com/lushly-dev/afd/commit/c34838d71a7f780667dcb46f3746d11c6ff16c14) Thanks [@Falkicon](https://github.com/Falkicon)! - IndexedDbAdapter can take a read-only snapshot of every table in a single IndexedDB transaction for local backups.

### Patch Changes

- [#2993](https://github.com/lushly-dev/afd/pull/2993) [`cb09d91`](https://github.com/lushly-dev/afd/commit/cb09d918b7829425a5f0a73b8fb1e67210ec38df) Thanks [@Falkicon](https://github.com/Falkicon)! - `SqliteAdapter` waits for another connection's write lock when it switches a database to WAL, instead of failing at once as `SQLite failed to open the database: database is locked` ([#2250](https://github.com/lushly-dev/afd/issues/2250)). SQLite refuses that switch without calling its busy handler while another connection holds a write lock, so two processes opening one new file together could fail; the switch now retries until `busyTimeoutMs`.

## 2.5.0

### Minor Changes

- [#1056](https://github.com/lushly-dev/afd/pull/1056) [`d152f3d`](https://github.com/lushly-dev/afd/commit/d152f3dcfad68d662bff9db68e4508b198eda66c) Thanks [@Falkicon](https://github.com/Falkicon)! - `SqliteAdapter` stores records in one SQLite file through Node.js's `node:sqlite`, from a new entry, `@lushly-dev/local-db/sqlite`, which needs Node.js 22.13 or later; the root and browser entries never load it. It passes the same `DataAdapter` contract as the other adapters. The adapter owns its database: one table, `records(tbl, id, value)`, keyed by `(tbl, id)` and `WITHOUT ROWID`, each value the record's JSON, and it refuses a file another program created with `STORAGE_ERROR`. It runs in WAL mode with `synchronous = FULL`, so a committed write survives a power loss, and every write, a batch included, is one `BEGIN IMMEDIATE … COMMIT` transaction, rolled back on any failure. `list()` filters, sorts and paginates through the shared rules, in ID order without `sort`. `busyTimeoutMs` (default 5000) bounds how long a write waits for another connection; without `node:sqlite`, calls reject with `STORAGE_UNAVAILABLE` (503).

## 2.4.0

No changes in this release.

## 2.3.0

### Minor Changes

- [#629](https://github.com/lushly-dev/afd/pull/629) [`dc3e085`](https://github.com/lushly-dev/afd/commit/dc3e085a51e2a8a2e1b8b693f1ed1de69d949d65) Thanks [@Falkicon](https://github.com/Falkicon)! - Add browser stores over IndexedDB, each at its own subpath so the root entries are unchanged.

  `@lushly-dev/local-db/indexeddb` exports `IndexedDbAdapter` (and `createIndexedDbAdapter`), a `DataAdapter` that owns one database: an object store `records` keyed by `[table, id]` with an index on `table`, so any table name works. Each call is one transaction, so `batch()` is atomic. It takes an optional `indexedDB` factory (for `fake-indexeddb` in Node.js), has `close()` and `destroy()`, closes itself when another connection upgrades or deletes the database, and rejects with `STORAGE_UNAVAILABLE` or `STORAGE_ERROR` when IndexedDB is missing or fails.

  `@lushly-dev/local-db/testing` exports the adapter contract suite as `runDataAdapterContract(name, create)`, which every built-in adapter passes. It imports its test functions from `vitest` (a new optional peer dependency) and no Node.js builtin, so it runs in Node.js and in Vitest's browser mode.

  `@lushly-dev/afd-core/journal-indexeddb` exports `IndexedDbJournalSink`, a `JournalSink` with an object store `entries` keyed by `seq`, and `IndexedDbJournalError`. Before its first `append` (or on `lock()`) the sink takes the Web Lock `<name>:writer` and holds it until `close()`; while another context holds it, `append` and `lock()` reject with `JOURNAL_LOCKED` and a suggestion, as `FileJournalSink` allows one process per file. An append still waiting for the lock when `close()` is called rejects with `JOURNAL_CLOSED`, and a database name may not start with `-` (Web Lock names cannot).

## 2.2.1

## 2.2.0

## 2.1.0

### Patch Changes

- [#367](https://github.com/lushly-dev/afd/pull/367) [`f19257e`](https://github.com/lushly-dev/afd/commit/f19257e404f69061149c5ed51a30a622a4450568) Thanks [@Falkicon](https://github.com/Falkicon)! - Return a failing exit status for unsuccessful streams and validate record IDs consistently in the memory adapter.

## 2.0.0

### Minor Changes

- [#251](https://github.com/lushly-dev/afd/pull/251) [`f820855`](https://github.com/lushly-dev/afd/commit/f820855cb098e83cf311a8b2e361e4ca0fc4129a) Thanks [@Falkicon](https://github.com/Falkicon)! - Give `MemoryAdapter` and `HttpAdapter` the same semantics, checked by one shared contract test suite.

  Behavior changes:

  - **`HttpAdapter`: `chat_messages` maps to `/chat/messages`**; it used to hit `/chat/sessions`.
  - **`HttpAdapter`: table names are own-property checked and URL-encoded.** A table without a `pathMap` entry is sent as one percent-encoded segment, so `constructor` or `__proto__` no longer resolve to `Object.prototype` members and `../admin` no longer escapes the base path. Table and record names `''`, `.` and `..` reject with a 400 `DataAdapterError` (`code: 'INVALID_NAME'`) in both adapters.
  - **Errors are `DataAdapterError`s** (new export) with an HTTP-style `status` and a `code` (`NOT_FOUND`, `CONFLICT`, `INVALID_NAME`, `HTTP_<status>`). `HttpAdapter` keeps its `HTTP <status>: <body>` messages.
  - **`HttpAdapter.remove()` of a missing record (404) now succeeds**, as `MemoryAdapter.remove()` always did.
  - **`MemoryAdapter.update()` of a missing record rejects with a 404** instead of creating it, matching `PATCH`. In the upsert tables (`settings`, `flags`, `feature_flags`, `feature_data`, `keyboard_shortcuts`), where `HttpAdapter` sends `PUT`, it still creates the record. The stored record keeps its key as `id` even if the patch carries another one.
  - **`MemoryAdapter` stores and returns JSON copies** instead of live references to its internal records, so changing a result (or the object passed to `create`/`update`) no longer changes stored data. Values behave as over HTTP: `Date`s become ISO strings and `undefined` properties are dropped.
  - **`MemoryAdapter.batch()` is atomic**, as `DataAdapter` documents: if any operation fails (400 or above, except a `GET` of a missing record), no write is applied, the failed operation keeps its status and error, every other operation reports `424`, and the summary counts all operations as failed. `PUT` upserts and `PATCH` requires an existing record; paths are percent-decoded; `PATCH`/`PUT`/`DELETE` without a record ID fail with 400. Batches run synchronously, so concurrent calls cannot interleave with them. `MemoryAdapter` subclasses that override `create`/`update`/`remove` no longer affect `batch()`.
  - `MemoryAdapter` reads no longer create empty tables, so `health().tables` counts only tables with data written to them.

## 1.0.0

## 1.0.0

### Minor Changes

- ### Breaking Changes
  - **Node.js 22+ required** — dropped Node 20 support, CI tests on 22.x and 24.x
  - **Zod 4** — upgraded from Zod 3. `zod-to-json-schema` replaced with built-in `z.toJSONSchema()`. `ZodEffects` replaced by `ZodPipe` for transforms. Schema introspection uses `.unwrap()`/`.removeDefault()` instead of `._def.innerType`.
  - **eventsource 4** — named import (`{ EventSource }` instead of default), custom `fetch` option for headers instead of `EventSourceInitDict`. `@types/eventsource` removed (types now bundled).

  ### Other Updates
  - TypeScript target bumped to ES2024
  - All dependencies updated to latest: commander 14, conf 15, glob 13, ora 9, jsdom 28, dotenv 17, vite 8, commitlint 20
  - Replaced custom `scripts/release.mjs` with `@changesets/cli` for versioning and changelogs
  - Removed redundant eslint from React example (biome covers React hooks rules)
  - Refactored `direct.ts` — extracted `unknown-tool.ts` and `direct-validation.ts`
  - Refactored `executor.ts` — extracted `validator.ts`
  - CI now runs `pnpm check` (lefthook quality gate) to prevent local/CI desync
