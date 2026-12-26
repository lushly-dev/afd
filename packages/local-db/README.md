# @lushly-dev/local-db

Async data adapter with swappable backends for [Agent-First Development](https://github.com/lushly-dev/afd).

## Why

AFD commands need persistent storage, but the backend varies:
- **Unit tests** need fast, in-memory storage with no setup
- **Browser apps** need offline storage in IndexedDB
- **Servers and tools** need a file on disk: SQLite through Node.js's `node:sqlite`
- **Local dev** needs a REST API backed by SQLite or similar
- **Production** needs a cloud database (Azure SQL, Cosmos DB, Postgres)

`@lushly-dev/local-db` provides a single `DataAdapter` interface that all backends implement. Your commands write to the interface once — swap the backend by changing one line.

## Installation

```bash
npm install @lushly-dev/local-db
# or
pnpm add @lushly-dev/local-db
```

## Quick start

```ts
import { createMemoryAdapter, createHttpAdapter } from '@lushly-dev/local-db';

// Tests — no server needed
const db = createMemoryAdapter({
  users: [{ id: 'u1', name: 'Alice' }],
});

// Production — talks to your REST API
const db = createHttpAdapter('https://api.example.com/v1');

// Same API either way
const user = await db.get('users', 'u1');
const all = await db.list('users', { limit: 10 });
await db.create('users', { name: 'Bob' });
await db.update('users', 'u1', { name: 'Updated' });
await db.remove('users', 'u1');
```

## API

### `DataAdapter` interface

| Method | Signature | Description |
|--------|-----------|-------------|
| `get` | `get<T>(table, id): Promise<T \| null>` | Get record by ID (`null` if missing) |
| `list` | `list<T>(table, params?): Promise<ListResult<T>>` | List with filter/sort/paginate |
| `create` | `create<T>(table, data): Promise<T>` | Create a record |
| `update` | `update<T>(table, id, patch): Promise<T>` | Merge a patch; 404 if missing (upsert tables create) |
| `remove` | `remove(table, id): Promise<void>` | Delete a record (missing is fine) |
| `batch` | `batch(ops): Promise<BatchResult>` | Atomic multi-operation |
| `health` | `health(): Promise<HealthStatus>` | Backend health check |

## Entry points

| Import | Contents | Runs in |
|--------|----------|---------|
| `@lushly-dev/local-db` | `DataAdapter` and its types (`TypedBatchOperation`, `BatchOperation`, `QueryParams`, …), `MemoryAdapter`, `HttpAdapter`, `DataAdapterError`, `runBatch` | Node.js and browsers |
| `@lushly-dev/local-db/indexeddb` | `IndexedDbAdapter`, `createIndexedDbAdapter` | Browsers, workers and webviews (or Node.js with `fake-indexeddb`) |
| `@lushly-dev/local-db/sqlite` | `SqliteAdapter`, `createSqliteAdapter` | Node.js 22.13 or later (`node:sqlite`) |
| `@lushly-dev/local-db/support` | The rules the adapters share, for an adapter written elsewhere: `queryRows`, `asRow`, `recordId`, `requireId`, `UPSERT_TABLES`, `resolveUpsertTables`, `parseBatchPath`, `normalizeBatchOperation`, `toLegacyBatchOperation`, `isCreateOnly`, `isReadBatchOperation`, `isReadMiss`, `recordExists`, `rolledBack`, `assertValidName`, `jsonCopy`, and the `Row` type | Node.js and browsers; loads no adapter |
| `@lushly-dev/local-db/testing` | `runDataAdapterContract`, the contract suite | Vitest, in Node.js or browser mode |

### Contract

`MemoryAdapter`, `HttpAdapter`, `IndexedDbAdapter` and `SqliteAdapter` pass one shared contract test suite, so
tests written against the memory adapter describe production behavior:

- **Records are JSON copies.** Changing a returned object, or the object you passed in, never
  changes stored data. Values are stored as JSON, so a `Date` comes back as an ISO string and
  `undefined` properties are dropped, exactly as over HTTP.
- **`update()` of a missing record rejects** with a `DataAdapterError` whose `status` is 404, and
  creates nothing, unless the table is listed in the adapter's `upsertTables` constructor option
  (when omitted, adapters fall back to the deprecated legacy set `UPSERT_TABLES` in 3.x; pass `[]`
  for strict non-upsert behaviour on every table).
- **`remove()` of a missing record succeeds.**
- **Order without `sort` is the backend's:** insertion order in `MemoryAdapter`, ID order in
  `IndexedDbAdapter` and `SqliteAdapter`, the server's in `HttpAdapter`. Pass `sort` when order matters.
- **A `list()` filter compares string forms**, as `String(field) === String(value)`, so a field
  holding `['red']` matches `red` and one holding `['a', 'b']` matches `a,b`. An index answers
  a filter only while the field holds no array (or, in `SqliteAdapter`, object) among the records
  that match the index's earlier fields. Otherwise the query reads the table. `SqliteAdapter`
  filters through an index only when its own `indexes` option declares it, a `readOnly` one included.
- **Table and record names** can be any string except `''`, `.` and `..`, which reject with a
  400 `DataAdapterError` (`code: 'INVALID_NAME'`). `HttpAdapter` sends an unmapped table as one
  percent-encoded path segment, so names like `constructor` or `../admin` stay inside the base
  URL.
- **`batch()` and `batchTyped()` are all or nothing.** Prefer typed operations
  (`TypedBatchOperation`: `get`, `list`, `create`, `put`, `update`, `remove`) via `batchTyped()`
  or `runBatch(adapter, ops)`; legacy REST-shaped `{ method, path, body }` operations remain
  supported in `batch()` in 3.x. A `create` (or `POST`)
  with `createOnly: true` fails with a 409 (`CONFLICT`) when the record exists; `createOnly: true`
  on another operation is a 400. If one fails (status >= 400, except a `get`/`GET` miss, which
  reports 404 with `data: null`), no write is applied: the failed operation keeps its status and
  error, every other operation reports `424`, and the summary counts all of them as failed.
- **Pushed queries (`SqliteAdapter` and `IndexedDbAdapter`).** `SqliteAdapter` pushes `list()`
  filters, sorting, `limit` and `offset` to SQLite (`json_extract`), using expression indexes
  declared via `indexes: { table: ['field', ['f1', 'f2']] }`. `IndexedDbAdapter` pushes `list()`
  filtering, sorting, `limit` and `offset` to IndexedDB index cursors using `indexes` (and
  `version` when upgrading an existing database). It pushes only a numeric sort with a
  `limit`: a text sort, `sort: 'id'` included, reads every matching record so its order is the other
  adapters'. Tied
  records stay in ID order in both, and in insertion order in `MemoryAdapter`. A descending page
  reads every record that ties with one of its own, so it gains little on a field with few values.
- **`IndexedDbAdapter` lands a batch of blind writes on unload.** It requests every `POST`
  without `createOnly` and every `DELETE` at once, caches its open `IDBDatabase` handle so the
  transaction starts without awaiting a microtask, and commits a batch of only blind writes
  without waiting for an IndexedDB event (`IDBTransaction.commit()`). Both `IndexedDbAdapter` and
  `SqliteAdapter` set `orderedWrites = true`, telling callers such as `@lushly-dev/afd-view-state`
  that overlapping `batch()` calls are applied in call order so a `pagehide` flush does not have
  to wait for an earlier in-flight batch's completion event ([#3403](https://github.com/lushly-dev/afd/issues/3403)).
  `update()`, and a batch with a `GET`, `PUT`, `PATCH` or `createOnly` `POST`, read first and wait
  for that event, so they can be lost when called as the page unloads.
- **Errors** reject with `DataAdapterError` (`status`, `code`: `NOT_FOUND`, `CONFLICT`,
  `INVALID_NAME`, `INVALID_PATH` or `HTTP_<status>`; `IndexedDbAdapter` adds
  `STORAGE_UNAVAILABLE` and `STORAGE_ERROR`).

#### Running the contract against your adapter

`runDataAdapterContract(name, create)` registers the suite in a Vitest `describe` block.
`create` runs before each test and returns an empty adapter, or `{ adapter, dispose }` when the
adapter needs cleanup after each test:

```ts
import { IndexedDbAdapter } from '@lushly-dev/local-db/indexeddb';
import { runDataAdapterContract } from '@lushly-dev/local-db/testing';

runDataAdapterContract('IndexedDbAdapter', () => {
  const adapter = new IndexedDbAdapter({ name: `contract-${crypto.randomUUID()}` });
  return { adapter, dispose: () => adapter.destroy() };
});
```

The entry imports `describe`, `it`, `expect`, `beforeEach` and `afterEach` from `vitest`, an
optional peer dependency, and no Node.js builtin (a test bundles the entry for the browser), so
the same call can run in a Vitest browser-mode suite against the real IndexedDB. This package
runs it in Node.js for all four adapters, with `IndexedDbAdapter` over `fake-indexeddb` and
`SqliteAdapter` over a temporary file.

### `QueryParams`

```ts
interface QueryParams {
  limit?: number;
  offset?: number;
  sort?: string;
  order?: 'asc' | 'desc';
  [key: string]: string | number | boolean | undefined; // filters
}
```

### Adapters

#### `MemoryAdapter`

In-memory storage backed by `Map`. Supports filtering, sorting, pagination, batch.

```ts
const db = createMemoryAdapter(initialData?);
db.clear();        // reset all data
db.count('table'); // row count
```

#### `HttpAdapter`

REST client via `fetch()`. Maps table names to URL paths.

```ts
const db = createHttpAdapter(baseUrl, {
  pathMap: { my_table: '/custom-endpoint' },
  fetch: customFetchFn, // for Node or testing
});
```

Default path mapping: `accounts` → `/accounts`, `flags` → `/flags`, `settings` → `/settings`,
`chat_sessions` → `/chat/sessions`, `chat_messages` → `/chat/messages`, etc. Other tables map to
`/<encoded table name>`.

Uses PUT for upsert-style tables (settings, flags), PATCH for entity tables (accounts, annotations).

#### `IndexedDbAdapter`

IndexedDB storage for browsers, web workers and webviews, from its own entry so the root entry
stays free of it.

```ts
import { IndexedDbAdapter } from '@lushly-dev/local-db/indexeddb';

const db = new IndexedDbAdapter({ name: 'my-app-store' });
await db.update('settings', 'theme', { value: 'dark' });
await db.close();   // close the connection; the next call reopens it
await db.destroy(); // close and delete the database
```

- **Its own database.** The adapter owns the database `name`: one object store, `records`,
  keyed by `[table, id]`, with an index on `table`, so any table name works. Adapters with the
  same name share their data. A database of that name that something else created is refused
  with `STORAGE_ERROR`.
- **One transaction per call**, so `batch()` is atomic: a failed operation aborts the
  transaction. `list()` without `sort` returns records in ID order.
- **Other connections.** When another connection upgrades or deletes the database, the adapter
  closes its connection and reopens it on the next call.
- **Options.** `indexedDB` takes the factory to use (default `globalThis.indexedDB`); in Node.js
  pass `new IDBFactory()` from `fake-indexeddb`. With no IndexedDB, calls reject with
  `STORAGE_UNAVAILABLE` (503).

#### `SqliteAdapter`

SQLite storage in one file, for servers and tools on Node.js 22.13 or later, where `node:sqlite`
needs no flag. It is its own entry, so the root and browser entries never load it.

```ts
import { SqliteAdapter } from '@lushly-dev/local-db/sqlite';

const db = new SqliteAdapter({ path: '/var/lib/app/data.sqlite' });
await db.update('settings', 'theme', { value: 'dark' });
db.close(); // close the database; the next call reopens it
```

- **Its own database.** One table, `records(tbl, id, value)`, keyed by `(tbl, id)` and
  `WITHOUT ROWID`, each value the record's JSON, so any table name works. Adapters on the same
  file share their data, across processes too. A file that something else created is refused
  with `STORAGE_ERROR` and left as it was.
- **Durable.** WAL mode with `synchronous = FULL`, so a committed write survives a power loss.
  WAL needs the file on a local filesystem, not a network share.
- **One transaction per write**, `BEGIN IMMEDIATE … COMMIT`, so `batch()` is atomic: a failed
  operation rolls the transaction back. `list()` filters, sorts and paginates as the other
  adapters do, and without `sort` returns records in ID order, compared as UTF-8 bytes (which
  differs from IndexedDB's UTF-16 order only past U+FFFF). `list()` and `health()` read the whole
  table, so their cost grows with it.
- **Synchronous underneath.** `node:sqlite` blocks: a write waiting for another process's write
  holds the event loop for up to `busyTimeoutMs`.
- **IDs are text.** A table name or ID holding a lone UTF-16 surrogate is stored as U+FFFD, so
  two such IDs can name the same record. Use well-formed strings.
- **Options.** `busyTimeoutMs` (default 5000, a finite number 0 or more) is how long a write waits
  for another connection's write before it rejects with `STORAGE_ERROR`. Without `node:sqlite`,
  calls reject with `STORAGE_UNAVAILABLE` (503). Every other SQLite failure, reads included,
  rejects with `STORAGE_ERROR` (500).
- **Reading a file another program owns.** `readOnly: true` opens the file with `node:sqlite`'s
  `readOnly`, for a tool reading a store that a running app writes, such as the Loam desktop's
  `loam.sqlite`. It creates no database, never changes the main file and changes no
  setting: a file whose `user_version` is not 1 is refused with `STORAGE_ERROR` (a missing one
  too), tables beside `records` are ignored, and every write (`create`, `update`, `remove`, a
  `batch` with any operation but `GET`) rejects with `STORAGE_ERROR`. WAL lets it read while the
  owner writes, and each read sees the owner's last commit. The main file's bytes are never
  changed, but SQLite needs `-wal` and `-shm` beside a WAL file to read it, so with the owner
  closed a read may create them in the same folder (an empty `-wal` and a 32 KiB `-shm`).
  Never write such a file from outside while its owner runs, since the owner's caches would not
  see the change.

  ```ts
  const store = new SqliteAdapter({ path: '/path/to/loam.sqlite', readOnly: true });
  const { data } = await store.list('documents', { status: 'active' });
  store.close();
  ```

## With AFD commands

```ts
import { defineCommand, success } from '@lushly-dev/afd-server';
import type { DataAdapter } from '@lushly-dev/local-db';
import { z } from 'zod/v3';

// Inject adapter — no storage coupling in command logic
export function createUserCommands(db: DataAdapter) {
  return defineCommand({
    name: 'user-list',
    input: z.object({ limit: z.number().optional() }),
    async handler(input) {
      const result = await db.list('users', { limit: input.limit });
      return success(result);
    },
  });
}
```

## Integration evidence

`pnpm -F @lushly-dev/local-db exec vitest run src/http.integration.test.ts`
uses platform fetch against an ephemeral loopback HTTP server backed by the actual
`MemoryAdapter`. It checks JSON round trips, CRUD, filtering/sorting/pagination,
encoded paths, upserts, real HTTP error mapping, ordered batch commit and rollback
with independent storage read-back. Teardown closes sockets and clears memory.
This proves the REST transport contract; it does not prove durable hosted storage.

An optional hosted harness is available separately:

```sh
AFD_TEST_HTTP_BASE_URL=https://disposable-test-service.example/api/v1 \
AFD_TEST_HTTP_TABLE=integration_records \
pnpm -F @lushly-dev/local-db exec vitest run src/hosted.integration.test.ts
```

Provision that disposable service and writable test table first. Set
`AFD_TEST_HTTP_TOKEN` only if it requires a dedicated test bearer token. The harness
writes unique invocation IDs, reads through a separate client, verifies failed-batch
rollback, then deletes exactly those IDs and checks deletion. Cleanup failures fail
the run; use the test service's record/audit view to remove leftovers before deleting
the disposable service. An absent endpoint reports a skipped test, never a pass.
Record the service/backend version, deployment revision and actual outcomes.

That baseline verifies persistence across requests/clients. The additional
[durable REST harness](hosted/README.md) supplies a SQLite fixture and separate
write/read/cleanup processes using the actual HttpAdapter and ViewStateRegistry.
`pnpm test:hosted:local` (repository root, Node 24 or newer and Chromium) includes its
restart, unavailable/recovery, two-principal isolation and exact-ID cleanup checks.

For external execution, `pnpm -F @lushly-dev/local-db test:hosted` accepts explicit
phases and run-scoped configuration documented in that README. A hosted durability
claim requires the matching write/read/cleanup receipts and external restart
evidence over the same backing store. Missing required configuration fails
preflight. Concurrent writers, browser storage and production authentication
remain outside this fixture's promises. See [#362](https://github.com/lushly-dev/afd/issues/362)
and the [verification handoff](https://github.com/lushly-dev/afd/blob/main/docs/operations/hosted-verification.md).

## License

MIT
