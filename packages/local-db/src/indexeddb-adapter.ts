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
	isCreateOnly,
	parseBatchPath,
	queryRows,
	type Row,
	recordExists,
	recordId,
	requireId,
	rolledBack,
	UPSERT_TABLES,
} from './adapter-support.js';
import type {
	BatchOperation,
	BatchOperationResult,
	BatchResult,
	DataAdapter,
	HealthStatus,
	ListResult,
	QueryParams,
} from './types.js';

/** Options for {@link IndexedDbAdapter}. */
export interface IndexedDbAdapterOptions {
	/** The database name. Adapters with the same name (in one origin) share their data. */
	name: string;
	/** The factory to open the database with. Default: `globalThis.indexedDB`. */
	indexedDB?: IDBFactory;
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
		this.name = options.name;
		this.factory = options.indexedDB;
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
		const rows = await this.transact('readonly', (store) => readTable(store, table));
		const { rows: data, total } = queryRows(rows, params);
		return { data: data as T[], total };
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
		const upsert = UPSERT_TABLES.has(table);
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
	 * Writes that read nothing, a `POST` without `createOnly` and a `DELETE`, are all requested at
	 * once, before any IndexedDB event, and a batch of only those commits without waiting for one.
	 * So a batch called in `pagehide` lands although no event reaches the page once it unloads
	 * (#660). A `GET`, `PUT`, `PATCH` or `createOnly` `POST` waits for its read.
	 */
	async batch(operations: BatchOperation[]): Promise<BatchResult> {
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
					result = await runOperation(store, operation);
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
		return { status: 'ok', version: DB_VERSION, tables, uptime: 0 };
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
				request = this.indexedDB().open(this.name, DB_VERSION);
			} catch (error) {
				// STORAGE_UNAVAILABLE, or for example a SecurityError in an opaque origin.
				reject(storageError(error, 'open the database'));
				return;
			}
			request.onupgradeneeded = () => {
				const store = request.result.createObjectStore(STORE, { keyPath: ['table', 'id'] });
				store.createIndex(TABLE_INDEX, 'table');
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
			request.onerror = () => reject(storageError(request.error, 'open the database'));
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

async function readTable(store: IDBObjectStore, table: string): Promise<Row[]> {
	const stored = await settle<StoredRecord[]>(
		store.index(TABLE_INDEX).getAll(table),
		'list a table'
	);
	return stored.map((entry) => entry.row);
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

/** Whether a batch operation failed: a status of 400 or above, except a `GET` of a missing record. */
function failed(operation: BatchOperation | undefined, result: BatchOperationResult): boolean {
	return result.status >= 400 && !(operation?.method === 'GET' && result.status === 404);
}

/** Whether `operation` writes without reading first: a `POST` that may replace, or a `DELETE`. */
function isBlindWrite(operation: BatchOperation): boolean {
	if (typeof operation !== 'object' || operation === null) return false;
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
	operation: BatchOperation,
	rollback: () => void,
	aborted: () => boolean
): BatchOperationResult | Promise<BatchOperationResult | undefined> {
	let request: IDBRequest;
	let result: BatchOperationResult;
	try {
		const { table, id } = parseBatchPath(operation.path);
		assertValidName('table', table);
		isCreateOnly(operation);
		if (operation.method === 'DELETE') {
			const targetId = requireId('DELETE', id);
			assertValidName('record id', targetId);
			request = store.delete([table, targetId]);
			result = { status: 204 };
		} else {
			const record = asRow(operation.body);
			const row = { ...record, id: recordId(record) };
			request = store.put({ table, id: row.id, row } satisfies StoredRecord);
			result = { status: 201, data: row };
		}
	} catch (err) {
		return errorResult(err);
	}
	const action = operation.method === 'DELETE' ? 'delete a record' : 'write a record';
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

/** Run an operation that reads first; {@link requestWrite} runs a `POST` that may replace, and a `DELETE`. */
async function runOperation(
	store: IDBObjectStore,
	operation: BatchOperation
): Promise<BatchOperationResult> {
	try {
		if (typeof operation !== 'object' || operation === null) {
			throw new DataAdapterError(
				400,
				'Batch operation must be an object',
				'INVALID_BATCH_OPERATION'
			);
		}
		const { table, id } = parseBatchPath(operation.path);
		assertValidName('table', table);
		const createOnly = isCreateOnly(operation);
		switch (operation.method) {
			case 'GET': {
				if (id === undefined) {
					const rows = await readTable(store, table);
					return { status: 200, data: { data: rows, total: rows.length } };
				}
				assertValidName('record id', id);
				const stored = await settle<StoredRecord | undefined>(
					store.get([table, id]),
					'read a record'
				);
				return stored ? { status: 200, data: stored.row } : { status: 404, data: null };
			}
			case 'POST': {
				const record = asRow(operation.body);
				const row = { ...record, id: recordId(record) };
				if (createOnly) {
					const existing = await settle<StoredRecord | undefined>(
						store.get([table, row.id]),
						'read a record'
					);
					if (existing) throw recordExists(table, row.id);
				}
				await put(store, table, row);
				return { status: 201, data: row };
			}
			case 'PUT':
			case 'PATCH': {
				const targetId = requireId(operation.method, id);
				assertValidName('record id', targetId);
				const upsert = operation.method === 'PUT';
				return {
					status: 200,
					data: await updateRow(store, table, targetId, operation.body, upsert),
				};
			}
			default:
				return { status: 400, error: `Unknown method: ${String(operation.method)}` };
		}
	} catch (err) {
		return errorResult(err);
	}
}
