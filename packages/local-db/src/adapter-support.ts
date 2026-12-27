/**
 * Rules shared by every adapter, so `MemoryAdapter`, `HttpAdapter`, `IndexedDbAdapter` and
 * `SqliteAdapter` behave
 * the same.
 */

import type {
	BatchInput,
	BatchOperation,
	BatchResult,
	DataAdapter,
	QueryParams,
	TypedBatchOperation,
} from './types.js';

/**
 * Error thrown by adapters. `status` follows HTTP: 400 for an invalid table or record name,
 * 404 for a missing record, and the response status for other HTTP failures.
 */
export class DataAdapterError extends Error {
	/** HTTP-style status of the failure. */
	readonly status: number;
	/**
	 * Machine-readable code: `NOT_FOUND`, `INVALID_NAME`, `INVALID_PATH`,
	 * `INVALID_BATCH_OPERATION`, `CONFLICT`, `HTTP_<status>`, or, from `IndexedDbAdapter` and
	 * `SqliteAdapter`, `STORAGE_UNAVAILABLE` and `STORAGE_ERROR`.
	 */
	readonly code: string;

	constructor(status: number, message: string, code = codeForStatus(status)) {
		super(message);
		this.name = 'DataAdapterError';
		this.status = status;
		this.code = code;
	}
}

function codeForStatus(status: number): string {
	if (status === 404) return 'NOT_FOUND';
	if (status === 409) return 'CONFLICT';
	return `HTTP_${status}`;
}

/**
 * Legacy default tables whose `update()` creates a missing record (HTTP `PUT`). `update()` of a
 * missing record in any other table rejects with a 404 `DataAdapterError` (HTTP `PATCH`).
 *
 * @deprecated Pass `upsertTables` in the adapter's constructor options instead. Will be removed in 4.0.
 */
export const UPSERT_TABLES: ReadonlySet<string> = new Set([
	'settings',
	'flags',
	'feature_flags',
	'feature_data',
	'keyboard_shortcuts',
]);

/**
 * Resolve an adapter's `upsertTables` constructor option: uses the caller's iterable when provided
 * (pass `[]` for strict non-upsert behaviour on every table), or falls back to the deprecated
 * legacy {@link UPSERT_TABLES} set when omitted.
 */
export function resolveUpsertTables(upsertTables?: Iterable<string>): ReadonlySet<string> {
	if (upsertTables === undefined) return UPSERT_TABLES;
	return new Set(upsertTables);
}

/**
 * Reject names that cannot be one URL path segment: the empty string, `.` and `..` (URL
 * normalization would drop them or climb out of the base path). Any other string is a valid
 * table or record name; `HttpAdapter` percent-encodes it.
 *
 * @throws DataAdapterError with status 400
 */
export function assertValidName(
	kind: 'table' | 'record id',
	value: unknown
): asserts value is string {
	if (typeof value !== 'string' || value === '' || value === '.' || value === '..') {
		throw new DataAdapterError(
			400,
			`Invalid ${kind} ${JSON.stringify(value)}: use a nonempty string other than "." and ".."`,
			'INVALID_NAME'
		);
	}
}

/**
 * A detached copy of a JSON value, exactly as it would travel over HTTP: `Date`s become ISO
 * strings and `undefined` properties disappear.
 */
export function jsonCopy<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

/** A stored record. */
export type Row = Record<string, unknown>;

/** `QueryParams` keys that control the list rather than filter it. */
const RESERVED_QUERY_KEYS = new Set(['limit', 'offset', 'sort', 'order']);

function compareSortValues(a: unknown, b: unknown): number {
	if (typeof a === 'number' && Number.isFinite(a) && typeof b === 'number' && Number.isFinite(b)) {
		if (a < b) return -1;
		if (a > b) return 1;
		return 0;
	}

	const aValue = a == null ? '' : String(a);
	const bValue = b == null ? '' : String(b);
	return aValue.localeCompare(bValue);
}

