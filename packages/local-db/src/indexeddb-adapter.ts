/// <reference lib="dom" />
/**
 * A DataAdapter over IndexedDB, for browsers, web workers and webviews.
 *
 * Import it from `@lushly-dev/local-db/indexeddb`. The root entry does not load it.
 */

import {
	asRow,
	assertValidName,
	DataAdapterError,
	isReadMiss,
	normalizeBatchOperation,
	queryRows,
	type Row,
	recordExists,
	recordId,
	resolveUpsertTables,
	rolledBack,
} from './adapter-support.js';
import type {
	BatchInput,
	BatchOperation,
	BatchOperationResult,
	BatchResult,
	DataAdapter,
	HealthStatus,
	IndexDefinition,
	ListResult,
	QueryParams,
	TypedBatchOperation,
} from './types.js';

/** Options for {@link IndexedDbAdapter}. */
export interface IndexedDbAdapterOptions {
	/** The database name. Adapters with the same name (in one origin) share their data. */
	name: string;
	/** The factory to open the database with. Default: `globalThis.indexedDB`. */
	indexedDB?: IDBFactory;
	/**
	 * Tables whose `update()` creates a missing record (upsert) instead of rejecting with a 404
	 * `DataAdapterError`. When omitted, falls back to the deprecated legacy default set
	 * (`UPSERT_TABLES`). Pass `[]` for strict non-upsert behaviour on every table.
	 */
	upsertTables?: Iterable<string>;
	/**
	 * Optional `IDBKeyRange` constructor (for Node.js environments using `fake-indexeddb` without
	 * setting `globalThis.IDBKeyRange`). Default: `globalThis.IDBKeyRange`.
	 */
	keyRange?: typeof IDBKeyRange;
	/**
	 * Field indexes created on the `records` object store so `list()` can filter, sort and
	 * paginate through IndexedDB index cursors instead of scanning the whole table.
	 *
	 * Accepts either an array of field specs (`['status', ['workspace', 'status', 'updatedAt']]`)
	 * or a per-table map (`{ documents: ['status', ['workspace', 'status', 'updatedAt']] }`).
	 */
	indexes?: readonly IndexDefinition[] | Record<string, readonly IndexDefinition[]>;
	/**
	 * Database schema version (default `1`). Increment when adding new `indexes` to an existing
	 * database so IndexedDB runs `onupgradeneeded`.
	 */
	version?: number;
}

/** What the `records` object store holds: one value per record, keyed by `[table, id]`. */
interface StoredRecord {
	table: string;
	id: string;
	row: Row;
}

/** The database schema version. The upgrade from 0 creates the store and its index. */
const DB_VERSION = 1;
const STORE = 'records';
const TABLE_INDEX = 'table';

function storageError(error: unknown, action: string): DataAdapterError {
	if (error instanceof DataAdapterError) return error;
	const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
	return new DataAdapterError(500, `IndexedDB failed to ${action}: ${reason}`, 'STORAGE_ERROR');
}

/** The result of one request, or a `STORAGE_ERROR` when it fails. */
function settle<T>(request: IDBRequest<T>, action: string): Promise<T> {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(storageError(request.error, action));
	});
}

/**
 * A {@link DataAdapter} over IndexedDB. It passes the same contract suite as `MemoryAdapter`
 * and `HttpAdapter` (`runDataAdapterContract` in `@lushly-dev/local-db/testing`).
 *
 * The adapter owns its database, `name`: one object store, `records`, keyed by `[table, id]`,
 * with an index on `table`, so any table name works. The database opens on the first call; a
 * database of that name that another program created is refused with `STORAGE_ERROR`.
 *
 * Each call is one IndexedDB transaction, so `batch()` is atomic: a failed operation aborts the
 * transaction and no write is applied. `list()` without `sort` returns records in ID order.
 * Records are stored as JSON copies (`Date`s become ISO strings).
 *
 * When another connection asks to upgrade or delete the database, the adapter closes its
 * connection and reopens it on the next call.
 *
 * Failures reject with a `DataAdapterError`: 400 and 404 as for every adapter,
 * `STORAGE_UNAVAILABLE` (503) when there is no IndexedDB, and `STORAGE_ERROR` (500) when
 * IndexedDB fails (for example, when the quota is exceeded).
 *
 * @example
 * ```ts
 * import { IndexedDbAdapter } from '@lushly-dev/local-db/indexeddb';
 *
 * const db = new IndexedDbAdapter({ name: 'my-app-store' });
 * await db.update('settings', 'theme', { value: 'dark' });
 * ```
 */
