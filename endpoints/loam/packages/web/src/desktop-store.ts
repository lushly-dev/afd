/**
 * @fileoverview The desktop's store file (phase 6 specification, 10.5; D160): `DesktopStoreAdapter` and
 * `DesktopJournalSink` over the Rust host's four commands, and the boot's choice between the file and IndexedDB. A
 * chunk of its own, which `host.ts` imports only when `main.ts` captured Tauri's `invoke`, so the browser never
 * requests it and first paint is unchanged.
 *
 * The host is a transport and a file owner: every rule of local-db's contract (record ids, upsert tables, batch paths,
 * `424`, filters, sorting) is the shared functions' of `@lushly-dev/local-db/support`, run here, so the desktop cannot
 * drift from the other adapters. Each operation is one `store_write`, run one at a time on a promise chain: with one
 * writer (the host's lock across processes, its one connection within, the lease within the webview), nothing writes
 * between a write's read and its `store_write`, so the chain is the adapter's isolation, as IndexedDB's transaction is.
 */

import {
	type JournalEntry,
	type JournalRange,
	type JournalRecord,
	type JournalSink,
	serializeJournalEntry,
} from '@lushly-dev/afd-core';
import type { LoamKernel, LocalWorkspaceBackup } from '@lushly-dev/loam-kernel';
import {
	type BatchOperation,
	type BatchOperationResult,
	type BatchResult,
	type DataAdapter,
	DataAdapterError,
	type HealthStatus,
	type ListResult,
	type QueryParams,
} from '@lushly-dev/local-db';
import {
	asRow,
	assertValidName,
	isCreateOnly,
	parseBatchPath,
	queryRows,
	type Row,
	recordExists,
	recordId,
	requireId,
	rolledBack,
	UPSERT_TABLES,
} from '@lushly-dev/local-db/support';
import type { DesktopInvoke } from './desktop-ipc.js';
import type { MovedFrom } from './desktop-move.js';

/** The webview's databases, as `host.ts` names them, written out so first paint exports nothing more to this chunk. */
export const STORE_DB = 'loam-store';
export const JOURNAL_DB = 'loam-journal';

/** The move from IndexedDB, in a chunk of its own: only a profile with something in IndexedDB loads it. */
const moving = () => import('./desktop-move.js');

/**
 * Table names and ids cross as JSON strings, which Tauri refuses with a lone surrogate: stored as U+FFFD, as
 * `toWellFormed()` would, written out so an engine before ES2024 (WKWebView before Safari 16.4) needs none.
 */
export function wellFormed(text: string): string {
	let out = '';
	for (let index = 0; index < text.length; index++) {
		const unit = text.charCodeAt(index);
		const next = text.charCodeAt(index + 1);
		if (unit >= 0xd800 && unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
			out += text.slice(index, index + 2);
			index++;
		} else out += unit >= 0xd800 && unit <= 0xdfff ? '\ufffd' : text.charAt(index);
	}
	return out;
}

import type { HostKernel, HostKernelOptions, ready } from './host.js';
import { type LocalWorkspacePorts, localWorkspaceBackup } from './local-workspace.js';

/** The codes 10.5 names, as the host answers them. */
export const STORE_LOCKED = 'DESKTOP_STORE_LOCKED';
export const STORE_STALE = 'DESKTOP_STORE_STALE';
export const STORE_UNAVAILABLE = 'DESKTOP_STORE_UNAVAILABLE';
export const JOURNAL_CONFLICT = 'DESKTOP_JOURNAL_CONFLICT';
export const STORE_MOVE_FAILED = 'DESKTOP_STORE_MOVE_FAILED';

/** A notice the shell shows in place of the kernel. */
export interface StoreNotice {
	heading: string;
	message: string;
}

export const LOCKED_NOTICE: StoreNotice = {
	heading: 'Loam is open in another window',
	message:
		'Loam keeps one store per profile. Use the other window, or close it and start Loam again.',
};

export const UNAVAILABLE_NOTICE: StoreNotice = {
	heading: 'Loam cannot open its store',
	message:
		'Its store file could not be opened. Run `loam-desktop store path` to find it, then move it aside and restart, or restore a backup.',
};

export const RELOAD_NOTICE: StoreNotice = {
	heading: 'Loam is reloading',
	message: 'Its store was set up while this page started. Loam reloads to open it.',
};