/**
 * Filter (exact match on the string form of each non-reserved param), sort and paginate `rows`
 * as `DataAdapter.list()` does. `total` counts the filtered rows before pagination.
 */
export function queryRows(rows: Row[], params?: QueryParams): { rows: Row[]; total: number } {
	let selected = rows;
	if (params) {
		for (const [key, value] of Object.entries(params)) {
			if (RESERVED_QUERY_KEYS.has(key) || value === undefined) continue;
			selected = selected.filter((row) => String(row[key]) === String(value));
		}
	}

	const total = selected.length;

	if (params?.sort) {
		const sortKey = params.sort;
		const order = params.order === 'desc' ? -1 : 1;
		selected = [...selected].sort((a, b) => compareSortValues(a[sortKey], b[sortKey]) * order);
	}

	const offset = params?.offset ?? 0;
	const limit = params?.limit ?? selected.length;
	return { rows: selected.slice(offset, offset + limit), total };
}

/** The ID `create()` stores a record under: its `id`, `name` or `key`, or a new UUID. */
export function recordId(record: Row): string {
	const id = String(record.id ?? record.name ?? record.key ?? crypto.randomUUID());
	assertValidName('record id', id);
	return id;
}

/** A JSON copy of `value` when it is an object, otherwise an empty record. */
export function asRow(value: unknown): Row {
	return typeof value === 'object' && value !== null ? jsonCopy(value as Row) : {};
}

/** Split a batch path `/<table>[/<id>][?query]` into its percent-decoded table, ID and raw query string. */
function splitBatchPath(path: unknown): {
	table: string;
	id: string | undefined;
	search: string;
} {
	if (typeof path !== 'string') {
		throw new DataAdapterError(400, 'Batch operation path must be a string', 'INVALID_PATH');
	}
	const qIndex = path.indexOf('?');
	const pathname = qIndex >= 0 ? path.slice(0, qIndex) : path;
	const search = qIndex >= 0 ? path.slice(qIndex + 1) : '';
	const [first = '', ...rest] = pathname.replace(/^\/+/, '').split('/');
	try {
		const id = rest.length > 0 ? decodeURIComponent(rest.join('/')) : undefined;
		return { table: decodeURIComponent(first), id: id === '' ? undefined : id, search };
	} catch {
		throw new DataAdapterError(400, `Malformed batch path ${JSON.stringify(path)}`, 'INVALID_PATH');
	}
}

/** Parse a URL query string from a batch list path into `QueryParams`. */
function parseBatchSearch(search: string): QueryParams | undefined {
	if (!search) return undefined;
	const params: QueryParams = {};
	for (const [key, value] of new URLSearchParams(search)) {
		if (key === 'limit' || key === 'offset') {
			if (value.trim() === '') continue;
			const num = Number(value);
			if (Number.isSafeInteger(num) && num >= 0) {
				params[key] = num;
			}
		} else if (key === 'order') {
			if (value === 'asc' || value === 'desc') params.order = value;
		} else {
			params[key] = value;
		}
	}
	return Object.keys(params).length > 0 ? params : undefined;
}

/** Split a batch path `/<table>[/<id>]` into its percent-decoded table and record ID. */
export function parseBatchPath(path: unknown): { table: string; id: string | undefined } {
	const { table, id } = splitBatchPath(path);
	return { table, id };
}

/** The record ID of a batch path, which `PUT`, `PATCH` and `DELETE` need. */
export function requireId(method: string, id: string | undefined): string {
	if (id === undefined) {
		throw new DataAdapterError(400, `${method} needs a /<table>/<id> path`, 'INVALID_PATH');
	}
	return id;
}

/**
 * Whether a batch operation is a create-only `POST` (see `BatchOperation.createOnly`).
 * `createOnly: false` is the same as leaving it out; `true` on any other method, or a value that
 * is not a boolean, is refused with a 400 rather than ignored.
 */