export class IndexedDbAdapter implements DataAdapter {
	/** IndexedDB runs overlapping `readwrite` transactions on the store in creation order (#3403). */
	readonly orderedWrites = true;
	/** The database name. */
	readonly name: string;
	private readonly factory: IDBFactory | undefined;
	private readonly keyRange: typeof IDBKeyRange | undefined;
	private readonly upsertTables: ReadonlySet<string>;
	private readonly indexSpecs: readonly IndexedDbIndexSpec[];
	private readonly dbVersion: number;
	private connection: Promise<IDBDatabase> | undefined;
	/** The open database, so once open a blind-write batch starts and commits synchronously in `pagehide`. */
	private db: IDBDatabase | undefined;

	constructor(options: IndexedDbAdapterOptions) {
		if (typeof options?.name !== 'string' || options.name === '') {
			throw new DataAdapterError(
				400,
				'IndexedDbAdapter needs a nonempty database name',
				'INVALID_NAME'
			);
		}
		const version = options.version ?? DB_VERSION;
		if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
			throw new DataAdapterError(
				400,
				'IndexedDbAdapter needs version to be a positive integer',
				'INVALID_NAME'
			);
		}
		this.name = options.name;
		this.factory = options.indexedDB;
		this.keyRange = options.keyRange;
		this.upsertTables = resolveUpsertTables(options.upsertTables);
		this.indexSpecs = normalizeIndexedDbIndexes(options.indexes);
		this.dbVersion = version;
	}

	async get<T>(table: string, id: string): Promise<T | null> {
		assertValidName('table', table);
		assertValidName('record id', id);
		const stored = await this.transact('readonly', (store) =>
			settle<StoredRecord | undefined>(store.get([table, id]), 'read a record')
		);
		return stored ? (stored.row as T) : null;
	}

	async list<T>(table: string, params?: QueryParams): Promise<ListResult<T>> {
		assertValidName('table', table);
		const result = await this.transact('readonly', (store) =>
			queryStore(store, table, params, this.indexSpecs, this.keyRange ?? globalThis.IDBKeyRange)
		);
		return { data: result.data as T[], total: result.total };
	}

	async create<T>(table: string, data: Partial<T>): Promise<T> {
		assertValidName('table', table);
		const record = asRow(data);
		const row = { ...record, id: recordId(record) };
		await this.transact('readwrite', (store) => put(store, table, row));
		return row as T;
	}

	async update<T>(table: string, id: string, patch: Partial<T>): Promise<T> {
		assertValidName('table', table);
		assertValidName('record id', id);
		const upsert = this.upsertTables.has(table);
		return (await this.transact('readwrite', (store) =>
			updateRow(store, table, id, patch, upsert)
		)) as T;
	}

	async remove(table: string, id: string): Promise<void> {
		assertValidName('table', table);
		assertValidName('record id', id);
		await this.transact('readwrite', (store) =>
			settle(store.delete([table, id]), 'delete a record')
		);
	}

	/**
	 * Run the operations in order in one transaction, all or nothing (see `DataAdapter.batch()`).
	 *
	 * Writes that read nothing, a `create`/`POST` without `createOnly` and a `remove`/`DELETE`,
	 * are all requested at once, before any IndexedDB event, and a batch of only those commits
	 * without waiting for one. So a batch called in `pagehide` lands although no event reaches
	 * the page once it unloads (#660). A `get`/`list`/`GET`, `put`/`PUT`, `update`/`PATCH` or
	 * `createOnly` `create`/`POST` waits for its read.
	 */
	async batch(operations: BatchOperation[]): Promise<BatchResult> {
		return this.executeBatch(operations);
	}

	/** Run typed batch operations in order in one transaction, all or nothing. */
	async batchTyped(operations: readonly TypedBatchOperation[]): Promise<BatchResult> {
		return this.executeBatch(operations);
	}

	private executeBatch(operations: readonly BatchInput[]): Promise<BatchResult> {
		return this.transact('readwrite', async (store, rollback, commit) => {
			// Once the batch is rolled back, a request that then fails reports `undefined`: its error is the abort's.
			let aborted = false;
			const abort = () => {
				aborted = true;
				rollback();
			};
			const pending: Promise<BatchOperationResult | undefined>[] = [];
			let reads = false;
			for (const operation of operations) {
				let result: BatchOperationResult | Promise<BatchOperationResult | undefined>;
				if (isBlindWrite(operation)) {
					result = requestWrite(store, operation, abort, () => aborted);
				} else {
					reads = true;
					result = await runOperation(
						store,
						operation,
						this.indexSpecs,
						this.keyRange ?? globalThis.IDBKeyRange
					);
				}
				pending.push(Promise.resolve(result));
				if (!(result instanceof Promise) && failed(operation, result)) {
					// At once, not after the earlier writes' events, which a page that unloads does not get.
					abort();
					break;
				}
			}
			if (!reads && !aborted) commit();
			const results = await Promise.all(pending);
			const index = results.findIndex(
				(result, at) => result !== undefined && failed(operations[at], result)
			);
			const failure = results[index];
			if (failure) {
				abort();
				return {
					results: operations.map((_, other) => (other === index ? failure : rolledBack(index))),
					summary: { total: operations.length, success: 0, failed: operations.length },
				};
			}
			return {
				results: results as BatchOperationResult[],
				summary: { total: operations.length, success: operations.length, failed: 0 },
			};
		});
	}

	/** Read every table in one IndexedDB transaction, including dynamically named app tables. */
	snapshot(): Promise<StoredRecord[]> {
		return this.transact('readonly', (store) =>
			settle<StoredRecord[]>(store.getAll(), 'read a database snapshot')
		);
	}

	/** `status: 'ok'`, the database schema version, and the number of nonempty tables. */
	async health(): Promise<HealthStatus> {
		const tables = await this.transact('readonly', countTables);
		return { status: 'ok', version: this.dbVersion, tables, uptime: 0 };
	}

	/** Close the connection. The next call opens it again. */
	async close(): Promise<void> {
		const connection = this.connection;
		this.connection = undefined;
		this.db = undefined;
		if (connection) (await connection.catch(() => undefined))?.close();
	}

	/**
	 * Close the connection and delete the database with every record in it. Other adapters on
	 * the same database close their connections when asked, so the deletion is not blocked.
	 */
	async destroy(): Promise<void> {
		await this.close();
		await settle(this.indexedDB().deleteDatabase(this.name), 'delete the database');
	}

	private indexedDB(): IDBFactory {
		const factory = this.factory ?? globalThis.indexedDB;
		if (!factory) {
			throw new DataAdapterError(
				503,
				'IndexedDB is not available here. Pass `indexedDB` (for example from fake-indexeddb in Node.js), or use MemoryAdapter.',
				'STORAGE_UNAVAILABLE'
			);
		}
		return factory;
	}

	private open(): Promise<IDBDatabase> {
		if (this.connection) return this.connection;
		const opening = new Promise<IDBDatabase>((resolve, reject) => {
			let request: IDBOpenDBRequest;
			try {
				request = this.indexedDB().open(this.name, this.dbVersion);
			} catch (error) {
				// STORAGE_UNAVAILABLE, or for example a SecurityError in an opaque origin.
				reject(storageError(error, 'open the database'));
				return;
			}
			let foreignDatabase = false;
			request.onupgradeneeded = (event) => {
				const db = request.result;
				if (event.oldVersion > 0 && !db.objectStoreNames.contains(STORE)) {
					foreignDatabase = true;
					request.transaction?.abort();
					return;
				}
				const store = db.objectStoreNames.contains(STORE)
					? (request.transaction as IDBTransaction).objectStore(STORE)
					: db.createObjectStore(STORE, { keyPath: ['table', 'id'] });
				if (!store.indexNames.contains(TABLE_INDEX)) {
					store.createIndex(TABLE_INDEX, 'table');
				}
				for (const spec of this.indexSpecs) {
					if (!store.indexNames.contains(spec.name)) {
						store.createIndex(spec.name, spec.keyPath);
					}
				}
			};
			request.onsuccess = () => {
				const db = request.result;
				if (!db.objectStoreNames.contains(STORE)) {
					db.close();
					reject(
						new DataAdapterError(
							500,
							`IndexedDB database ${JSON.stringify(this.name)} was not created by IndexedDbAdapter (it has no "${STORE}" store). Use another name.`,
							'STORAGE_ERROR'
						)
					);
					return;
				}
				const forget = () => {
					if (this.connection === opening) {
						this.connection = undefined;
						this.db = undefined;
					}
				};
				db.onversionchange = () => {
					db.close();
					forget();
				};
				db.onclose = forget;
				if (this.connection === opening) this.db = db;
				resolve(db);
			};
			request.onerror = () => {
				if (foreignDatabase) {
					reject(
						new DataAdapterError(
							500,
							`IndexedDB database ${JSON.stringify(this.name)} was not created by IndexedDbAdapter (it has no "${STORE}" store). Use another name.`,
							'STORAGE_ERROR'
						)
					);
					return;
				}
				reject(storageError(request.error, 'open the database'));
			};
		});
		this.connection = opening;
		// A failed open is retried by the next call.
		opening.catch(() => {
			if (this.connection === opening) this.connection = undefined;
		});
		return opening;
	}

	/**
	 * Run `work` in one transaction and return its result once the transaction commits. `work`
	 * may await only requests on `store`, or the transaction commits early. When `work` throws,
	 * or calls `rollback`, the transaction is aborted and nothing it wrote is kept. `commit` asks
	 * IndexedDB to commit once the requests made so far succeed; `work` makes no request after it.
	 */
	private async transact<T>(
		mode: IDBTransactionMode,
		work: (store: IDBObjectStore, rollback: () => void, commit: () => void) => Promise<T>
	): Promise<T> {
		const db = this.db ?? (await this.open());
		let transaction: IDBTransaction;
		try {
			transaction = db.transaction(STORE, mode);
		} catch (error) {
			throw storageError(error, 'start a transaction');
		}
		let rolledBackOnPurpose = false;
		const finished = new Promise<void>((resolve, reject) => {
			transaction.oncomplete = () => resolve();
			transaction.onabort = () =>
				rolledBackOnPurpose
					? resolve()
					: reject(storageError(transaction.error ?? 'aborted', 'commit'));
		});
		const abort = () => {
			rolledBackOnPurpose = true;
			try {
				transaction.abort();
			} catch {
				// Already finished or aborted by a failed request.
			}
		};
		const commit = () => {
			try {
				transaction.commit?.();
			} catch {
				// Already finished or aborted by a failed request: `finished` says which.
			}
		};
		let result: T;
		try {
			result = await work(transaction.objectStore(STORE), abort, commit);
		} catch (error) {
			abort();
			await finished;
			throw storageError(error, 'run a transaction');
		}
		await finished;
		return result;
	}
}

