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

export const MOVE_FAILED_NOTICE: StoreNotice = {
	heading: 'Loam could not set up its store',
	message: 'Nothing was lost. Restart Loam to try again.',
};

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

/**
 * Table names and ids cross as JSON strings, which Tauri refuses with a lone surrogate: stored as U+FFFD, as
 * `toWellFormed()` would, written out so an engine before ES2024 (WKWebView before Safari 16.4) needs none.
 */
function wellFormed(text: string): string {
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
			if (!db.objectStoreNames.contains(store)) {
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

/** Whether both IndexedDB databases are absent or hold nothing: the move's step 2, "nothing to move". */
async function nothingToMove(factory: IDBFactory | undefined): Promise<boolean> {
	if (!factory) return false;
	const found = await Promise.all([
		// `host.ts`'s `STORE_NAME` and `JOURNAL_NAME`, written out so first paint exports nothing more to this chunk.
		probeDatabase(factory, 'loam-store', 'records'),
		probeDatabase(factory, 'loam-journal', 'entries'),
	]);
	return found.every((answer) => answer === 'absent' || answer === 0);
}

/** Whether the file is `ready`: the host takes a write, an empty one included, only then. */
async function isReady(link: StoreLink): Promise<boolean> {
	try {
		await send(link, 'store_write', { puts: [], removes: [] });
		return true;
	} catch {
		return false;
	}
}

/** The file's adapter, sink and workspace export, and what to do once the kernel runs. */
export interface DesktopBoot {
	store: DesktopStoreAdapter;
	journal: DesktopJournalSink;
	localWorkspace: LocalWorkspaceBackup;
	started(kernel: LoamKernel): void;
}

export interface DesktopStoreOptions {
	indexedDB?: IDBFactory;
	localWorkspace?: LocalWorkspacePorts;
	/** Reloads the page; `location.reload()` by default. For tests. */
	reload?(): void;
}

/**
 * Chooses the desktop's store (10.5): the file when it is `ready`, or when the webview's IndexedDB holds nothing (a
 * new profile, made `ready` by a zero-count `commit`); `undefined`, IndexedDB as before, for a profile whose IndexedDB
 * holds records or cannot be read, which step 11e's move takes; or a notice in place of the kernel, when the host
 * lost the lock or cannot open the file. With `sharedWebviewStore` no IndexedDB database is opened: it is another data
 * directory's.
 */
export async function openDesktopStore(
	invoke: DesktopInvoke,
	options: DesktopStoreOptions = {}
): Promise<DesktopBoot | { notice: StoreNotice } | undefined> {
	let opened: StoreOpened;
	try {
		opened = (await invoke('store_open', {})) as StoreOpened;
	} catch (error) {
		const { code } = refusal(error);
		if (code === STORE_LOCKED) return { notice: LOCKED_NOTICE };
		if (code === STORE_UNAVAILABLE) return { notice: UNAVAILABLE_NOTICE };
		// A host without the store's commands (an older app serving a newer `--dist`, 10.3's `cli` mode) answers with
		// Tauri's own refusal and no code of the store's: its profile is IndexedDB's, as before step 11d.
		if (!code.startsWith('DESKTOP_') && code !== 'STORAGE_ERROR') {
			console.warn(
				`The desktop host answered store_open without the store (${code}): staying on IndexedDB`
			);
			return undefined;
		}
		throw refusal(error);
	}
	// Not the store's answer: the same host, read the same way.
	if (typeof opened?.lease !== 'string' || typeof opened.state !== 'string') {
		console.warn('The desktop host answered store_open without a lease: staying on IndexedDB');
		return undefined;
	}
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
	let journalLast = opened.journalLast;
	if (opened.state !== 'ready') {
		const factory = options.indexedDB ?? globalThis.indexedDB;
		if (!opened.sharedWebviewStore && !(await nothingToMove(factory))) return undefined;
		try {
			if (opened.state === 'moving') await send(link, 'store_move', { step: { abort: {} } });
			({ journalLast } = (await send(link, 'store_move', {
				step: { commit: { counts: { records: {}, journal: 0 } } },
			})) as { journalLast: number });
		} catch (error) {
			console.warn(`${STORE_MOVE_FAILED}: the new profile's store could not be made ready`, error);
			// The commit may have landed and only its answer been lost (10.5's move, "An abort refused because the file is
			// ready"). An empty `store_write` tells the two apart, since the host takes a write only once the file is
			// `ready`: then IndexedDB is no longer this profile's store, so reload, and the next page load boots on the
			// file. A file that refuses it too stays `empty`, and this run boots on IndexedDB as before, never in a loop.
			if (await isReady(link)) {
				(options.reload ?? (() => location.reload()))();
				return { notice: RELOAD_NOTICE };
			}
			return opened.sharedWebviewStore ? { notice: MOVE_FAILED_NOTICE } : undefined;
		}
	}
	const store = new DesktopStoreAdapter(link);
	return {
		store,
		journal: new DesktopJournalSink(link, journalLast),
		// Nothing evicts the file, so Settings > Limits reports it `persistent`.
		localWorkspace: localWorkspaceBackup(store, {
			...options.localWorkspace,
			storage: { persist: async () => true },
		}),
		started(started) {
			kernel = started;
			if (opened.lastBackup?.ok === false) {
				void started.appsReady
					.then(() =>
						started.call('toast-show', {
							message: BACKUP_FAILED_MESSAGE,
							tone: 'warning',
							sticky: true,
						})
					)
					.catch(() => undefined);
			}
		},
	};
}

/** `createHostKernel`'s desktop branch: the kernel on the file, a notice in place of it, or `undefined` for IndexedDB. */
export async function desktopKernel(
	options: HostKernelOptions & { desktop: DesktopInvoke },
	kernelOn: typeof ready
): Promise<HostKernel | undefined> {
	const opened = await openDesktopStore(options.desktop, options);
	if (!opened) return undefined;
	if ('notice' in opened) return { kind: 'notice', notice: opened.notice };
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