/** The notice when the app refused `store_open` other than as a missing command, or answered it unlike the store (#3551). */
export const REFUSED_NOTICE: StoreNotice = {
	heading: UNAVAILABLE_NOTICE.heading,
	message: 'Update or reinstall Loam.',
};

export const MOVE_FAILED_NOTICE: StoreNotice = {
	heading: 'Loam could not set up its store',
	message: 'Nothing was lost. Restart Loam to try again.',
};

/** The status notice when the move from IndexedDB failed this run (10.5): nothing was lost, and the next start tries again. */
export const MOVE_FAILED_MESSAGE =
	'Loam could not move this workspace into its store file. Nothing was lost: it stays where it was, and Loam tries again at the next start.';

/**
 * The status notice while IndexedDB holds, or may hold, what the move did not verify (10.5's step 1): that is kept. Here, not in
 * the move's chunk, so that a step 1 that could not load the chunk can show it.
 */
export const LEFTOVER_NOTICE =
	"Loam could not verify all of the webview's old store. It kept any data it could not verify, and opened your workspace from the store file.";

/** The status notice while this start's automatic backup failed (D182). At most 200 characters, as a toast is. */
export const BACKUP_FAILED_MESSAGE =
	'Loam could not back up its store when it started. Your data is unchanged and the older copies are kept.';

/** The notice when the page's lease has ended: what it writes is refused until a reload. */
export const STALE_MESSAGE =
	'This page can no longer save its changes. Reload Loam to keep working.';

/** A refusal from one of the host's commands: its code and fixed message. */
export class DesktopStoreError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = 'DesktopStoreError';
		this.code = code;
	}
}

function refusal(error: unknown): DesktopStoreError {
	if (error instanceof DesktopStoreError) return error;
	if (typeof error === 'string') return new DesktopStoreError(error, error);
	const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
	if (typeof code === 'string') {
		return new DesktopStoreError(code, typeof message === 'string' ? message : code);
	}
	return new DesktopStoreError(
		'STORAGE_ERROR',
		error instanceof Error ? error.message : String(error)
	);
}

/**
 * Tauri 2.12.7's refusal of a `store_open` the app's handler does not register, which the ACL let through: the only
 * refusal that leaves the profile on IndexedDB (#3551), and only as a string, as Tauri rejects. A debug build's ACL
 * refusal of a command the manifest does not name reads the same whether the handler has it or not, and a release
 * build's the same as a capability's. Pinned by `src-tauri/tests/store_open_refusals.rs`, from `store-open-refusals.json`.
 */
export const MISSING = 'Command store_open not found';

/** The page load's link to the host: its `invoke`, its lease and what to do once the lease has ended. */
export interface StoreLink {
	invoke: DesktopInvoke;
	lease: string;
	onStale?(): void;
}

async function send(link: StoreLink, command: string, args: Record<string, unknown>) {
	try {
		return await link.invoke(command, { lease: link.lease, ...args });
	} catch (error) {
		const refused = refusal(error);
		if (refused.code === STORE_STALE) link.onStale?.();
		throw refused;
	}
}

/** At most this many keys go to SQL; `queryRows` applies any others, so SQLite's expression depth is never reached. */
const MAX_PUSHED = 16;

/** `QueryParams` keys that control the list rather than filter it, as `queryRows` reads them. */
const RESERVED = new Set(['limit', 'offset', 'sort', 'order']);

/** Whether the host may match `text` in SQL: well-formed UTF-16 with no U+0000, which JSON1 compares only up to. */
const pushable = (text: string): boolean => wellFormed(text) === text && !text.includes('\u0000');

/** A `limit` or `offset` SQLite's `LIMIT` reads as `slice` does: a safe integer, 0 or more. */
const pageable = (value: unknown): boolean =>
	value === undefined || (Number.isSafeInteger(value) && (value as number) >= 0);

/** UTF-8 byte order, SQLite's `ORDER BY id`: code points, where JavaScript compares UTF-16 code units. */
function byCodePoint(a: string, b: string): number {
	const left = [...a];
	const right = [...b];
	for (let index = 0; index < Math.min(left.length, right.length); index++) {
		const difference = (left[index]?.codePointAt(0) ?? 0) - (right[index]?.codePointAt(0) ?? 0);
		if (difference !== 0) return difference;
	}
	return left.length - right.length;
}

/** The rows a request writes: each `(table, id)` once, its final row or `null` for removed. */
type Writes = Map<string, Map<string, Row | null>>;