/** Convenience factory for creating an {@link IndexedDbAdapter}. */
export function createIndexedDbAdapter(options: IndexedDbAdapterOptions): IndexedDbAdapter {
	return new IndexedDbAdapter(options);
}

// ─── Operations inside one transaction ─────────────────────────────────────────

/** The records `source` names as `queryRows` answers `params` over them. */
async function readRows(
	store: IDBObjectStore,
	source: RowSource,
	params?: QueryParams
): Promise<{ data: Row[]; total: number }> {
	const stored = await settle<StoredRecord[]>(
		store.index(source.name).getAll(source.key),
		'list a table'
	);
	const { rows: data, total } = queryRows(
		stored.map((entry) => entry.row),
		params
	);
	return { data, total };
}

async function put(store: IDBObjectStore, table: string, row: Row & { id: string }): Promise<void> {
	const value: StoredRecord = { table, id: row.id, row };
	await settle(store.put(value), 'write a record');
}

async function updateRow(
	store: IDBObjectStore,
	table: string,
	id: string,
	patch: unknown,
	upsert: boolean
): Promise<Row> {
	const existing = await settle<StoredRecord | undefined>(store.get([table, id]), 'read a record');
	if (!existing && !upsert) {
		throw new DataAdapterError(
			404,
			`Record ${JSON.stringify(id)} not found in table ${JSON.stringify(table)}`
		);
	}
	const row = { ...existing?.row, ...asRow(patch), id };
	await put(store, table, row);
	return row;
}