export function isCreateOnly(operation: BatchOperation): boolean {
	if (operation.createOnly === undefined || operation.createOnly === false) return false;
	if (operation.createOnly !== true || operation.method !== 'POST') {
		throw new DataAdapterError(
			400,
			'createOnly must be a boolean, and only a POST can set it to true',
			'INVALID_BATCH_OPERATION'
		);
	}
	return true;
}

/** The error a create-only `POST` fails with when the record already exists. */
export function recordExists(table: string, id: string): DataAdapterError {
	return new DataAdapterError(
		409,
		`Record ${JSON.stringify(id)} already exists in table ${JSON.stringify(table)}`
	);
}

/** The result every operation but the failed one reports when a batch is rolled back. */
export function rolledBack(failedIndex: number): { status: number; error: string } {
	return {
		status: 424,
		error: `Not applied: operation ${failedIndex} failed, so the batch was rolled back`,
	};
}

/**
 * Validate and normalize either a {@link TypedBatchOperation} or a legacy REST-shaped
 * {@link BatchOperation} into a canonical {@link TypedBatchOperation}.
 *
 * @throws DataAdapterError with status 400 on invalid operations, names, paths or `createOnly`.
 */
export function normalizeBatchOperation(operation: BatchInput): TypedBatchOperation {
	if (typeof operation !== 'object' || operation === null) {
		throw new DataAdapterError(400, 'Batch operation must be an object', 'INVALID_BATCH_OPERATION');
	}
	if ('op' in operation) {
		const raw = operation as unknown as Record<string, unknown>;
		const op = raw.op;
		if (
			op !== 'get' &&
			op !== 'list' &&
			op !== 'create' &&
			op !== 'put' &&
			op !== 'update' &&
			op !== 'remove'
		) {
			throw new DataAdapterError(
				400,
				`Unknown batch operation: ${String(op)}`,
				'INVALID_BATCH_OPERATION'
			);
		}
		assertValidName('table', raw.table);
		const table = raw.table;
		if (raw.createOnly !== undefined && raw.createOnly !== false) {
			if (raw.createOnly !== true || op !== 'create') {
				throw new DataAdapterError(
					400,
					'createOnly must be a boolean, and only a create operation can set it to true',
					'INVALID_BATCH_OPERATION'
				);
			}
		}
		switch (op) {
			case 'get': {
				assertValidName('record id', raw.id);
				return { op: 'get', table, id: raw.id };
			}
			case 'list': {
				const params = raw.params as QueryParams | undefined;
				return params !== undefined ? { op: 'list', table, params } : { op: 'list', table };
			}
			case 'create': {
				const createOnly = raw.createOnly === true;
				return {
					op: 'create',
					table,
					data: asRow(raw.data),
					...(createOnly ? { createOnly: true } : {}),
				};
			}
			case 'put': {
				assertValidName('record id', raw.id);
				return { op: 'put', table, id: raw.id, data: asRow(raw.data) };
			}
			case 'update': {
				assertValidName('record id', raw.id);
				return { op: 'update', table, id: raw.id, patch: asRow(raw.patch) };
			}
			case 'remove': {
				assertValidName('record id', raw.id);
				return { op: 'remove', table, id: raw.id };
			}
		}
	}
	const legacy = operation as BatchOperation;
	const { table, id, search } = splitBatchPath(legacy.path);
	assertValidName('table', table);
	const createOnly = isCreateOnly(legacy);
	switch (legacy.method) {
		case 'GET': {
			if (id === undefined) {
				const params = parseBatchSearch(search);
				return params !== undefined ? { op: 'list', table, params } : { op: 'list', table };
			}
			assertValidName('record id', id);
			return { op: 'get', table, id };
		}
		case 'POST':
			return {
				op: 'create',
				table,
				data: asRow(legacy.body),
				...(createOnly ? { createOnly: true } : {}),
			};
		case 'PUT': {
			const targetId = requireId('PUT', id);
			assertValidName('record id', targetId);
			return { op: 'put', table, id: targetId, data: asRow(legacy.body) };
		}
		case 'PATCH': {
			const targetId = requireId('PATCH', id);
			assertValidName('record id', targetId);
			return { op: 'update', table, id: targetId, patch: asRow(legacy.body) };
		}
		case 'DELETE': {
			const targetId = requireId('DELETE', id);
			assertValidName('record id', targetId);
			return { op: 'remove', table, id: targetId };
		}
		default:
			throw new DataAdapterError(
				400,
				`Unknown method: ${String((legacy as { method?: unknown }).method)}`,
				'INVALID_BATCH_OPERATION'
			);
	}
}