function writeSet(writes: Writes) {
	const puts: Array<{ table: string; id: string; value: string }> = [];
	const removes: Array<{ table: string; id: string }> = [];
	for (const [table, rows] of writes) {
		for (const [id, row] of rows) {
			if (row === null) removes.push({ table, id });
			else puts.push({ table, id, value: JSON.stringify(row) });
		}
	}
	return { puts, removes };
}

/**
 * A {@link DataAdapter} over the desktop's store file. It passes `runDataAdapterContract`
 * (`@lushly-dev/local-db/testing`) against the real Rust store (P6-D8). Without `sort`, `list` returns rows in ID
 * order, `SqliteAdapter`'s.
 */
export class DesktopStoreAdapter implements DataAdapter {
	private chain: Promise<unknown> = Promise.resolve();

	constructor(private readonly link: StoreLink) {}

	/** Runs `work` after every operation before it, so nothing writes between a write's read and its write. */
	private serial<T>(work: () => Promise<T>): Promise<T> {
		const run = this.chain.then(work);
		this.chain = run.catch(() => undefined);
		return run;
	}

	/** One of the host's commands, a refusal as `STORAGE_ERROR` (500), as `SqliteAdapter` reports SQLite's. */
	private async command(command: string, args: Record<string, unknown>): Promise<unknown> {
		try {
			return await send(this.link, command, args);
		} catch (error) {
			const refused = refusal(error);
			throw new DataAdapterError(
				500,
				`The desktop store refused the request (${refused.code}): ${refused.message}`,
				'STORAGE_ERROR'
			);
		}
	}

	private read(op: Record<string, unknown>): Promise<unknown> {
		return this.command('store_read', { op });
	}

	private async row(table: string, id: string): Promise<Row | undefined> {
		const text = (await this.read({ get: { table: wellFormed(table), id: wellFormed(id) } })) as
			| string
			| null;
		return text === null ? undefined : (JSON.parse(text) as Row);
	}

	private async write(writes: Writes): Promise<void> {
		await this.command('store_write', writeSet(writes));
	}

	async get<T>(table: string, id: string): Promise<T | null> {
		assertValidName('table', table);
		assertValidName('record id', id);
		return this.serial(async () => ((await this.row(table, id)) as T | undefined) ?? null);
	}

	/**
	 * Filters in SQLite with each non-reserved key it can match, so only matching rows cross IPC (10.5), then lets
	 * `queryRows` decide whatever SQLite left open: a candidate row, a key not sent, `sort`, and paging not sent.
	 */
	async list<T>(table: string, params?: QueryParams): Promise<ListResult<T>> {
		assertValidName('table', table);
		return this.serial(async () => {
			const filters: Array<[string, string]> = [];
			let everyKey = true;
			for (const [key, value] of Object.entries(params ?? {})) {
				if (RESERVED.has(key) || value === undefined) continue;
				const text = String(value);
				// A key `Object.prototype` names is found on a row without it: JavaScript's to decide.
				if (
					filters.length < MAX_PUSHED &&
					!(key in Object.prototype) &&
					pushable(key) &&
					pushable(text)
				)
					filters.push([key, text]);
				else everyKey = false;
			}
			const paged =
				everyKey && !params?.sort && pageable(params?.limit) && pageable(params?.offset);
			const answer = (await this.read({
				query: {
					table: wellFormed(table),
					filters,
					...(paged && params?.limit !== undefined ? { limit: params.limit } : {}),
					...(paged && params?.offset !== undefined ? { offset: params.offset } : {}),
				},
			})) as { rows: string[]; total: number; complete: boolean };
			const rows = answer.rows.map((text) => JSON.parse(text) as Row);
			if (answer.complete && paged) return { data: rows as T[], total: answer.total };
			const { rows: data, total } = queryRows(rows, params);
			return { data: data as T[], total };
		});
	}

	async create<T>(table: string, data: Partial<T>): Promise<T> {
		assertValidName('table', table);
		const record = asRow(data);
		const row = { ...record, id: recordId(record) };
		return this.serial(async () => {
			await this.write(new Map([[wellFormed(table), new Map([[wellFormed(row.id), row]])]]));
			return row as T;
		});
	}