function countTables(store: IDBObjectStore): Promise<number> {
	return new Promise((resolve, reject) => {
		let count = 0;
		const request = store.index(TABLE_INDEX).openKeyCursor(null, 'nextunique');
		request.onsuccess = () => {
			const cursor = request.result;
			if (!cursor) return resolve(count);
			count++;
			cursor.continue();
		};
		request.onerror = () => reject(storageError(request.error, 'count tables'));
	});
}

/** Whether a batch operation failed: a status of 400 or above, except a `get`/`GET` of a missing record. */
function failed(operation: BatchInput | undefined, result: BatchOperationResult): boolean {
	return result.status >= 400 && !isReadMiss(operation, result.status);
}

/** Whether `operation` writes without reading first: a `create`/`POST` that may replace, or a `remove`/`DELETE`. */
function isBlindWrite(operation: BatchInput): boolean {
	if (typeof operation !== 'object' || operation === null) return false;
	if ('op' in operation) {
		return (
			operation.op === 'remove' || (operation.op === 'create' && operation.createOnly !== true)
		);
	}
	return (
		operation.method === 'DELETE' || (operation.method === 'POST' && operation.createOnly !== true)
	);
}

/**
 * Request a blind write ({@link isBlindWrite}) now, without waiting for an earlier request. A
 * refused operation returns its result at once; a request that fails rolls the transaction back
 * from its error event, so the batch is still all or nothing. A request that fails once the batch
 * is `aborted` resolves `undefined`, since its error is only the rollback's.
 */
