/**
 * A DataAdapter over SQLite, through Node.js's `node:sqlite`, for servers and tools.
 *
 * Import it from `@lushly-dev/local-db/sqlite`. It needs Node.js 22.13 or later, where `node:sqlite`
 * needs no flag. The root entry and the browser entries do not load it.
 */

import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import {
	asRow,
	assertValidName,
	DataAdapterError,
	isReadBatchOperation,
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

/** Options for {@link SqliteAdapter}. */
export interface SqliteAdapterOptions {
	/** The database file. Adapters on the same file share their data, across processes too. */
	path: string;
	/**
	 * How long, in milliseconds, a write waits for another connection's write to finish before it
	 * fails with `STORAGE_ERROR`. Default: 5000.
	 */
	busyTimeoutMs?: number;
	/**
	 * Open the file read-only, for a tool reading a database another program owns and may be
	 * writing (WAL lets it read while that program writes). The adapter then creates no database,
	 * never changes the main file and changes no setting (SQLite may create `-wal` and `-shm` files
	 * beside a WAL file it reads, the `-wal` empty): it refuses a file whose `user_version` is not 1 (`STORAGE_ERROR`) instead
	 * of creating the table, leaves the journal mode and `synchronous` as the owner set them, and
	 * answers every write (`create`, `update`, `remove`, and a `batch` with any operation but `GET`)
	 * with `STORAGE_ERROR`. Tables beside `records` are ignored. Default: false.
	 */
	readOnly?: boolean;
	/**
	 * Tables whose `update()` creates a missing record (upsert) instead of rejecting with a 404
	 * `DataAdapterError`. When omitted, falls back to the deprecated legacy default set
	 * (`UPSERT_TABLES`). Pass `[]` for strict non-upsert behaviour on every table.
	 */
	upsertTables?: Iterable<string>;
	/**
	 * Optional field indexes created as SQLite expression indexes on `records (tbl, ...fields)` so
	 * `list()` filtering and sorting use B-tree index lookups instead of table scans. Because all
	 * tables share the `records` table, identical field tuples across tables reuse one index.
	 *
	 * @example
	 * ```ts
	 * indexes: { documents: ['status', ['workspace', 'status', 'updatedAt']] }
	 * ```
	 */
	indexes?: Record<string, readonly IndexDefinition[]>;
}

/** The schema version, kept in `PRAGMA user_version`. */
const SCHEMA_VERSION = 1;

/** The one table: every record of every table, its value the record's JSON, keyed by `(tbl, id)`. */
const SCHEMA = `CREATE TABLE records (
	tbl TEXT NOT NULL,
	id TEXT NOT NULL,
	value TEXT NOT NULL,
	PRIMARY KEY (tbl, id)
) WITHOUT ROWID`;

type SqliteModule = { DatabaseSync: new (path: string, options?: object) => DatabaseSync };

/** `node:sqlite`, or `STORAGE_UNAVAILABLE` where it is missing (Node.js before 22.13 without a flag). */
function sqliteModule(): SqliteModule {
	const loaded = process.getBuiltinModule?.('node:sqlite') as SqliteModule | undefined;
	if (!loaded) {
		throw new DataAdapterError(
			503,
			'node:sqlite is not available here. SqliteAdapter needs Node.js 22.13 or later; use MemoryAdapter or HttpAdapter elsewhere.',
			'STORAGE_UNAVAILABLE'
		);
	}
	return loaded;
}

function storageError(error: unknown, action: string): DataAdapterError {
	if (error instanceof DataAdapterError) return error;
	const reason = error instanceof Error ? error.message : String(error);
	return new DataAdapterError(500, `SQLite failed to ${action}: ${reason}`, 'STORAGE_ERROR');
}

/**
 * A {@link DataAdapter} over a SQLite file. It passes the same contract suite as the other
 * adapters (`runDataAdapterContract` in `@lushly-dev/local-db/testing`).
 *
 * The adapter owns its database: one table, `records(tbl, id, value)`, keyed by `(tbl, id)`, with
 * each record's value its JSON, so any table name works. It opens the file on the first call and
 * refuses one that another program created (`STORAGE_ERROR`). The database runs in WAL mode with
 * `synchronous = FULL`, so a committed write survives a power loss, and every write, a batch
 * included, is one `BEGIN IMMEDIATE … COMMIT` transaction, rolled back on any failure. `list()`
 * reads the table's records and filters, sorts and paginates them as the other adapters do; without
 * `sort` it returns them in ID order.
 *
 * Failures reject with a `DataAdapterError`: 400 and 404 as for every adapter, `STORAGE_UNAVAILABLE`
 * (503) without `node:sqlite`, and `STORAGE_ERROR` (500) when SQLite fails, for example when another
 * connection holds the write lock past `busyTimeoutMs`.
 *
 * With `readOnly: true` it reads a file another program owns, such as a running app's store: it
 * creates no database, never changes the main file or a setting, and answers every write with
 * `STORAGE_ERROR`.
 *
 * @example
 * ```ts
 * import { SqliteAdapter } from '@lushly-dev/local-db/sqlite';
 *
 * const db = new SqliteAdapter({ path: '/var/lib/app/data.sqlite' });
 * await db.update('settings', 'theme', { value: 'dark' });
 * db.close();
 * ```
 */
export class SqliteAdapter implements DataAdapter {
	readonly orderedWrites = true;
	/** The database file. */
	readonly path: string;
	/** Whether the adapter only reads (see {@link SqliteAdapterOptions.readOnly}). */
	readonly readOnly: boolean;
	private readonly busyTimeoutMs: number;
	private readonly upsertTables: ReadonlySet<string>;
	private readonly indexFields: readonly (readonly string[])[];
	private database: DatabaseSync | undefined;
	private statements: Statements | undefined;
	private queryCache = new Map<string, StatementSync>();

	constructor(options: SqliteAdapterOptions) {
		if (typeof options?.path !== 'string' || options.path === '') {
			throw new DataAdapterError(400, 'SqliteAdapter needs a database path', 'INVALID_NAME');
		}
		const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
		if (typeof busyTimeoutMs !== 'number' || !Number.isFinite(busyTimeoutMs) || busyTimeoutMs < 0) {
			throw new DataAdapterError(
				400,
				'SqliteAdapter needs busyTimeoutMs to be a finite number of milliseconds, 0 or more',
				'INVALID_NAME'
			);
		}
		const readOnly = options.readOnly ?? false;
		if (typeof readOnly !== 'boolean') {
			throw new DataAdapterError(
				400,
				'SqliteAdapter needs readOnly to be a boolean',
				'INVALID_NAME'
			);
		}
		this.path = options.path;
		this.readOnly = readOnly;
		this.busyTimeoutMs = Math.floor(busyTimeoutMs);
		this.upsertTables = resolveUpsertTables(options.upsertTables);
		this.indexFields = normalizeIndexMap(options.indexes);
	}

	async get<T>(table: string, id: string): Promise<T | null> {
		assertValidName('table', table);
		assertValidName('record id', id);
		return this.read(
			'read a record',
			(statements) => (readRow(statements, table, id) as T | undefined) ?? null
		);
	}

	async list<T>(table: string, params?: QueryParams): Promise<ListResult<T>> {
		assertValidName('table', table);
		if (params !== undefined) {
			return this.readTransaction('read a table', (statements) => {
				const result = queryTable(
					this.database as DatabaseSync,
					statements,
					this.queryCache,
					this.indexFields,
					table,
					params
				);
				return { data: result.data as T[], total: result.total };
			});
		}
		return this.read('read a table', (statements) => {
			const data = readTable(statements, table);
			return { data: data as T[], total: data.length };
		});
	}

	async create<T>(table: string, data: Partial<T>): Promise<T> {
		this.refuseWrite('write a record');
		assertValidName('table', table);
		const record = asRow(data);
		const row = { ...record, id: recordId(record) };
		this.transact('write a record', (statements) => writeRow(statements, table, row));
		return row as T;
	}

	async update<T>(table: string, id: string, patch: Partial<T>): Promise<T> {
		this.refuseWrite('update a record');
		assertValidName('table', table);
		assertValidName('record id', id);
		const upsert = this.upsertTables.has(table);
		return this.transact('update a record', (statements) =>
			updateRow(statements, table, id, patch, upsert)
		) as T;
	}

	async remove(table: string, id: string): Promise<void> {
		this.refuseWrite('delete a record');
		assertValidName('table', table);
		assertValidName('record id', id);
		this.transact('delete a record', (statements) => statements.remove.run(table, id));
	}

	/**
	 * Run the operations in order in one transaction, all or nothing (see `DataAdapter.batch()`).
	 * Read-only, a batch of reads alone (`get`/`list` or legacy `GET`) runs in one read transaction;
	 * any other is refused.
	 */
	async batch(operations: BatchOperation[]): Promise<BatchResult> {
		return this.executeBatch(operations);
	}

	/** Run typed batch operations in order in one transaction, all or nothing. */
	async batchTyped(operations: readonly TypedBatchOperation[]): Promise<BatchResult> {
		return this.executeBatch(operations);
	}

	private executeBatch(operations: readonly BatchInput[]): BatchResult {
		if (
			!(
				Array.isArray(operations) &&
				operations.every((operation) => isReadBatchOperation(operation))
			)
		)
			this.refuseWrite('run a batch');
		return this.transact('run a batch', (statements, rollback) => {
			const database = this.database as DatabaseSync;
			const results: BatchOperationResult[] = [];
			for (const [index, operation] of operations.entries()) {
				const result = runOperation(
					database,
					statements,
					this.queryCache,
					this.indexFields,
					operation
				);
				const readMiss = isReadMiss(operation, result.status);
				if (result.status >= 400 && !readMiss) {
					rollback();
					return {
						results: operations.map((_, other) => (other === index ? result : rolledBack(index))),
						summary: { total: operations.length, success: 0, failed: operations.length },
					};
				}
				results.push(result);
			}
			return {
				results,
				summary: { total: operations.length, success: operations.length, failed: 0 },
			};
		});
	}

	/** `status: 'ok'`, the schema version, and the number of nonempty tables. */
	async health(): Promise<HealthStatus> {
		const { tables } = this.read(
			'count its tables',
			(statements) => statements.countTables.get() as { tables: number }
		);
		return { status: 'ok', version: SCHEMA_VERSION, tables, uptime: 0 };
	}

	/** Close the database. The next call opens it again. */
	close(): void {
		const database = this.database;
		this.database = undefined;
		this.statements = undefined;
		this.queryCache.clear();
		database?.close();
	}

	private open(): Statements {
		if (this.statements) return this.statements;
		const { DatabaseSync } = sqliteModule();
		let database: DatabaseSync;
		try {
			database = new DatabaseSync(this.path, {
				timeout: this.busyTimeoutMs,
				...(this.readOnly ? { readOnly: true } : {}),
			});
		} catch (error) {
			throw storageError(error, 'open the database');
		}
		try {
			// Set by `PRAGMA` too: the constructor's `timeout` arrived in Node.js 22.16.
			database.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`);
			if (this.readOnly) {
				// Another program owns the file: check it, and change nothing.
				checkSchema(database, this.path);
			} else {
				// Decide ownership before WAL: switching a file to WAL is persistent, and a refused
				// file must be left as it was found.
				prepareSchema(database, this.path);
				switchToWal(database, this.busyTimeoutMs);
				database.exec('PRAGMA synchronous = FULL');
				if (this.indexFields.length > 0) ensureIndexes(database, this.indexFields);
			}
			database.function(STRING_FORM, { deterministic: true }, (json) =>
				String(JSON.parse(json as string))
			);
			this.statements = prepare(database);
		} catch (error) {
			database.close();
			throw storageError(error, 'open the database');
		}
		this.database = database;
		return this.statements;
	}

	/** Refuse a write on a read-only adapter, before it reads its arguments or opens the file. */
	private refuseWrite(action: string): void {
		if (!this.readOnly) return;
		throw new DataAdapterError(
			500,
			`SQLite failed to ${action}: SqliteAdapter opened ${JSON.stringify(this.path)} read-only. Write through the program that owns the file, or open it without readOnly when nothing else writes it.`,
			'STORAGE_ERROR'
		);
	}

	/** Run a read outside a transaction, its failures as `STORAGE_ERROR` like every write's. */
	private read<T>(action: string, work: (statements: Statements) => T): T {
		const statements = this.open();
		try {
			return work(statements);
		} catch (error) {
			throw storageError(error, action);
		}
	}

	/**
	 * Run a multi-statement read (such as `list()` with params) inside a deferred `BEGIN … COMMIT`
	 * snapshot so its probes, `count(*)` and `SELECT … LIMIT` never observe torn state from a concurrent writer.
	 */
	private readTransaction<T>(action: string, work: (statements: Statements) => T): T {
		const statements = this.open();
		const database = this.database as DatabaseSync;
		try {
			database.exec('BEGIN');
		} catch (error) {
			throw storageError(error, action);
		}
		try {
			const result = work(statements);
			database.exec('COMMIT');
			return result;
		} catch (error) {
			if (!rollbackQuietly(database)) this.close();
			throw storageError(error, action);
		}
	}

	/**
	 * Run `work` in one `BEGIN IMMEDIATE … COMMIT` transaction (a deferred `BEGIN` when read-only,
	 * where only a batch of `GET`s gets here) and return its result. When `work`
	 * throws, or calls `rollback`, the transaction is rolled back and nothing it wrote is kept.
	 */
	private transact<T>(
		action: string,
		work: (statements: Statements, rollback: () => void) => T
	): T {
		const statements = this.open();
		const database = this.database as DatabaseSync;
		try {
			// Read-only, only a batch of reads gets here: a deferred transaction asks for no write
			// lock, so its intent is plain (SQLite would not grant one on a read-only connection anyway).
			database.exec(this.readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
		} catch (error) {
			throw storageError(error, action);
		}
		let rolledBackOnPurpose = false;
		try {
			const result = work(statements, () => {
				rolledBackOnPurpose = true;
			});
			database.exec(rolledBackOnPurpose ? 'ROLLBACK' : 'COMMIT');
			return result;
		} catch (error) {
			// A connection left inside a transaction would refuse every later `BEGIN`: close it, so
			// the next call opens the file again. The error reported stays the one `work` raised.
			if (!rollbackQuietly(database)) this.close();
			throw storageError(error, action);
		}
	}
}

/** Convenience factory for creating a {@link SqliteAdapter}. */
export function createSqliteAdapter(options: SqliteAdapterOptions): SqliteAdapter {
	return new SqliteAdapter(options);
}

// ─── The schema and its statements ─────────────────────────────────────────────

/**
 * Roll back without raising an error of its own, since SQLite may already have rolled the
 * transaction back (`SQLITE_FULL`, an I/O error). Returns whether the connection is now outside a
 * transaction; `isTransaction` is read where this Node.js has it.
 */
function rollbackQuietly(database: DatabaseSync): boolean {
	const inTransaction = () => (database as { isTransaction?: boolean }).isTransaction;
	if (inTransaction() === false) return true;
	try {
		database.exec('ROLLBACK');
		return true;
	} catch {
		// Without `isTransaction`, a failed ROLLBACK means no transaction was open.
		return inTransaction() !== true;
	}
}

/** SQLite's result code for a lock another connection holds (`SQLITE_BUSY`, any extended form). */
const SQLITE_BUSY = 5;
const isBusy = (error: unknown) =>
	((error as { errcode?: number } | null)?.errcode ?? 0) % 256 === SQLITE_BUSY;
const pause = new Int32Array(new SharedArrayBuffer(4));

/**
 * Switch the file to WAL, waiting up to `timeoutMs` for the lock. The switch takes an exclusive
 * lock, and while another connection holds a write lock SQLite refuses it at once without calling
 * its busy handler (its deadlock rule), so `busy_timeout` does not cover it: two processes that
 * open one new file together would fail as `database is locked` (#2250). Retry until the timeout.
 */
function switchToWal(database: DatabaseSync, timeoutMs: number): void {
	const deadline = performance.now() + timeoutMs;
	for (;;) {
		try {
			database.exec('PRAGMA journal_mode = WAL');
			return;
		} catch (error) {
			const left = deadline - performance.now();
			if (!isBusy(error) || left <= 0) throw error;
			Atomics.wait(pause, 0, 0, Math.min(10, left));
		}
	}
}

/**
 * Creates the table in a new database, and refuses one the adapter did not create. It decides
 * inside its own write transaction, so two connections opening a new file at once create the
 * table once.
 */
function prepareSchema(database: DatabaseSync, path: string): void {
	const versionOf = () =>
		(database.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
	if (versionOf() === SCHEMA_VERSION) return;
	database.exec('BEGIN IMMEDIATE');
	try {
		const version = versionOf();
		if (version === SCHEMA_VERSION) {
			database.exec('COMMIT');
			return;
		}
		const { count } = database
			.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE type = 'table'")
			.get() as { count: number };
		if (version !== 0 || count !== 0) {
			throw new DataAdapterError(
				500,
				`SQLite database ${JSON.stringify(path)} was not created by SqliteAdapter (schema version ${version}, ${count} tables). Use another file.`,
				'STORAGE_ERROR'
			);
		}
		database.exec(SCHEMA);
		database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
		database.exec('COMMIT');
	} catch (error) {
		rollbackQuietly(database);
		throw error;
	}
}

/**
 * Read-only: accept only a file whose `user_version` is the schema's, since the adapter may not
 * create the table. Other tables beside `records` are the owner's and are ignored.
 */
function checkSchema(database: DatabaseSync, path: string): void {
	const { user_version: version } = database.prepare('PRAGMA user_version').get() as {
		user_version: number;
	};
	if (version !== SCHEMA_VERSION) {
		throw new DataAdapterError(
			500,
			`SQLite database ${JSON.stringify(path)} has schema version ${version}, not ${SCHEMA_VERSION}: a read-only SqliteAdapter reads only a file SqliteAdapter's schema made, and creates none.`,
			'STORAGE_ERROR'
		);
	}
}

interface Statements {
	get: StatementSync;
	table: StatementSync;
	put: StatementSync;
	remove: StatementSync;
	countTables: StatementSync;
}

function prepare(database: DatabaseSync): Statements {
	return {
		get: database.prepare('SELECT value FROM records WHERE tbl = ? AND id = ?'),
		table: database.prepare('SELECT value FROM records WHERE tbl = ? ORDER BY id'),
		put: database.prepare('INSERT OR REPLACE INTO records (tbl, id, value) VALUES (?, ?, ?)'),
		remove: database.prepare('DELETE FROM records WHERE tbl = ? AND id = ?'),
		countTables: database.prepare('SELECT count(DISTINCT tbl) AS tables FROM records'),
	};
}

// ─── Operations inside one transaction ─────────────────────────────────────────

function readRow(statements: Statements, table: string, id: string): Row | undefined {
	const found = statements.get.get(table, id) as { value: string } | undefined;
	return found ? (JSON.parse(found.value) as Row) : undefined;
}

function readTable(statements: Statements, table: string): Row[] {
	return (statements.table.all(table) as Array<{ value: string }>).map(
		({ value }) => JSON.parse(value) as Row
	);
}

function writeRow(statements: Statements, table: string, row: Row & { id: string }): void {
	statements.put.run(table, row.id, JSON.stringify(row));
}

function updateRow(
	statements: Statements,
	table: string,
	id: string,
	patch: unknown,
	upsert: boolean
): Row {
	const existing = readRow(statements, table, id);
	if (!existing && !upsert) {
		throw new DataAdapterError(
			404,
			`Record ${JSON.stringify(id)} not found in table ${JSON.stringify(table)}`
		);
	}
	const row = { ...existing, ...asRow(patch), id };
	writeRow(statements, table, row);
	return row;
}

function runOperation(
	database: DatabaseSync,
	statements: Statements,
	queryCache: Map<string, StatementSync>,
	indexFields: readonly (readonly string[])[],
	operation: BatchInput
): BatchOperationResult {
	try {
		const op = normalizeBatchOperation(operation);
		switch (op.op) {
			case 'list': {
				const listed = queryTable(
					database,
					statements,
					queryCache,
					indexFields,
					op.table,
					op.params
				);
				return { status: 200, data: listed };
			}
			case 'get': {
				const row = readRow(statements, op.table, op.id);
				return row ? { status: 200, data: row } : { status: 404, data: null };
			}
			case 'create': {
				const record = asRow(op.data);
				const row = { ...record, id: recordId(record) };
				if (op.createOnly && readRow(statements, op.table, row.id))
					throw recordExists(op.table, row.id);
				writeRow(statements, op.table, row);
				return { status: 201, data: row };
			}
			case 'put':
				return {
					status: 200,
					data: updateRow(statements, op.table, op.id, op.data, true),
				};
			case 'update':
				return {
					status: 200,
					data: updateRow(statements, op.table, op.id, op.patch, false),
				};
			case 'remove':
				statements.remove.run(op.table, op.id);
				return { status: 204 };
		}
	} catch (err) {
		if (err instanceof DataAdapterError) return { status: err.status, error: err.message };
		return { status: 500, error: err instanceof Error ? err.message : String(err) };
	}
}

// ─── SQL query pushdown and expression indexes ─────────────────────────────────

const RESERVED_QUERY_KEYS = new Set(['limit', 'offset', 'sort', 'order']);
const MAX_PUSHED_FILTERS = 16;
const MAX_QUERY_CACHE = 64;
/** The SQL function that gives a JSON array or object the string form `queryRows` compares. */
const STRING_FORM = 'localdb_string_form';

function isWellFormedSqlText(text: string): boolean {
	return text.toWellFormed() === text && !text.includes('\u0000');
}

function isPushableField(key: string): boolean {
	return key.length > 0 && !(key in Object.prototype) && isWellFormedSqlText(key);
}

/** A single-quoted SQLite string literal for a JSON path `$."<key>"`. */
function sqlJsonPath(key: string): string {
	return `'$.${JSON.stringify(key).replaceAll("'", "''")}'`;
}

function normalizeIndexMap(
	indexes: Record<string, readonly IndexDefinition[]> | undefined
): readonly (readonly string[])[] {
	if (indexes === undefined) return [];
	if (typeof indexes !== 'object' || indexes === null || Array.isArray(indexes)) {
		throw new DataAdapterError(400, 'SqliteAdapter indexes must be an object', 'INVALID_NAME');
	}
	const seen = new Set<string>();
	const specs: (readonly string[])[] = [];
	for (const [table, defs] of Object.entries(indexes)) {
		assertValidName('table', table);
		if (!Array.isArray(defs)) {
			throw new DataAdapterError(
				400,
				`SqliteAdapter indexes for table ${JSON.stringify(table)} must be an array`,
				'INVALID_NAME'
			);
		}
		for (const def of defs) {
			const fields = typeof def === 'string' ? [def] : Array.isArray(def) ? def : null;
			if (!fields || fields.length === 0) {
				throw new DataAdapterError(
					400,
					`SqliteAdapter index definition for ${JSON.stringify(table)} must be a nonempty field or tuple`,
					'INVALID_NAME'
				);
			}
			for (const field of fields) {
				if (typeof field !== 'string' || !isPushableField(field)) {
					throw new DataAdapterError(
						400,
						`Invalid SQLite index field ${JSON.stringify(field)}`,
						'INVALID_NAME'
					);
				}
			}
			const key = JSON.stringify(fields);
			if (!seen.has(key)) {
				seen.add(key);
				specs.push([...fields]);
			}
		}
	}
	return specs;
}

/** Deterministic 64-bit FNV-1a hex digest for SQL index names (no Node.js builtin import). */
function indexHash(input: string): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x01000193;
	for (let i = 0; i < input.length; i++) {
		const c = input.charCodeAt(i);
		h1 = Math.imul(h1 ^ c, 0x01000193);
		h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
	}
	return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

function ensureIndexes(database: DatabaseSync, specs: readonly (readonly string[])[]): void {
	for (const fields of specs) {
		const digest = indexHash(JSON.stringify(fields));
		const expressions = fields.map((field) => `json_extract(value, ${sqlJsonPath(field)})`);
		database.exec(
			`CREATE INDEX IF NOT EXISTS idx_localdb_${digest} ON records (tbl, ${expressions.join(', ')})`
		);
	}
}

function cachedStatement(
	database: DatabaseSync,
	cache: Map<string, StatementSync>,
	sql: string
): StatementSync {
	const hit = cache.get(sql);
	if (hit) return hit;
	if (cache.size >= MAX_QUERY_CACHE) cache.clear();
	const stmt = database.prepare(sql);
	cache.set(sql, stmt);
	return stmt;
}

function isSafeNonNegativeInt(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Whether `text` is a canonical finite JS number string (`String(Number(text)) === text`). */
function isCanonicalNumberString(text: string): boolean {
	if (text === '') return false;
	const num = Number(text);
	return Number.isFinite(num) && String(num) === text;
}

/**
 * Build a SQLite `WHERE` predicate for `String(row[key]) === String(value)`, except where
 * `row[key]` is an array or object ({@link buildAnyFilterPredicate}), that stays indexable
 * on `json_extract(value, path)`. Ordinary strings (not `'true'`, `'false'`, `'null'`,
 * `'undefined'`, numeric strings, or JSON object/array prefixes) use `typeof(json_extract(...))`
 * so SQLite can satisfy `count(*)` from a covering expression index.
 */
function buildFilterPredicate(
	key: string,
	value: string | number | boolean
): { clause: string; params: SQLInputValue[] } {
	const path = sqlJsonPath(key);
	const expr = `json_extract(value, ${path})`;
	const s = String(value);
	if (s === 'true' || s === 'false') {
		return {
			clause: `((${expr} = ? AND json_type(value, ${path}) = 'text') OR json_type(value, ${path}) = ?)`,
			params: [s, s],
		};
	}
	if (s === 'null') {
		return {
			clause: `((${expr} = 'null' AND json_type(value, ${path}) = 'text') OR json_type(value, ${path}) = 'null')`,
			params: [],
		};
	}
	if (s === 'undefined') {
		return {
			clause: `((${expr} = 'undefined' AND json_type(value, ${path}) = 'text') OR json_type(value, ${path}) IS NULL)`,
			params: [],
		};
	}
	if (isCanonicalNumberString(s)) {
		const num = Number(s);
		return {
			clause: `(${expr} IN (?, ?) AND json_type(value, ${path}) IN ('text', 'integer', 'real'))`,
			params: [s, num],
		};
	}
	if (s.startsWith('{') || s.startsWith('[')) {
		return {
			clause: `(${expr} = ? AND json_type(value, ${path}) = 'text')`,
			params: [s],
		};
	}
	return {
		clause: `(${expr} = ? AND typeof(${expr}) = 'text')`,
		params: [s],
	};
}

/**
 * {@link buildFilterPredicate} that also matches an array or object by its string form, as
 * `queryRows` does: `['red']` is `red`. No index can answer it.
 */
function buildAnyFilterPredicate(
	key: string,
	value: string | number | boolean
): { clause: string; params: SQLInputValue[] } {
	const path = sqlJsonPath(key);
	const expr = `json_extract(value, ${path})`;
	const plain = buildFilterPredicate(key, value);
	return {
		// `CASE`, since `AND` does not promise its order and text such as '[draft' is not JSON.
		clause: `(${plain.clause} OR CASE WHEN json_type(value, ${path}) IN ('array', 'object') THEN ${STRING_FORM}(${expr}) = ? END)`,
		params: [...plain.params, String(value)],
	};
}

/**
 * The filters {@link buildFilterPredicate} may answer: those that lead a declared index, up to the
 * first whose field holds an array or object in a record that matches the filters before it. That
 * predicate would miss such a record. Each test is a seek in the index, so a number ends it: SQLite
 * does not seek a later field past the `IN` that matches the number and its text.
 */
function indexableFilters(
	database: DatabaseSync,
	cache: Map<string, StatementSync>,
	indexFields: readonly (readonly string[])[],
	table: string,
	filters: ReadonlyMap<string, string | number | boolean>
): ReadonlySet<string> {
	const indexable = new Set<string>();
	for (const fields of indexFields) {
		const clauses = ['tbl = ?'];
		const bound: SQLInputValue[] = [table];
		for (const field of fields) {
			const value = filters.get(field);
			// These match several JSON types, through an `OR` that no index can seek.
			if (value === undefined || /^(true|false|null|undefined)$/.test(String(value))) break;
			if (!indexable.has(field) && holdsStructured(database, cache, clauses, bound, field)) break;
			indexable.add(field);
			if (isCanonicalNumberString(String(value))) break;
			const plain = buildFilterPredicate(field, value);
			clauses.push(plain.clause);
			bound.push(...plain.params);
		}
	}
	return indexable;
}

/** Whether a record that matches `clauses` holds an array or object in `field`. */
function holdsStructured(
	database: DatabaseSync,
	cache: Map<string, StatementSync>,
	clauses: readonly string[],
	bound: readonly SQLInputValue[],
	field: string
): boolean {
	const path = sqlJsonPath(field);
	const expr = `json_extract(value, ${path})`;
	// The JSON text of an array starts with '[' and of an object with '{'; '\\' and '|' come next.
	return [
		['array', '[', '\\'],
		['object', '{', '|'],
	].some(([type, from, to]) => {
		const sql = `SELECT EXISTS (SELECT 1 FROM records WHERE ${clauses.join(' AND ')} AND ${expr} >= '${from}' AND ${expr} < '${to}' AND json_type(value, ${path}) = '${type}') AS found`;
		return (cachedStatement(database, cache, sql).get(...bound) as { found: number }).found === 1;
	});
}

/**
 * Push filter, sort, limit and offset to SQLite using `json_extract` (which hits any matching
 * expression index) while preserving `queryRows` parity for string-form filters and `localeCompare`
 * string sorting. Falls back to `queryRows` for unpushable parameters or non-numeric sorts.
 */
function queryTable(
	database: DatabaseSync,
	statements: Statements,
	cache: Map<string, StatementSync>,
	indexFields: readonly (readonly string[])[],
	table: string,
	params?: QueryParams
): { data: Row[]; total: number } {
	if (!params || Object.keys(params).length === 0) {
		const rows = readTable(statements, table);
		return { data: rows, total: rows.length };
	}

	const filters: Array<[string, string | number | boolean]> = [];
	for (const [key, value] of Object.entries(params)) {
		if (RESERVED_QUERY_KEYS.has(key) || value === undefined) continue;
		if (filters.length >= MAX_PUSHED_FILTERS || !isPushableField(key)) {
			const rows = readTable(statements, table);
			const { rows: data, total } = queryRows(rows, params);
			return { data, total };
		}
		if (
			typeof value === 'string'
				? !isWellFormedSqlText(value)
				: typeof value === 'number'
					? !Number.isFinite(value)
					: typeof value !== 'boolean'
		) {
			const rows = readTable(statements, table);
			const { rows: data, total } = queryRows(rows, params);
			return { data, total };
		}
		filters.push([key, value]);
	}

	const sort = params.sort;
	if (sort !== undefined && (typeof sort !== 'string' || !isPushableField(sort))) {
		const rows = readTable(statements, table);
		const { rows: data, total } = queryRows(rows, params);
		return { data, total };
	}

	const limit = params.limit;
	const offset = params.offset;
	if (
		(limit !== undefined && !isSafeNonNegativeInt(limit)) ||
		(offset !== undefined && !isSafeNonNegativeInt(offset))
	) {
		const rows = readTable(statements, table);
		const { rows: data, total } = queryRows(rows, params);
		return { data, total };
	}

	const clauses: string[] = ['tbl = ?'];
	const bound: SQLInputValue[] = [table];
	const indexable = indexableFilters(database, cache, indexFields, table, new Map(filters));
	for (const [key, value] of filters) {
		const predicate = indexable.has(key)
			? buildFilterPredicate(key, value)
			: buildAnyFilterPredicate(key, value);
		clauses.push(predicate.clause);
		bound.push(...predicate.params);
	}

	const where = clauses.join(' AND ');

	// When sorting, SQLite's numeric ORDER BY matches `queryRows`'s `compareSortValues` exactly
	// whenever every matching row has a numeric sort value. For string/mixed sorts (where JS
	// `localeCompare` differs from SQLite's BINARY collation), keep the pushed WHERE filter in SQL
	// and apply `queryRows` to the filtered subset.
	let canPushSort = sort === undefined;
	if (sort !== undefined) {
		const sortPath = sqlJsonPath(sort);
		const checkSql = `SELECT EXISTS (SELECT 1 FROM records WHERE ${where} AND json_type(value, ${sortPath}) NOT IN ('integer', 'real')) AS non_num`;
		const { non_num: nonNumeric } = cachedStatement(database, cache, checkSql).get(...bound) as {
			non_num: number;
		};
		canPushSort = nonNumeric === 0;
	}

	if (!canPushSort) {
		const filteredSql = `SELECT value FROM records WHERE ${where} ORDER BY id ASC`;
		const filtered = (
			cachedStatement(database, cache, filteredSql).all(...bound) as Array<{ value: string }>
		).map(({ value }) => JSON.parse(value) as Row);
		const { rows: data, total } = queryRows(filtered, {
			sort,
			order: params.order,
			limit,
			offset,
		});
		return { data, total };
	}

	const dir = params.order === 'desc' ? 'DESC' : 'ASC';
	const orderBy =
		sort !== undefined ? `json_extract(value, ${sqlJsonPath(sort)}) ${dir}, id ASC` : 'id ASC';

	const paged = limit !== undefined || offset !== undefined;
	if (!paged) {
		const sql = `SELECT value FROM records WHERE ${where} ORDER BY ${orderBy}`;
		const rows = (
			cachedStatement(database, cache, sql).all(...bound) as Array<{ value: string }>
		).map(({ value }) => JSON.parse(value) as Row);
		return { data: rows, total: rows.length };
	}

	const countSql = `SELECT count(*) AS total FROM records WHERE ${where}`;
	const pageSql = `SELECT value FROM records WHERE ${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`;
	const { total } = cachedStatement(database, cache, countSql).get(...bound) as { total: number };
	const rows = (
		cachedStatement(database, cache, pageSql).all(...bound, limit ?? -1, offset ?? 0) as Array<{
			value: string;
		}>
	).map(({ value }) => JSON.parse(value) as Row);
	return { data: rows, total };
}