	async update<T>(table: string, id: string, patch: Partial<T>): Promise<T> {
		assertValidName('table', table);
		assertValidName('record id', id);
		return this.serial(async () => {
			const existing = await this.row(table, id);
			if (!existing && !UPSERT_TABLES.has(table)) {
				throw new DataAdapterError(
					404,
					`Record ${JSON.stringify(id)} not found in table ${JSON.stringify(table)}`
				);
			}
			const row = { ...existing, ...asRow(patch), id };
			await this.write(new Map([[wellFormed(table), new Map([[wellFormed(id), row]])]]));
			return row as T;
		});
	}

	async remove(table: string, id: string): Promise<void> {
		assertValidName('table', table);
		assertValidName('record id', id);
		return this.serial(() =>
			this.write(new Map([[wellFormed(table), new Map([[wellFormed(id), null]])]]))
		);
	}

	/**
	 * Runs the operations in order over the batch's own earlier writes, as `SqliteAdapter`'s transaction does, then
	 * sends the whole write set in one `store_write`. A batch that fails here sends nothing and answers the contract's
	 * `424`s; one the host refuses rejects with `STORAGE_ERROR` and no `BatchResult`.
	 */
	batch(operations: BatchOperation[]): Promise<BatchResult> {
		return this.serial(async () => {
			const writes: Writes = new Map();
			const results: BatchOperationResult[] = [];
			for (const [index, operation] of operations.entries()) {
				const result = await this.operation(writes, operation);
				const readMiss = operation?.method === 'GET' && result.status === 404;
				if (result.status >= 400 && !readMiss) {
					return {
						results: operations.map((_, other) => (other === index ? result : rolledBack(index))),
						summary: { total: operations.length, success: 0, failed: operations.length },
					};
				}
				results.push(result);
			}
			if (writes.size > 0) await this.write(writes);
			return {
				results,
				summary: { total: operations.length, success: operations.length, failed: 0 },
			};
		});
	}

	/** A record as the batch sees it: its own earlier write, else the file's. */
	private async batchRow(writes: Writes, table: string, id: string): Promise<Row | undefined> {
		const written = writes.get(wellFormed(table))?.get(wellFormed(id));
		if (written !== undefined) return written ?? undefined;
		return this.row(table, id);
	}

	private stage(writes: Writes, table: string, id: string, row: Row | null): void {
		const key = wellFormed(table);
		const rows = writes.get(key) ?? new Map<string, Row | null>();
		rows.set(wellFormed(id), row);
		writes.set(key, rows);
	}

	/** `SqliteAdapter`'s `runOperation`, over the batch's writes. A refusal from the host rejects the batch. */
	private async operation(
		writes: Writes,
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
						const rows = await this.tableRows(writes, table);
						return { status: 200, data: { data: rows, total: rows.length } };
					}
					assertValidName('record id', id);
					const row = await this.batchRow(writes, table, id);
					return row ? { status: 200, data: row } : { status: 404, data: null };
				}
				case 'POST': {
					const record = asRow(operation.body);
					const row = { ...record, id: recordId(record) };
					if (createOnly && (await this.batchRow(writes, table, row.id)))
						throw recordExists(table, row.id);
					this.stage(writes, table, row.id, row);
					return { status: 201, data: row };
				}
				case 'PUT':
				case 'PATCH': {
					const targetId = requireId(operation.method, id);
					assertValidName('record id', targetId);
					const existing = await this.batchRow(writes, table, targetId);
					if (!existing && operation.method === 'PATCH') {
						throw new DataAdapterError(
							404,
							`Record ${JSON.stringify(targetId)} not found in table ${JSON.stringify(table)}`
						);
					}
					const row = { ...existing, ...asRow(operation.body), id: targetId };
					this.stage(writes, table, targetId, row);
					return { status: 200, data: row };
				}
				case 'DELETE': {
					const targetId = requireId('DELETE', id);
					assertValidName('record id', targetId);
					this.stage(writes, table, targetId, null);
					return { status: 204 };
				}
				default:
					return { status: 400, error: `Unknown method: ${String(operation.method)}` };
			}
		} catch (error) {
			if (!(error instanceof DataAdapterError)) {
				return { status: 500, error: error instanceof Error ? error.message : String(error) };
			}
			// The host refused a read: the batch cannot run, as when `store_write` refuses it.
			if (error.code === 'STORAGE_ERROR') throw error;
			return { status: error.status, error: error.message };
		}
	}

	/** A table as the batch sees it, in ID order. */
	private async tableRows(writes: Writes, table: string): Promise<Row[]> {
		const answer = (await this.read({ query: { table: wellFormed(table), filters: [] } })) as {
			rows: string[];
		};
		const rows = new Map<string, Row>();
		for (const text of answer.rows) {
			const row = JSON.parse(text) as Row;
			rows.set(wellFormed(String(row.id)), row);
		}
		for (const [id, row] of writes.get(wellFormed(table)) ?? []) {
			if (row === null) rows.delete(id);
			else rows.set(id, row);
		}
		return [...rows.entries()].sort(([a], [b]) => byCodePoint(a, b)).map(([, row]) => row);
	}

	/** `status: 'ok'`, the schema version, and the number of nonempty tables. */
	health(): Promise<HealthStatus> {
		return this.serial(() => this.read({ health: {} }) as Promise<HealthStatus>);
	}

	/** Every record, in `(table, id)` order, as `IndexedDbAdapter.snapshot()` gives them: for the workspace export. */
	snapshot(): Promise<Array<{ table: string; id: string; row: Row }>> {
		return this.serial(async () =>
			(
				(await this.read({ snapshot: {} })) as Array<{ table: string; id: string; value: string }>
			).map(({ table, id, value }) => ({ table, id, row: JSON.parse(value) as Row }))
		);
	}
}