function requestWrite(
	store: IDBObjectStore,
	operation: BatchInput,
	rollback: () => void,
	aborted: () => boolean
): BatchOperationResult | Promise<BatchOperationResult | undefined> {
	let request: IDBRequest;
	let result: BatchOperationResult;
	let action: string;
	try {
		const op = normalizeBatchOperation(operation);
		if (op.op === 'remove') {
			request = store.delete([op.table, op.id]);
			result = { status: 204 };
			action = 'delete a record';
		} else if (op.op === 'create') {
			const record = asRow(op.data);
			const row = { ...record, id: recordId(record) };
			request = store.put({ table: op.table, id: row.id, row } satisfies StoredRecord);
			result = { status: 201, data: row };
			action = 'write a record';
		} else {
			throw new DataAdapterError(
				400,
				'Expected a blind write operation',
				'INVALID_BATCH_OPERATION'
			);
		}
	} catch (err) {
		return errorResult(err);
	}
	return new Promise((resolve) => {
		request.onsuccess = () => resolve(result);
		request.onerror = () => {
			if (aborted()) return resolve(undefined);
			rollback();
			resolve(errorResult(storageError(request.error, action)));
		};
	});
}

function errorResult(err: unknown): BatchOperationResult {
	if (err instanceof DataAdapterError) return { status: err.status, error: err.message };
	return { status: 500, error: err instanceof Error ? err.message : String(err) };
}

