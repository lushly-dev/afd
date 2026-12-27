/**
 * P6-E7 (Loam phase 6 specification, section 19): `SqliteAdapter` on `node:sqlite` passes the
 * DataAdapter contract, every case; a batch is one transaction; and the database keeps section 4's
 * settings, `synchronous = FULL` in WAL mode; from step 11c, `readOnly: true` reads a file with the
 * desktop's extra tables, answers every write `STORAGE_ERROR` and leaves the file's bytes
 * unchanged. `loam.yml`'s `AFD's host path` step runs this file
 * verbose, so each title is in its log.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DataAdapterError, queryRows, runBatch } from './adapter-support.js';
import { SqliteAdapter } from './sqlite-adapter.js';
import { runDataAdapterContract } from './testing.js';

const directories: string[] = [];
const adapters: SqliteAdapter[] = [];

function databasePath(): string {
	const directory = mkdtempSync(join(tmpdir(), 'local-db-sqlite-'));
	directories.push(directory);
	return join(directory, 'data.sqlite');
}

function open(path: string, options: { busyTimeoutMs?: number } = {}): SqliteAdapter {
	const adapter = new SqliteAdapter({ path, ...options });
	adapters.push(adapter);
	return adapter;
}

afterEach(() => {
	for (const adapter of adapters.splice(0)) adapter.close();
	for (const directory of directories.splice(0))
		rmSync(directory, { recursive: true, force: true });
});

describe('P6-E7: SqliteAdapter on node:sqlite', () => {
	runDataAdapterContract('SqliteAdapter', () => {
		const adapter = new SqliteAdapter({ path: databasePath() });
		return { adapter, dispose: () => adapter.close() };
	});
});

describe('P6-E7: SqliteAdapter, durability and transactions', () => {
	it('P6-E7: runs in WAL mode with synchronous = FULL, and one records table WITHOUT ROWID', async () => {
		const path = databasePath();
		const adapter = open(path);
		await adapter.create('items', { id: 'a', value: 1 });
		const database = new DatabaseSync(path, { readOnly: true });
		try {
			expect(database.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
			const tables = database
				.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table'")
				.all() as Array<{ name: string; sql: string }>;
			expect(tables.map(({ name }) => name)).toEqual(['records']);
			expect(tables[0]?.sql).toMatch(/PRIMARY KEY \(tbl, id\)\s*\) WITHOUT ROWID$/);
			expect(database.prepare('PRAGMA user_version').get()).toEqual({ user_version: 1 });
		} finally {
			database.close();
		}
		// `synchronous` is per connection: the adapter's own reads FULL (2).
		const own = (adapter as unknown as { database: DatabaseSync }).database;
		expect(own.prepare('PRAGMA synchronous').get()).toEqual({ synchronous: 2 });
	});

	it('P6-E7: keeps every committed write across close and reopen', async () => {
		const path = databasePath();
		const first = open(path);
		await first.create('items', { id: 'a', value: 1 });
		await first.update('items', 'a', { value: 2 });
		await first.batch([
			{ method: 'POST', path: '/items', body: { id: 'b', value: 3 } },
			{ method: 'PUT', path: '/settings/theme', body: { value: 'dark' } },
		]);
		await first.remove('items', 'b');
		first.close();
		const second = open(path);
		expect(await second.get('items', 'a')).toEqual({ id: 'a', value: 2 });
		expect(await second.get('items', 'b')).toBeNull();
		expect(await second.get('settings', 'theme')).toEqual({ id: 'theme', value: 'dark' });
		expect(await second.health()).toEqual({ status: 'ok', version: 1, tables: 2, uptime: 0 });
		// A closed adapter opens again on its next call.
		first.close();
		expect(await first.get('items', 'a')).toEqual({ id: 'a', value: 2 });
	});

	it('P6-E7: a batch is one transaction: a fault mid-batch leaves nothing, on disk too', async () => {
		const path = databasePath();
		const adapter = open(path);
		await adapter.create('items', { id: 'kept', value: 0 });
		const result = await adapter.batch([
			{ method: 'POST', path: '/items', body: { id: 'a', value: 1 } },
			{ method: 'PATCH', path: '/items/kept', body: { value: 9 } },
			{ method: 'PATCH', path: '/items/missing', body: { value: 2 } },
			{ method: 'POST', path: '/items', body: { id: 'b', value: 3 } },
		]);
		expect(result.summary).toEqual({ total: 4, success: 0, failed: 4 });
		expect(result.results[2]?.status).toBe(404);
		adapter.close();
		const reopened = open(path);
		expect((await reopened.list('items')).data).toEqual([{ id: 'kept', value: 0 }]);
	});

	it('P6-E7: a thrown error inside a transaction rolls it back and leaves the adapter usable', async () => {
		const path = databasePath();
		const adapter = open(path);
		await adapter.create('items', { id: 'a', value: 1 });
		// Make SQLite's own write throw once the transaction has begun.
		const statements = (adapter as unknown as { statements: { put: { run: unknown } } }).statements;
		const put = statements.put.run as (...args: unknown[]) => unknown;
		let calls = 0;
		statements.put.run = (...args: unknown[]) => {
			calls += 1;
			if (calls === 2) throw new Error('disk on fire');
			return put.apply(statements.put, args);
		};
		await expect(
			adapter
				.update('items', 'a', { value: 2 })
				.then(() => adapter.update('items', 'a', { value: 3 }))
		).rejects.toMatchObject({
			status: 500,
			code: 'STORAGE_ERROR',
			message: expect.stringContaining('disk on fire'),
		});
		calls = 0;
		const result = await adapter.batch([
			{ method: 'POST', path: '/items', body: { id: 'b', value: 1 } },
			{ method: 'POST', path: '/items', body: { id: 'c', value: 1 } },
		]);
		expect(result.summary).toEqual({ total: 2, success: 0, failed: 2 });
		expect(result.results[1]).toEqual({ status: 500, error: 'disk on fire' });
		statements.put.run = put;
		// The adapter still works, and only the first update was kept, on disk too.
		await adapter.create('items', { id: 'd', value: 4 });
		adapter.close();
		expect((await open(path).list('items')).data).toEqual([
			{ id: 'a', value: 2 },
			{ id: 'd', value: 4 },
		]);
	});

	it('reports a failed read as STORAGE_ERROR, as it does a failed write', async () => {
		const path = databasePath();
		const adapter = open(path);
		await adapter.create('items', { id: 'a', value: 1 });
		const editor = new DatabaseSync(path);
		editor.exec(`UPDATE records SET value = 'not json' WHERE id = 'a'`);
		editor.close();
		await expect(adapter.get('items', 'a')).rejects.toMatchObject({
			status: 500,
			code: 'STORAGE_ERROR',
		});
		await expect(adapter.list('items')).rejects.toMatchObject({
			status: 500,
			code: 'STORAGE_ERROR',
		});
	});

	it('P6-E7: two adapters on one file, in one process, interleave their writes and lose none', async () => {
		const path = databasePath();
		const [left, right] = [open(path), open(path)];
		await Promise.all(
			Array.from({ length: 50 }, (_, index) =>
				(index % 2 === 0 ? left : right).batch([
					{ method: 'POST', path: '/items', body: { id: `i${index}`, value: index } },
					{ method: 'PUT', path: '/counters/c', body: { [`seen${index}`]: true } },
				])
			)
		);
		const { total } = await left.list('items');
		expect(total).toBe(50);
		const counter = (await right.get('counters', 'c')) as Record<string, unknown>;
		expect(Object.keys(counter).filter((key) => key.startsWith('seen'))).toHaveLength(50);
	});

	it('P6-E7: a write that waits past the busy timeout for another connection fails as STORAGE_ERROR', async () => {
		const path = databasePath();
		const adapter = open(path, { busyTimeoutMs: 50 });
		await adapter.create('items', { id: 'a', value: 1 });
		const holder = new DatabaseSync(path);
		holder.exec('BEGIN IMMEDIATE');
		try {
			await expect(adapter.create('items', { id: 'b' })).rejects.toMatchObject({
				status: 500,
				code: 'STORAGE_ERROR',
			});
			// Reads go on under WAL while another connection writes.
			expect(await adapter.get('items', 'a')).toEqual({ id: 'a', value: 1 });
		} finally {
			holder.exec('ROLLBACK');
			holder.close();
		}
		await adapter.create('items', { id: 'b' });
		expect((await adapter.list('items')).total).toBe(2);
	});

	it('P6-E7: lists in ID order without a sort, and filters, sorts and paginates through queryRows', async () => {
		const adapter = open(databasePath());
		for (const id of ['c', 'a', 'b']) await adapter.create('items', { id, group: 'x', rank: id });
		await adapter.create('other', { id: 'z' });
		expect((await adapter.list('items')).data.map((row) => (row as { id: string }).id)).toEqual([
			'a',
			'b',
			'c',
		]);
		const page = await adapter.list('items', { group: 'x', sort: 'rank', order: 'desc', limit: 2 });
		expect(page).toEqual({
			data: [
				{ id: 'c', group: 'x', rank: 'c' },
				{ id: 'b', group: 'x', rank: 'b' },
			],
			total: 3,
		});
	});

	it('refuses a database another program created, and an empty path', async () => {
		const path = databasePath();
		const foreign = new DatabaseSync(path);
		foreign.exec('CREATE TABLE notes (text TEXT)');
		foreign.close();
		await expect(open(path).get('items', 'a')).rejects.toMatchObject({ code: 'STORAGE_ERROR' });
		// A refused file is left as it was found: never switched to WAL.
		const after = new DatabaseSync(path);
		expect(after.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' });
		after.close();
		const versioned = databasePath();
		const other = new DatabaseSync(versioned);
		other.exec('PRAGMA user_version = 7');
		other.close();
		await expect(open(versioned).health()).rejects.toMatchObject({ code: 'STORAGE_ERROR' });
		expect(() => new SqliteAdapter({ path: '' })).toThrow(DataAdapterError);
		for (const busyTimeoutMs of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
			expect(() => new SqliteAdapter({ path, busyTimeoutMs })).toThrow(DataAdapterError);
		}
	});

	it('reports STORAGE_UNAVAILABLE where node:sqlite is missing, as before Node.js 22.13', async () => {
		const spy = vi.spyOn(process, 'getBuiltinModule').mockReturnValue(undefined as never);
		try {
			await expect(open(databasePath()).get('items', 'a')).rejects.toMatchObject({
				status: 503,
				code: 'STORAGE_UNAVAILABLE',
			});
		} finally {
			spy.mockRestore();
		}
	});

	it('fails to open a path it cannot create as STORAGE_ERROR', async () => {
		const directory = databasePath();
		writeFileSync(directory, '');
		await expect(open(join(directory, 'inside.sqlite')).get('items', 'a')).rejects.toMatchObject({
			code: 'STORAGE_ERROR',
		});
	});

	/**
	 * Another connection, on a worker thread, that has just created the schema and not yet switched
	 * to WAL, holds a write lock for `holdMs`. Resolves once the lock is held, with a promise of its release.
	 */
	async function holdWriteLock(path: string, holdMs: number): Promise<{ released: Promise<void> }> {
		const created = new DatabaseSync(path);
		created.exec(
			'CREATE TABLE records (tbl TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (tbl, id)) WITHOUT ROWID; PRAGMA user_version = 1'
		);
		created.close();
		const script = `const { DatabaseSync } = require('node:sqlite');
const { parentPort, workerData } = require('node:worker_threads');
const db = new DatabaseSync(workerData.path);
db.exec('BEGIN IMMEDIATE');
parentPort.postMessage('held');
setTimeout(() => { db.exec('COMMIT'); db.close(); }, workerData.holdMs);`;
		const worker = new Worker(script, { eval: true, workerData: { path, holdMs } });
		const released = new Promise<void>((resolve) => worker.once('exit', () => resolve()));
		await new Promise<void>((resolve, reject) => {
			worker.once('message', () => resolve());
			worker.once('error', reject);
		});
		return { released };
	}

	// #2250: SQLite refuses the switch to WAL at once, past its busy handler, while another
	// connection holds a write lock, so two processes opening one new file failed as locked.
	it("waits for another connection's write lock to switch a new file to WAL", async () => {
		const path = databasePath();
		const { released } = await holdWriteLock(path, 300);
		try {
			const adapter = open(path, { busyTimeoutMs: 5000 });
			await expect(adapter.health()).resolves.toMatchObject({ status: 'ok' });
			const probe = new DatabaseSync(path);
			try {
				expect(probe.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
			} finally {
				probe.close();
			}
		} finally {
			await released;
		}
	});

	it('fails the switch to WAL as STORAGE_ERROR once the busy timeout passes', async () => {
		const path = databasePath();
		const { released } = await holdWriteLock(path, 1000);
		try {
			const adapter = open(path, { busyTimeoutMs: 50 });
			const started = performance.now();
			await expect(adapter.health()).rejects.toMatchObject({ code: 'STORAGE_ERROR' });
			// It waited out the timeout, not the lock: the retry is bounded.
			const waited = performance.now() - started;
			expect(waited).toBeGreaterThanOrEqual(45);
			expect(waited).toBeLessThan(800);
		} finally {
			await released;
		}
	});

	it('creates the table once when two adapters open a new file at the same time', async () => {
		const path = databasePath();
		const [left, right] = [open(path), open(path)];
		await Promise.all([left.create('items', { id: 'a' }), right.create('items', { id: 'b' })]);
		expect((await left.list('items')).total).toBe(2);
	});

	it('ignores blank limit in a legacy batch GET path', async () => {
		const adapter = open(databasePath());
		await adapter.create('items', { id: 'a', v: 1 });
		const result = await adapter.batch([{ method: 'GET', path: '/items?limit=' }]);
		expect(result.results).toEqual([
			{ status: 200, data: { data: [{ id: 'a', v: 1 }], total: 1 } },
		]);
	});
});

