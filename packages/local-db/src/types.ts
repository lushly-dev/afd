/**
 * @lushly-dev/local-db — Async data adapter with swappable backends.
 *
 * Core types and the DataAdapter interface that all backends implement.
 * Consumers depend on this interface — never on a specific storage engine.
 */

/** Query parameters for list operations. */
export interface QueryParams {
	limit?: number;
	offset?: number;
	sort?: string;
	order?: 'asc' | 'desc';
	[key: string]: string | number | boolean | undefined;
}

/** Result shape for list operations. */
export interface ListResult<T> {
	data: T[];
	total: number;
}

/** A single index definition: a single field name or a compound tuple of field names. */
export type IndexDefinition = string | readonly string[];

/**
 * Shared options for local-db adapters.
 *
 * Applications pass their own `upsertTables` (instead of relying on the deprecated built-in list).
 */
export interface AdapterOptions {
	/**
	 * Tables whose `update()` creates a missing record (upsert) instead of rejecting with a 404
	 * `DataAdapterError`. When omitted, falls back to the deprecated legacy default set
	 * (`UPSERT_TABLES`). Pass `[]` for strict non-upsert behaviour on every table.
	 */
	upsertTables?: Iterable<string>;
}

/**
 * Legacy REST-shaped batch operation.
 *
 * @deprecated Prefer {@link TypedBatchOperation} (`{ op: 'get' | 'list' | 'create' | 'put' | 'update' | 'remove', ... }`).
 */
export interface BatchOperation {
	method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
	path: string;
	body?: unknown;
	/**
	 * With `POST` only: fail with a 409 (`CONFLICT`), rolling the batch back, when a record with
	 * the body's ID already exists, instead of replacing it. A writer that takes the next free ID
	 * can then retry with another when a concurrent writer took the same one. `false` is the same
	 * as leaving it out; `true` on any other method fails with a 400.
	 */
	createOnly?: boolean;
}

/** Read a single record by table and ID in a batch. */
export interface BatchGetOperation {
	op: 'get';
	table: string;
	id: string;
}

/** List records in a table in a batch, with optional query parameters. */
export interface BatchListOperation {
	op: 'list';
	table: string;
	params?: QueryParams;
}

/** Create a record in a batch (replaces existing ID unless `createOnly: true`). */
export interface BatchCreateOperation {
	op: 'create';
	table: string;
	data: Record<string, unknown>;
	/** Fail with 409 (`CONFLICT`) and roll the batch back when a record with the same ID already exists. */
	createOnly?: boolean;
}

/** Upsert a record by table and ID in a batch (merges into existing or creates if missing). */
export interface BatchPutOperation {
	op: 'put';
	table: string;
	id: string;
	data: Record<string, unknown>;
}

/** Patch an existing record by table and ID in a batch (fails 404 if missing). */
export interface BatchUpdateOperation {
	op: 'update';
	table: string;
	id: string;
	patch: Record<string, unknown>;
}

/** Delete a record by table and ID in a batch (succeeds if missing). */
export interface BatchRemoveOperation {
	op: 'remove';
	table: string;
	id: string;
}

/** A typed batch operation — no REST path strings to format or parse. */
export type TypedBatchOperation =
	| BatchGetOperation
	| BatchListOperation
	| BatchCreateOperation
	| BatchPutOperation
	| BatchUpdateOperation
	| BatchRemoveOperation;

/** Either a {@link TypedBatchOperation} or a deprecated REST-shaped {@link BatchOperation}. */
export type BatchInput = TypedBatchOperation | BatchOperation;

/** Result of a single batch operation. */
export interface BatchOperationResult {
	status: number;
	data?: unknown;
	error?: string;
}

/** Aggregate result of a batch execution. */
export interface BatchResult {
	results: BatchOperationResult[];
	summary: { total: number; success: number; failed: number };
}

/** Server health status. */
export interface HealthStatus {
	status: string;
	version: number;
	tables: number;
	uptime: number;
}

/**
 * Async data adapter — the stable contract between application and storage.
 *
 * Implementations:
 * - `MemoryAdapter` — in-memory Maps, for unit tests
 * - `HttpAdapter` — fetch-based, for REST API backends (SQLite, Postgres, etc.)
 * - `IndexedDbAdapter` — IndexedDB, from `@lushly-dev/local-db/indexeddb`
 * - `SqliteAdapter` — `node:sqlite`, from `@lushly-dev/local-db/sqlite`
 * - Custom adapters can wrap IndexedDB, Firestore, Cosmos DB, etc.
 *
 * Every built-in adapter passes the same contract suite: records are JSON copies (never live
 * references to stored data), table names are arbitrary strings except `''`, `.` and `..`
 * (rejected with a 400 `DataAdapterError`), and failures reject with a `DataAdapterError`
 * whose `status` follows HTTP.
 */
export interface DataAdapter {
	/**
	 * Whether concurrent `batch()` calls are applied in the order they were called, so a caller
	 * (such as a `pagehide` view-state flush) may start a new batch while an earlier one is still
	 * awaiting completion without risking out-of-order writes (#3403).
	 *
	 * True on `IndexedDbAdapter` and `SqliteAdapter`; absent or false on `HttpAdapter`,
	 * `MemoryAdapter` (which test subclasses may wrap with async gates) and adapters whose writes
	 * can complete out of order.
	 */
	readonly orderedWrites?: boolean;

	/** Get a single record by ID. Returns null if not found. */
	get<T>(table: string, id: string): Promise<T | null>;

	/** List records with optional filtering and pagination. */
	list<T>(table: string, params?: QueryParams): Promise<ListResult<T>>;

	/** Create a new record. Returns the created record. */
	create<T>(table: string, data: Partial<T>): Promise<T>;

	/**
	 * Merge a patch into an existing record by ID. Returns the updated record. A missing record
	 * rejects with a 404 `DataAdapterError`, except in tables configured via `upsertTables`
	 * (or the deprecated legacy default set when `upsertTables` is omitted), where it is created.
	 */
	update<T>(table: string, id: string, patch: Partial<T>): Promise<T>;

	/** Delete a record by ID. Deleting a missing record succeeds. */
	remove(table: string, id: string): Promise<void>;

	/**
	 * Execute multiple operations atomically, in order. Paths are `/<table>` or
	 * `/<table>/<id>` with percent-encoded segments; `POST` replaces a record with the same ID
	 * (unless `createOnly` is set), `PUT` upserts and `PATCH` needs an existing record.
	 *
	 * If every operation succeeds, all writes are applied. If any fails (status 400 or above,
	 * except a `GET` of a missing record, which reports 404 with `data: null`), execution stops
	 * and no write is applied: the failed operation keeps its status and error, every other
	 * operation reports `424` (Failed Dependency), and the summary counts all operations as
	 * failed.
	 */
	batch(operations: BatchOperation[]): Promise<BatchResult>;

	/**
	 * Execute typed operations atomically, in order — no REST path strings to format or parse.
	 * Implemented by all built-in adapters (`MemoryAdapter`, `HttpAdapter`, `IndexedDbAdapter`,
	 * `SqliteAdapter`). Callers with any `DataAdapter` can also use `runBatch()`.
	 */
	batchTyped?(operations: readonly TypedBatchOperation[]): Promise<BatchResult>;

	/** Check backend health. */
	health(): Promise<HealthStatus>;
}