/**
 * AFD's {@link JournalSink} on the store file's `journal` table, created once the file is `ready`. It holds
 * `journalLast` and appends with the next `seq`, one at a time, advancing only when the write commits; `read` waits
 * for the appends before it. Every append is synced, as every write is, so the desktop's journal loses no committed
 * entry.
 */
export class DesktopJournalSink implements JournalSink {
	private appending: Promise<unknown> = Promise.resolve();
	/** The kernel's adapter on the same file and lease, for the desktop suite's D52 measurement (10.5). */
	store?: DesktopStoreAdapter;

	constructor(
		private readonly link: StoreLink,
		private last: number
	) {}

	/** The last `seq` committed. */
	get journalLast(): number {
		return this.last;
	}

	/** Nothing to release: the host owns the file and its lock. Appends already sent still land. */
	async close(): Promise<void> {}

	append(record: JournalRecord): Promise<JournalEntry> {
		const appended = this.appending.then(async () => {
			const entry: JournalEntry = { seq: this.last + 1, ...record };
			await send(this.link, 'store_write', {
				journal: { seq: entry.seq, entry: serializeJournalEntry(entry) },
			});
			this.last = entry.seq;
			return entry;
		});
		this.appending = appended.catch(() => undefined);
		return appended;
	}

	async read(range: JournalRange = {}): Promise<JournalEntry[]> {
		const { last } = range;
		if (last !== undefined && (!Number.isSafeInteger(last) || last < 0)) {
			throw new RangeError(`JournalRange.last must be a safe integer, 0 or more; got ${last}`);
		}
		await this.appending;
		const from = range.from ?? Number.NEGATIVE_INFINITY;
		const to = range.to ?? Number.POSITIVE_INFINITY;
		// An endless bound past every `seq` (`from: Infinity`, `to: -Infinity`) holds none, as IndexedDB's cursor finds.
		if (Number.isNaN(from) || Number.isNaN(to) || from > to || last === 0) return [];
		if (from === Number.POSITIVE_INFINITY || to === Number.NEGATIVE_INFINITY) return [];
		const texts = (await send(this.link, 'store_read', {
			op: {
				journal: {
					...(Number.isFinite(from) ? { from } : {}),
					...(Number.isFinite(to) ? { to } : {}),
					...(last !== undefined ? { last } : {}),
				},
			},
		})) as string[];
		return texts.map((text) => JSON.parse(text) as JournalEntry);
	}
}

/** What `store_open` answers. */
export interface StoreOpened {
	lease: string;
	state: 'empty' | 'moving' | 'ready';
	movedFrom: unknown;
	journalLast: number;
	sharedWebviewStore: boolean;
	lastBackup: { at: string; ok: boolean } | null;
}

/**
 * Whether the webview's IndexedDB database `name` holds records: found by name, never through
 * `indexedDB.databases()`, which can miss one. An open with no version whose `upgradeneeded` aborts reads a database
 * that does not exist as absent without creating it; one with no object store holds nothing and is deleted; any other
 * failure, a blocked open, or a database without the store it should have is `failed`.
 */