/** Run an operation that reads first; {@link requestWrite} runs a `create`/`POST` that may replace, and a `remove`/`DELETE`. */
async function runOperation(
	store: IDBObjectStore,
	operation: BatchInput,
	indexSpecs: readonly IndexedDbIndexSpec[],
	keyRange: typeof IDBKeyRange | undefined
): Promise<BatchOperationResult> {
	try {
		const op = normalizeBatchOperation(operation);
		switch (op.op) {
			case 'list': {
				const listed = await queryStore(store, op.table, op.params, indexSpecs, keyRange);
				return { status: 200, data: listed };
			}
			case 'get': {
				const stored = await settle<StoredRecord | undefined>(
					store.get([op.table, op.id]),
					'read a record'
				);
				return stored ? { status: 200, data: stored.row } : { status: 404, data: null };
			}
			case 'create': {
				const record = asRow(op.data);
				const row = { ...record, id: recordId(record) };
				if (op.createOnly) {
					const existing = await settle<StoredRecord | undefined>(
						store.get([op.table, row.id]),
						'read a record'
					);
					if (existing) throw recordExists(op.table, row.id);
				}
				await put(store, op.table, row);
				return { status: 201, data: row };
			}
			case 'put':
				return {
					status: 200,
					data: await updateRow(store, op.table, op.id, op.data, true),
				};
			case 'update':
				return {
					status: 200,
					data: await updateRow(store, op.table, op.id, op.patch, false),
				};
			case 'remove':
				await settle(store.delete([op.table, op.id]), 'delete a record');
				return { status: 204 };
		}
	} catch (err) {
		return errorResult(err);
	}
}

// ─── IndexedDB index management and query pushdown ─────────────────────────────

/** The records under one exact key of one index. */
interface RowSource {
	name: string;
	/** The table, then for an index on fields a value for each. */
	key: string | string[];
}

interface IndexedDbIndexSpec {
	name: string;
	fields: readonly string[];
	keyPath: string[];
}

const RESERVED_QUERY_KEYS = new Set(['limit', 'offset', 'sort', 'order']);
/** A comma-separated part that is the string form of a JSON value, or a missing one, that is no IndexedDB key. */
const UNINDEXED_PART = /(^|,)(true|false|null|undefined|\[object Object]|)(,|$)/;
const IDB_IDENTIFIER_RE = /^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u;