/** A file as the Loam desktop keeps it (phase 6's 10.5): SqliteAdapter's schema, plus two tables of its own. */
async function desktopFile(): Promise<string> {
	const path = databasePath();
	const owner = open(path);
	await owner.create('items', { id: 'a', value: 1 });
	await owner.create('items', { id: 'b', value: 2 });
	await owner.update('settings', 'theme', { value: 'dark' });
	owner.close();
	const extra = new DatabaseSync(path);
	extra.exec(
		'CREATE TABLE journal (seq INTEGER PRIMARY KEY, entry TEXT NOT NULL); CREATE TABLE desktop_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID'
	);
	extra.prepare('INSERT INTO desktop_meta VALUES (?, ?)').run('store_state', '"ready"');
	extra.close();
	return path;
}

function openReadOnly(path: string): SqliteAdapter {
	const adapter = new SqliteAdapter({ path, readOnly: true });
	adapters.push(adapter);
	return adapter;
}

const digest = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

describe('P6-E7: SqliteAdapter with readOnly (step 11c)', () => {
	it("P6-E7: readOnly reads a file with the desktop's extra tables, a batch of GETs included", async () => {
		const reader = openReadOnly(await desktopFile());
		expect(reader.readOnly).toBe(true);
		expect(await reader.get('items', 'a')).toEqual({ id: 'a', value: 1 });
		expect(await reader.get('items', 'missing')).toBeNull();
		expect(await reader.list('items', { sort: 'value', order: 'desc' })).toEqual({
			data: [
				{ id: 'b', value: 2 },
				{ id: 'a', value: 1 },
			],
			total: 2,
		});
		// Only records' tables count; the desktop's own two are ignored.
		expect(await reader.health()).toMatchObject({ status: 'ok', version: 1, tables: 2 });
		expect(
			await reader.batch([
				{ method: 'GET', path: '/items/a' },
				{ method: 'GET', path: '/settings' },
				{ method: 'GET', path: '/items/missing' },
			])
		).toEqual({
			results: [
				{ status: 200, data: { id: 'a', value: 1 } },
				{ status: 200, data: { data: [{ id: 'theme', value: 'dark' }], total: 1 } },
				{ status: 404, data: null },
			],
			summary: { total: 3, success: 3, failed: 0 },
		});
	});

	it('P6-E7: readOnly answers every write STORAGE_ERROR and leaves the file’s bytes unchanged', async () => {
		const path = await desktopFile();
		const before = digest(path);
		const reader = openReadOnly(path);
		await reader.list('items');
		const writes: Array<[string, () => Promise<unknown>]> = [
			['create', () => reader.create('items', { id: 'c' })],
			['update', () => reader.update('items', 'a', { value: 9 })],
			['upsert', () => reader.update('settings', 'font', { value: 'mono' })],
			['remove', () => reader.remove('items', 'a')],
			[
				'batch of writes',
				() => reader.batch([{ method: 'POST', path: '/items', body: { id: 'c' } }]),
			],
			[
				'batch with one write',
				() =>
					reader.batch([
						{ method: 'GET', path: '/items/a' },
						{ method: 'DELETE', path: '/items/a' },
					]),
			],
			// Refused before its arguments are read: a write is a write, valid or not.
			['invalid create', () => reader.create('', { id: 'c' })],
		];
		// Refused by the adapter itself, before SQLite is asked: its own message says so.
		for (const [name, write] of writes) {
			await expect(write(), name).rejects.toMatchObject({
				status: 500,
				code: 'STORAGE_ERROR',
				message: expect.stringContaining('read-only'),
			});
		}
		expect(await reader.list('items')).toMatchObject({ total: 2 });
		reader.close();
		expect(digest(path)).toBe(before);
		// Nor did it change the file's settings: still WAL, as the owner left it.
		const probe = new DatabaseSync(path, { readOnly: true });
		try {
			expect(probe.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
		} finally {
			probe.close();
		}
	});

	it('P6-E7: readOnly leaves a file in the rollback journal there, its bytes unchanged', async () => {
		// The owner never switched this one to WAL: a read-only adapter must not either.
		const path = databasePath();
		const owner = new DatabaseSync(path);
		owner.exec(
			'CREATE TABLE records (tbl TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (tbl, id)) WITHOUT ROWID; PRAGMA user_version = 1'
		);
		owner.prepare('INSERT INTO records VALUES (?, ?, ?)').run('items', 'a', '{"id":"a"}');
		owner.close();
		const before = digest(path);
		const reader = openReadOnly(path);
		expect(await reader.list('items')).toEqual({ data: [{ id: 'a' }], total: 1 });
		reader.close();
		expect(digest(path)).toBe(before);
		const probe = new DatabaseSync(path, { readOnly: true });
		try {
			expect(probe.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' });
		} finally {
			probe.close();
		}
	});

	it('P6-E7: readOnly reads a live file while its owner writes, and sees each commit', async () => {
		const path = databasePath();
		const owner = open(path);
		await owner.create('items', { id: 'a' });
		const reader = openReadOnly(path);
		expect((await reader.list('items')).total).toBe(1);
		await owner.create('items', { id: 'b' });
		await owner.batch([{ method: 'POST', path: '/items', body: { id: 'c' } }]);
		expect((await reader.list('items')).total).toBe(3);
		await expect(reader.remove('items', 'a')).rejects.toMatchObject({ code: 'STORAGE_ERROR' });
		expect(await owner.get('items', 'a')).toEqual({ id: 'a' });
	});

	it('P6-E7: readOnly refuses a file whose user_version is not 1, and creates none', async () => {
		const missing = databasePath();
		await expect(openReadOnly(missing).get('items', 'a')).rejects.toMatchObject({
			code: 'STORAGE_ERROR',
		});
		expect(existsSync(missing)).toBe(false);

		const empty = databasePath();
		writeFileSync(empty, '');
		await expect(openReadOnly(empty).health()).rejects.toMatchObject({ code: 'STORAGE_ERROR' });
		expect(readFileSync(empty).byteLength).toBe(0);

		const versioned = databasePath();
		const other = new DatabaseSync(versioned);
		other.exec('CREATE TABLE records (x TEXT); PRAGMA user_version = 7');
		other.close();
		const before = digest(versioned);
		await expect(openReadOnly(versioned).list('records')).rejects.toMatchObject({
			code: 'STORAGE_ERROR',
		});
		expect(digest(versioned)).toBe(before);

		expect(() => new SqliteAdapter({ path: missing, readOnly: 'yes' as never })).toThrow(
			DataAdapterError
		);
	});

	it('uses constructor upsertTables instead of hardcoded defaults', async () => {
		const path = databasePath();
		const strict = new SqliteAdapter({ path, upsertTables: ['prefs'] });
		adapters.push(strict);

		expect(await strict.update('prefs', 'p1', { value: 1 })).toEqual({ id: 'p1', value: 1 });
		await expect(strict.update('settings', 'theme', { value: 'dark' })).rejects.toMatchObject({
			status: 404,
			code: 'NOT_FOUND',
		});
	});

	it('pushes filter, sort, limit and offset to SQLite expression indexes with queryRows parity', async () => {
		const path = databasePath();
		const adapter = new SqliteAdapter({
			path,
			indexes: {
				documents: [['workspace', 'status', 'updatedAt'], 'active'],
			},
		});
		adapters.push(adapter);

		const seedRows = [
			{
				id: 'd1',
				workspace: 'w1',
				status: 'active',
				title: 'banana',
				updatedAt: 100,
				active: true,
				count: 1,
			},
			{
				id: 'd2',
				workspace: 'w1',
				status: 'active',
				title: 'apple',
				updatedAt: 300,
				active: false,
				count: 2,
			},
			{
				id: 'd3',
				workspace: 'w1',
				status: 'active',
				title: 'Cherry',
				updatedAt: 200,
				active: 'true',
				count: '1',
			},
			{
				id: 'd4',
				workspace: 'w1',
				status: 'archived',
				title: 'date',
				updatedAt: 400,
				active: true,
				count: 1,
			},
		];
		await adapter.batchTyped(
			seedRows.map((data) => ({ op: 'create' as const, table: 'documents', data }))
		);

		const cases = [
			{
				workspace: 'w1',
				status: 'active',
				sort: 'updatedAt',
				order: 'desc' as const,
				limit: 2,
				offset: 1,
			},
			{ active: true },
			{ active: 'true' },
			{ count: 1 },
			{ count: '1' },
			{ workspace: 'w1', status: 'active', sort: 'title' },
			{ workspace: 'w1', status: 'active', sort: 'title', order: 'desc' as const, limit: 2 },
		];
		for (const params of cases) {
			const expected = queryRows(seedRows, params);
			expect(await adapter.list('documents', params), JSON.stringify(params)).toEqual({
				data: expected.rows,
				total: expected.total,
			});
		}

		// Fallback path via `runBatch` on an adapter exposing only `batch()` handles list params and invalid ops.
		const legacyOnly = {
			get: adapter.get.bind(adapter),
			list: adapter.list.bind(adapter),
			create: adapter.create.bind(adapter),
			update: adapter.update.bind(adapter),
			remove: adapter.remove.bind(adapter),
			batch: adapter.batch.bind(adapter),
			health: adapter.health.bind(adapter),
		};
		const listed = await runBatch(legacyOnly, [
			{ op: 'list', table: 'documents', params: { workspace: 'w1', status: 'archived' } },
		]);
		expect(listed.results[0]).toEqual({ status: 200, data: { data: [seedRows[3]], total: 1 } });
		const invalid = await runBatch(legacyOnly, [{ op: 'get', table: '..', id: 'd1' }]);
		expect(invalid.summary).toEqual({ total: 1, success: 0, failed: 1 });
		expect(invalid.results[0]?.status).toBe(400);

		// Verify SQLite uses the covering expression index for count(*) and the index for pageSql.
		const own = (adapter as unknown as { database: DatabaseSync }).database;
		const where = `tbl = ? AND (json_extract(value, '$."workspace"') = ? AND typeof(json_extract(value, '$."workspace"')) = 'text') AND (json_extract(value, '$."status"') = ? AND typeof(json_extract(value, '$."status"')) = 'text')`;
		const countPlan = own
			.prepare(`EXPLAIN QUERY PLAN SELECT count(*) AS total FROM records WHERE ${where}`)
			.all('documents', 'w1', 'active') as Array<{ detail: string }>;
		expect(countPlan.some((row) => row.detail.includes('USING COVERING INDEX idx_localdb_'))).toBe(
			true
		);
		const pagePlan = own
			.prepare(
				`EXPLAIN QUERY PLAN SELECT value FROM records WHERE ${where} ORDER BY json_extract(value, '$."updatedAt"') DESC, id ASC LIMIT ? OFFSET ?`
			)
			.all('documents', 'w1', 'active', 2, 1) as Array<{ detail: string }>;
		expect(pagePlan.some((row) => row.detail.includes('USING INDEX idx_localdb_'))).toBe(true);
	});
});