export function probeDatabase(
	factory: IDBFactory,
	name: string,
	store: string
): Promise<'absent' | 'failed' | number> {
	return new Promise((resolve) => {
		let upgraded = false;
		let settled = false;
		const settle = (answer: 'absent' | 'failed' | number) => {
			if (!settled) {
				settled = true;
				resolve(answer);
			}
		};
		let request: IDBOpenDBRequest;
		try {
			request = factory.open(name);
		} catch {
			settle('failed');
			return;
		}
		request.onupgradeneeded = () => {
			upgraded = true;
			request.transaction?.abort();
		};
		request.onblocked = () => settle('failed');
		/** Deletes the database `name` names; `done` once it is gone, `failed` if the delete is refused or blocked. */
		const remove = (done: () => void) => {
			try {
				const removal = factory.deleteDatabase(name);
				removal.onsuccess = done;
				removal.onerror = removal.onblocked = () => settle('failed');
			} catch {
				settle('failed');
			}
		};
		request.onerror = (event) => {
			event.preventDefault();
			if (!(upgraded && request.error?.name === 'AbortError')) {
				settle('failed');
				return;
			}
			// Absent. WebKitGTK still lists the name an aborted open asked for in `indexedDB.databases()`, though no
			// database exists: deleting it, which changes nothing where none exists, leaves no trace of the probe.
			// A blocked delete means another connection holds a database by now: not absent, and the delete stays queued.
			remove(() => settle('absent'));
		};
		request.onsuccess = () => {
			const db = request.result;
			if (settled) {
				db.close();
				return;
			}
			if (db.objectStoreNames.length === 0) {
				db.close();
				remove(() => settle('absent'));
				return;
			}
			// Only the one object store its writer makes: a database holding any other is not the move's to judge empty.
			if (db.objectStoreNames.length !== 1 || !db.objectStoreNames.contains(store)) {
				db.close();
				settle('failed');
				return;
			}
			try {
				const counted = db.transaction(store, 'readonly').objectStore(store).count();
				counted.onsuccess = () => {
					db.close();
					settle(counted.result);
				};
				counted.onerror = () => {
					db.close();
					settle('failed');
				};
			} catch {
				db.close();
				settle('failed');
			}
		};
	});
}

/** Each IndexedDB database's probe: `'absent'`, `'failed'`, or its count (10.5's move, step 2). */
async function probeBoth(
	factory: IDBFactory | undefined
): Promise<{ store: 'absent' | 'failed' | number; journal: 'absent' | 'failed' | number }> {
	if (!factory) return { store: 'failed', journal: 'failed' };
	const [store, journal] = await Promise.all([
		probeDatabase(factory, STORE_DB, 'records'),
		probeDatabase(factory, JOURNAL_DB, 'entries'),
	]);
	return { store, journal };
}

/** The host's fixed refusal of a write while the file is not `ready`. */
const NOT_READY = 'The store is not ready for writes yet.';

/**
 * Whether the file is `ready`: the host takes a write, an empty one included, only then, and refuses it otherwise with
 * its fixed `NOT_READY`. Any other refusal, a lost answer among them, leaves it `unknown`.
 */
async function readiness(link: StoreLink): Promise<'ready' | 'not-ready' | 'unknown'> {
	try {
		await send(link, 'store_write', { puts: [], removes: [] });
		return 'ready';
	} catch (error) {
		const { code, message } = refusal(error);
		return code === 'STORAGE_ERROR' && message === NOT_READY ? 'not-ready' : 'unknown';
	}
}

/** The file's adapter, sink and workspace export, and what to do once the kernel runs. */
export interface DesktopBoot {
	store: DesktopStoreAdapter;
	journal: DesktopJournalSink;
	localWorkspace: LocalWorkspaceBackup;
	/** Status notices to show once stage B has loaded. */
	notices: string[];
	started(kernel: LoamKernel): void;
}

/** The profile stays on IndexedDB this run, with a status notice when the move failed. */
export interface StayOnIndexedDb {
	indexedDB: true;
	notice?: string;
}

export interface DesktopStoreOptions {
	indexedDB?: IDBFactory;
	localWorkspace?: LocalWorkspacePorts;
	/** Reloads the page; `location.reload()` by default. For tests. */
	reload?(): void;
}

/** The boot when `store_open` did not open the store, its answer logged: IndexedDB for `MISSING`, the notice otherwise. */
function unopened(answer: unknown, missing = false): StayOnIndexedDb | { notice: StoreNotice } {
	console.warn('store_open:', answer);
	return missing ? { indexedDB: true } : { notice: REFUSED_NOTICE };
}