function isSafeNonNegativeInt(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Whether a filter value can be matched directly on an IndexedDB index without breaking `queryRows`
 * string-form parity. Ambiguous values (`'true'`, `'false'`, `'null'`, `'undefined'`, numbers and
 * canonical number strings) can match multiple JSON types and therefore stay on the fallback path.
 * So does a value that could be the string form of an object, or of an array holding `null`, a
 * boolean or an object: IndexedDB leaves a record with such a field out of the index, so
 * {@link holdsArray} could not find it. Every other array is a valid key.
 */
function isUnambiguousIdbFilterValue(value: unknown): value is string {
	if (typeof value !== 'string' || UNINDEXED_PART.test(value)) return false;
	const num = Number(value);
	return !Number.isFinite(num) || String(num) !== value;
}

function normalizeIndexedDbIndexes(
	indexes: IndexedDbAdapterOptions['indexes']
): readonly IndexedDbIndexSpec[] {
	if (indexes === undefined) return [];
	const rawDefs: IndexDefinition[] = [];
	if (Array.isArray(indexes)) {
		rawDefs.push(...indexes);
	} else if (typeof indexes === 'object' && indexes !== null) {
		for (const [table, defs] of Object.entries(indexes)) {
			assertValidName('table', table);
			if (!Array.isArray(defs)) {
				throw new DataAdapterError(
					400,
					`IndexedDbAdapter indexes for table ${JSON.stringify(table)} must be an array`,
					'INVALID_NAME'
				);
			}
			rawDefs.push(...defs);
		}
	} else {
		throw new DataAdapterError(
			400,
			'IndexedDbAdapter indexes must be an array or an object',
			'INVALID_NAME'
		);
	}

	const seen = new Set<string>();
	const specs: IndexedDbIndexSpec[] = [];
	for (const def of rawDefs) {
		const fields = typeof def === 'string' ? [def] : Array.isArray(def) ? def : null;
		if (!fields || fields.length === 0) {
			throw new DataAdapterError(
				400,
				'IndexedDbAdapter index definition must be a nonempty field name or tuple',
				'INVALID_NAME'
			);
		}
		for (const field of fields) {
			if (typeof field !== 'string' || !IDB_IDENTIFIER_RE.test(field)) {
				throw new DataAdapterError(
					400,
					`Invalid IndexedDB index field ${JSON.stringify(field)}: use a valid JS identifier name`,
					'INVALID_NAME'
				);
			}
		}
		const name = `by:${fields.join(',')}`;
		if (!seen.has(name)) {
			seen.add(name);
			specs.push({
				name,
				fields: [...fields],
				keyPath: ['table', ...fields.map((field) => `row.${field}`)],
			});
		}
	}
	return specs;
}

/** Collect a page of records from an IndexedDB index cursor without reading the whole table. */
function readCursorPage(
	index: IDBIndex,
	query: IDBValidKey | IDBKeyRange,
	direction: IDBCursorDirection,
	offset: number,
	limit: number | undefined
): Promise<Row[]> {
	if (limit === 0) return Promise.resolve([]);
	return new Promise((resolve, reject) => {
		const rows: Row[] = [];
		let skipped = false;
		const request = index.openCursor(query, direction);
		request.onsuccess = () => {
			const cursor = request.result;
			if (!cursor) return resolve(rows);
			if (!skipped && offset > 0) {
				skipped = true;
				cursor.advance(offset);
				return;
			}
			rows.push((cursor.value as StoredRecord).row);
			if (limit !== undefined && rows.length >= limit) {
				return resolve(rows);
			}
			cursor.continue();
		};
		request.onerror = () => reject(storageError(request.error, 'list records'));
	});
}

/**
 * Whether a record that matches the values of `key` before one of its fields holds an array in that
 * field. `key`, the table and then a value per field, would miss it, while `queryRows` compares its
 * string form: `['red']` is `red`. Arrays sort after every other key.
 */
async function holdsArray(
	index: IDBIndex,
	key: readonly string[],
	keyRange: typeof IDBKeyRange
): Promise<boolean> {
	for (let at = 1; at < key.length; at++) {
		// Up to the first key past every key that starts with these values.
		const arrays = keyRange.bound(
			[...key.slice(0, at), []],
			[...key.slice(0, at - 1), `${key[at - 1]}\u0000`],
			false,
			true
		);
		if (await settle(index.count(arrays), 'count records')) return true;
	}
	return false;
}

/**
 * Push filter, sort, limit and offset to IndexedDB indexes when a matching index covers the query.
 * Falls back to narrowing via the best matching prefix index, or the table.
 */
async function queryStore(
	store: IDBObjectStore,
	table: string,
	params: QueryParams | undefined,
	indexSpecs: readonly IndexedDbIndexSpec[],
	keyRange: typeof IDBKeyRange | undefined
): Promise<{ data: Row[]; total: number }> {
	const whole: RowSource = { name: TABLE_INDEX, key: table };
	const limit = params?.limit;
	const offset = params?.offset;
	if (
		!params ||
		(limit !== undefined && !isSafeNonNegativeInt(limit)) ||
		(offset !== undefined && !isSafeNonNegativeInt(offset))
	) {
		return readRows(store, whole, params);
	}

	let filterCount = 0;
	const keyableFilters = new Map<string, string>();
	for (const [key, value] of Object.entries(params)) {
		if (RESERVED_QUERY_KEYS.has(key) || value === undefined) continue;
		filterCount++;
		if (isUnambiguousIdbFilterValue(value) && !(key in Object.prototype)) {
			keyableFilters.set(key, value);
		}
	}

	const sort = params.sort;
	const effectiveOffset = offset ?? 0;

	// The index on nothing but filtered fields that answers the most filters: at first the table's, which answers none.
	let source = whole;
	let answered = 0;
	// An index on every filter, then the sort.
	let sorted: { name: string; key: string[] } | undefined;
	for (const spec of indexSpecs) {
		if (!store.indexNames.contains(spec.name)) continue;
		const key = [table];
		const seen = new Set<string>();
		for (const field of spec.fields) {
			const value = keyableFilters.get(field);
			if (value === undefined) break;
			key.push(value);
			seen.add(field);
		}
		const matched = key.length - 1;
		if (matched === spec.fields.length) {
			if (seen.size > answered) {
				source = { name: spec.name, key };
				answered = seen.size;
			}
		} else if (
			seen.size === filterCount &&
			matched === spec.fields.length - 1 &&
			spec.fields[matched] === sort
		) {
			sorted ??= { name: spec.name, key };
		}
	}

	if (
		answered > 0 &&
		(!keyRange || (await holdsArray(store.index(source.name), source.key as string[], keyRange)))
	) {
		return readRows(store, whole, params);
	}

	// Page only where `source` says how many records match. Without a `limit`, reading
	// every match at once is quicker. A `sort: 'id'` goes through `queryRows`: IndexedDB orders text
	// by code unit, not as `localeCompare` does.
	if (
		answered === filterCount &&
		(sort === undefined || (sorted && keyRange)) &&
		limit !== undefined
	) {
		const matching = await settle(store.index(source.name).count(source.key), 'count records');
		if (sort === undefined || !sorted || !keyRange) {
			const index = store.index(source.name);
			const data = await readCursorPage(index, source.key, 'next', effectiveOffset, limit);
			return { data, total: matching };
		}
		const index = store.index(sorted.name);
		const prefix = sorted.key;
		const descending = params.order === 'desc';
		// `[-Infinity, Infinity]` covers every finite number and nothing else in IDB key order,
		// so matching counts prove both (1) no row is missing the sort field and (2) every sort
		// value is numeric (matching `queryRows`'s `compareSortValues` identically).
		const highest = [...prefix, Number.POSITIVE_INFINITY];
		const range = keyRange.bound([...prefix, -Infinity], highest);
		const total = await settle(index.count(range), 'count indexed records');
		if (total === matching) {
			const page = await readCursorPage(
				index,
				range,
				descending ? 'prev' : 'next',
				effectiveOffset,
				limit
			);
			if (!descending || page.length === 0) return { data: page, total };
			// A `prev` cursor also reverses the ID order of tied records, so it only finds which values
			// the page holds. Read all their records, in ID order within each value, for `queryRows` to sort.
			const keyOf = (row: Row | undefined) => [...prefix, row?.[sort]];
			const first = keyOf(page[0]);
			const above = await settle(
				index.count(keyRange.bound(first, highest, true)),
				'count records'
			);
			const values = keyRange.bound(keyOf(page.at(-1)), first);
			const rows = await readCursorPage(index, values, 'next', 0, undefined);
			const { rows: data } = queryRows(rows, {
				sort,
				order: 'desc',
				offset: effectiveOffset - above,
				limit,
			});
			return { data, total };
		}
	}

	// Otherwise, such as when a row has no numeric sort value, read every record `source` names.
	return readRows(store, source, params);
}