/** Whether a batch input is a read-only operation (`get`/`list` or legacy `GET`). */
export function isReadBatchOperation(operation: unknown): boolean {
	if (typeof operation !== 'object' || operation === null) return false;
	if ('op' in operation) {
		const op = (operation as { op?: unknown }).op;
		return op === 'get' || op === 'list';
	}
	return (operation as { method?: unknown }).method === 'GET';
}

/** Whether a 404 batch result is an expected read miss (`get` or legacy `GET`), not a failure. */
export function isReadMiss(operation: unknown, status: number): boolean {
	if (status !== 404 || typeof operation !== 'object' || operation === null) return false;
	if ('op' in operation) return (operation as { op?: unknown }).op === 'get';
	return (operation as { method?: unknown }).method === 'GET';
}

/**
 * Convert a {@link TypedBatchOperation} into a REST-shaped {@link BatchOperation} for HTTP wire
 * transport or adapters that only implement `batch()`.
 */
export function toLegacyBatchOperation(
	operation: TypedBatchOperation,
	resolvePath: (table: string) => string = (table) => {
		assertValidName('table', table);
		return `/${encodeURIComponent(table)}`;
	}
): BatchOperation {
	const normalized = normalizeBatchOperation(operation);
	const basePath = resolvePath(normalized.table);
	switch (normalized.op) {
		case 'get':
			return { method: 'GET', path: `${basePath}/${encodeURIComponent(normalized.id)}` };
		case 'list': {
			if (!normalized.params) return { method: 'GET', path: basePath };
			const qs = new URLSearchParams();
			for (const [key, value] of Object.entries(normalized.params)) {
				if (value !== undefined) qs.set(key, String(value));
			}
			const query = qs.toString();
			return { method: 'GET', path: query ? `${basePath}?${query}` : basePath };
		}
		case 'create':
			return {
				method: 'POST',
				path: basePath,
				body: normalized.data,
				...(normalized.createOnly ? { createOnly: true } : {}),
			};
		case 'put':
			return {
				method: 'PUT',
				path: `${basePath}/${encodeURIComponent(normalized.id)}`,
				body: normalized.data,
			};
		case 'update':
			return {
				method: 'PATCH',
				path: `${basePath}/${encodeURIComponent(normalized.id)}`,
				body: normalized.patch,
			};
		case 'remove':
			return { method: 'DELETE', path: `${basePath}/${encodeURIComponent(normalized.id)}` };
	}
}

/**
 * Execute typed batch operations against any {@link DataAdapter}. Uses `adapter.batchTyped` when
 * available, otherwise converts to legacy `BatchOperation`s and calls `adapter.batch`.
 */
export async function runBatch(
	adapter: DataAdapter,
	operations: readonly TypedBatchOperation[]
): Promise<BatchResult> {
	if (adapter.batchTyped) return adapter.batchTyped(operations);
	const legacy: BatchOperation[] = [];
	for (const [index, operation] of operations.entries()) {
		try {
			legacy.push(toLegacyBatchOperation(operation));
		} catch (err) {
			const failure =
				err instanceof DataAdapterError
					? { status: err.status, error: err.message }
					: { status: 500, error: err instanceof Error ? err.message : String(err) };
			return {
				results: operations.map((_, other) => (other === index ? failure : rolledBack(index))),
				summary: { total: operations.length, success: 0, failed: operations.length },
			};
		}
	}
	return adapter.batch(legacy);
}