/** Shows `message` as a sticky status notice once stage B has loaded. */
export function showNotice(kernel: LoamKernel, message: string): void {
	void kernel.appsReady
		.then(() => kernel.call('toast-show', { message, tone: 'warning', sticky: true }))
		.catch(() => undefined);
}

/**
 * Chooses the desktop's store and moves IndexedDB's data into it (10.5): the file when it is `ready`, after step 1 has
 * finished an interrupted drop; a new profile's file made `ready` by a zero-count `commit`; a profile whose IndexedDB
 * holds records moved, checked, committed and dropped (steps 3 to 6); IndexedDB again for this run, with a notice, when
 * the move or its probe fails, and the next start tries again; or a notice in place of the kernel when the host lost
 * the lock or cannot open the file. With `sharedWebviewStore` no IndexedDB database is opened: it is another data
 * directory's.
 */
export async function openDesktopStore(
	invoke: DesktopInvoke,
	options: DesktopStoreOptions = {}
): Promise<DesktopBoot | { notice: StoreNotice } | StayOnIndexedDb> {
	let opened: StoreOpened;
	try {
		opened = (await invoke('store_open', {})) as StoreOpened;
	} catch (error) {
		const { code } = refusal(error);
		if (code === STORE_LOCKED) return { notice: LOCKED_NOTICE };
		if (code === STORE_UNAVAILABLE) return { notice: UNAVAILABLE_NOTICE };
		// A host whose handler lacks `store_open` answers with Tauri's own words for it: its profile is IndexedDB's, as
		// before step 11d. Any other refusal with no code of the store's (an ACL's or a capability's, #3551) is the
		// notice: IndexedDB could take writes a `ready` file never sees.
		if (!code.startsWith('DESKTOP_') && code !== 'STORAGE_ERROR')
			return unopened(error, error === MISSING);
		throw refusal(error);
	}
	// Not the store's answer, from a host that has the command.
	if (
		typeof opened?.lease !== 'string' ||
		!['empty', 'moving', 'ready'].includes(opened.state) ||
		typeof opened.journalLast !== 'number' ||
		typeof opened.sharedWebviewStore !== 'boolean'
	)
		return unopened(opened);
	let stale = false;
	let kernel: LoamKernel | undefined;
	const link: StoreLink = {
		invoke,
		lease: opened.lease,
		onStale() {
			if (stale) return;
			stale = true;
			void kernel?.call('toast-show', { message: STALE_MESSAGE, tone: 'danger', sticky: true });
		},
	};
	// An engine that refuses IndexedDB (a getter that throws) reads as one with none: every probe `failed`.
	let factory: IDBFactory | undefined;
	try {
		factory = options.indexedDB ?? globalThis.indexedDB;
	} catch {
		factory = undefined;
	}
	const notices: string[] = [];
	const failed = (reason: string) => {
		console.warn(`${STORE_MOVE_FAILED}: ${reason}`);
	};
	let journalLast = opened.journalLast;
	if (opened.state === 'ready') {
		// Step 1: a drop interrupted finishes, of what was verified alone; anything else is kept, with the notice.
		// The file is this profile's store whatever IndexedDB holds: a step 1 that fails keeps IndexedDB, with the notice.
		if (!opened.sharedWebviewStore) {
			try {
				const found = await probeBoth(factory);
				const kept = !factory
					? { reason: 'IndexedDB was kept: it could not be opened', notice: LEFTOVER_NOTICE }
					: found.store !== 'absent' || found.journal !== 'absent'
						? await (await moving()).leftovers(factory, found, opened.movedFrom as MovedFrom | null)
						: undefined;
				if (kept) {
					failed(kept.reason);
					notices.push(kept.notice);
				}
			} catch (error) {
				failed(
					`IndexedDB was kept: it could not be checked (${(error as Error)?.name ?? 'error'})`
				);
				notices.push(LEFTOVER_NOTICE);
			}
		}
	} else {
		const move = (step: Record<string, unknown>) => send(link, 'store_move', { step });
		const read = (op: Record<string, unknown>) => send(link, 'store_read', { op });
		const found = opened.sharedWebviewStore
			? ({ store: 'absent', journal: 'absent' } as const)
			: await probeBoth(factory);
		// What a drop after the commit kept: a database that gained records since it was read, shown as step 1's notice.
		let keptAfterCommit: string[] = [];
		try {
			if (found.store === 'failed' || found.journal === 'failed') {
				throw Object.assign(new Error('IndexedDB could not be read by name'), {
					name: 'MoveFailure',
				});
			}
			const present = { store: found.store, journal: found.journal };
			if (!(Number(found.store) > 0) && !(Number(found.journal) > 0)) {
				// Step 2, nothing to move: a new profile starts on the file, with no `moved_from`, and an empty database
				// left behind is dropped once the file has committed.
				if (opened.state === 'moving') await move({ abort: {} });
				({ journalLast } = (await move({
					commit: { counts: { records: {}, journal: 0 } },
				})) as { journalLast: number });
				if (factory && (found.store !== 'absent' || found.journal !== 'absent')) {
					keptAfterCommit = await (await moving()).dropEmpty(factory, present);
				}
			} else {
				// Steps 3 to 5, then 6: the drop, only once the file has committed.
				({ journalLast, kept: keptAfterCommit } = await (await moving()).moveProfile(
					factory as IDBFactory,
					present,
					move,
					read
				));
			}
		} catch (error) {
			failed(
				error instanceof Error && error.name === 'MoveFailure'
					? error.message
					: `the move was refused (${refusal(error).code})`
			);
			// The commit may have landed and only its answer been lost (10.5's move, "An abort refused because the file is
			// ready"): an `abort`, which the file refuses once `ready`, and then an empty `store_write`, which it takes only
			// then, tell the two apart. Then IndexedDB is no longer this profile's store, so reload, and the next page load
			// boots on the file and step 1 finishes the drop.
			// IndexedDB is this run's store only once the file has said it is not `ready`: when neither the abort nor the
			// empty write is answered, the commit may have landed, so the shell shows a notice in place of the kernel.
			try {
				await move({ abort: {} });
			} catch {
				const answer = await readiness(link);
				if (answer === 'ready') {
					(options.reload ?? (() => location.reload()))();
					return { notice: RELOAD_NOTICE };
				}
				if (answer === 'unknown') return { notice: MOVE_FAILED_NOTICE };
			}
			if (opened.sharedWebviewStore) return { notice: MOVE_FAILED_NOTICE };
			return { indexedDB: true, notice: MOVE_FAILED_MESSAGE };
		}
		if (keptAfterCommit.length > 0) {
			failed(`IndexedDB was kept: ${keptAfterCommit.join('; ')}`);
			notices.push(LEFTOVER_NOTICE);
		}
	}
	const store = new DesktopStoreAdapter(link);
	const sink = new DesktopJournalSink(link, journalLast);
	// The desktop suite's D52 measurement lists and writes through the kernel's own adapter (10.5, "The measurement"),
	// which the sink the shell already holds carries: nothing a page could not reach through it already (D54).
	sink.store = store;
	return {
		store,
		journal: sink,
		// Nothing evicts the file, so Settings > Limits reports it `persistent`.
		localWorkspace: localWorkspaceBackup(store, {
			...options.localWorkspace,
			storage: { persist: async () => true },
		}),
		notices,
		started(started) {
			kernel = started;
			if (opened.lastBackup?.ok === false) showNotice(started, BACKUP_FAILED_MESSAGE);
			for (const notice of notices) showNotice(started, notice);
		},
	};
}

/** `createHostKernel`'s desktop branch: the kernel on the file, a notice in place of it, or IndexedDB's. */
export async function desktopKernel(
	options: HostKernelOptions & { desktop: DesktopInvoke },
	kernelOn: typeof ready,
	onIndexedDb: (options: HostKernelOptions) => Promise<HostKernel>
): Promise<HostKernel> {
	const opened = await openDesktopStore(options.desktop, options);
	if ('notice' in opened && !('indexedDB' in opened))
		return { kind: 'notice', notice: opened.notice };
	if ('indexedDB' in opened) {
		const host = await onIndexedDb(options);
		if (opened.notice && host.kind === 'ready') showNotice(host.kernel, opened.notice);
		return host;
	}
	const ready = await kernelOn(
		options,
		opened.store,
		'sqlite',
		opened.journal,
		// A `provider` deployment is refused on the desktop (10.1), and has no local workspace export anyway.
		options.auth ? undefined : opened.localWorkspace
	);
	opened.started(ready.kernel);
	return ready;
}
