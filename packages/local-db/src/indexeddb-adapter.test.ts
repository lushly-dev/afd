/**
 * IndexedDbAdapter beyond the shared contract (`adapter-contract.test.ts`): persistence, the
 * database it owns, connection handling and storage failures. Runs over fake-indexeddb.
 */

import { IDBFactory, IDBIndex, IDBKeyRange, IDBObjectStore, IDBTransaction } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { DataAdapterError } from './adapter-support.js';
import { createIndexedDbAdapter, IndexedDbAdapter } from './indexeddb-adapter.js';

function openRaw(factory: IDBFactory, name: string, version?: number): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = factory.open(name, version);
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

/** An adapter over its own schema plus a unique index on `row.value`, so a put can fail as an event. */
async function constrainedAdapter(): Promise<IndexedDbAdapter> {
	const factory = new IDBFactory();
	await new Promise<void>((resolve, reject) => {
		const request = factory.open('constrained', 1);
		request.onupgradeneeded = () => {
			const store = request.result.createObjectStore('records', { keyPath: ['table', 'id'] });
			store.createIndex('table', 'table');
			store.createIndex('unique-value', 'row.value', { unique: true });
		};
		request.onsuccess = () => {
			request.result.close();
			resolve();
		};
		request.onerror = () => reject(request.error);
	});
	return new IndexedDbAdapter({ name: 'constrained', indexedDB: factory });
}

describe('IndexedDbAdapter', () => {
	it('keeps records across adapters and connections on the same database', async () => {
		const factory = new IDBFactory();
		const first = new IndexedDbAdapter({ name: 'app', indexedDB: factory });
		await first.create('users', { id: 'u1', name: 'Alice' });
		await first.close();

		const second = createIndexedDbAdapter({ name: 'app', indexedDB: factory });
		expect(await second.get('users', 'u1')).toEqual({ id: 'u1', name: 'Alice' });
		expect(await first.get('users', 'u1')).toEqual({ id: 'u1', name: 'Alice' });
		expect(await new IndexedDbAdapter({ name: 'other', indexedDB: factory }).list('users')).toEqual(
			{ data: [], total: 0 }
		);
	});

	it('creates one records store keyed by [table, id] with a table index', async () => {
		const factory = new IDBFactory();
		const adapter = new IndexedDbAdapter({ name: 'schema', indexedDB: factory });
		await adapter.health();
		await adapter.close();

		const db = await openRaw(factory, 'schema');
		const store = db.transaction('records').objectStore('records');
		expect(Array.from(db.objectStoreNames)).toEqual(['records']);
		expect(store.keyPath).toEqual(['table', 'id']);
		expect(store.index('table').keyPath).toBe('table');
		expect(db.version).toBe(1);
		db.close();
	});

	it('lists records in ID order without a sort, and generates IDs', async () => {
		const adapter = new IndexedDbAdapter({ name: 'order', indexedDB: new IDBFactory() });
		await adapter.create('items', { id: 'b' });
		await adapter.create('items', { id: 'a' });
		const generated = await adapter.create<{ id: string; value: number }>('items', { value: 1 });
		await adapter.create('items', { name: 'named' });

		expect(generated.id).toMatch(/^[0-9a-f-]{36}$/);
		const ids = (await adapter.list<{ id: string }>('items')).data.map((row) => row.id);
		expect(ids).toEqual([...ids].sort());
		expect(ids).toEqual(expect.arrayContaining(['a', 'b', 'named', generated.id]));
		expect(await adapter.health()).toEqual({ status: 'ok', version: 1, tables: 1, uptime: 0 });
	});

	it('serializes concurrent writes so none is lost', async () => {
		const adapter = new IndexedDbAdapter({ name: 'concurrent', indexedDB: new IDBFactory() });
		await adapter.update('settings', 'counter', { a: 0 });

		await Promise.all(
			Array.from({ length: 10 }, (_, index) =>
				adapter.update('settings', 'counter', { [`k${index}`]: index })
			)
		);

		const row = await adapter.get<Record<string, unknown>>('settings', 'counter');
		expect(Object.keys(row ?? {}).sort()).toEqual(
			['a', 'id', ...Array.from({ length: 10 }, (_, index) => `k${index}`)].sort()
		);
	});

	it('requests every blind write of a batch and commits before any IndexedDB event (#660)', async () => {
		// A page that unloads gets no more events, so a write that waits for one is lost on reload.
		const factory = new IDBFactory();
		const adapter = new IndexedDbAdapter({ name: 'unload', indexedDB: factory });
		await adapter.create('settings', { id: 'gone', value: 0 });
		const put = vi.spyOn(IDBObjectStore.prototype, 'put');
		const remove = vi.spyOn(IDBObjectStore.prototype, 'delete');
		const commit = vi.spyOn(IDBTransaction.prototype, 'commit');
		try {
			const done = adapter.batch([
				{ method: 'POST', path: '/settings', body: { id: 'a', value: 1 } },
				{ method: 'POST', path: '/settings', body: { id: 'b', value: 2 } },
				{ method: 'DELETE', path: '/settings/gone' },
			]);
			// Microtasks only: fake-indexeddb delivers its events as tasks, as a browser does.
			for (let turn = 0; turn < 20; turn++) await Promise.resolve();
			expect(put).toHaveBeenCalledTimes(2);
			expect(remove).toHaveBeenCalledTimes(1);
			expect(commit).toHaveBeenCalledTimes(1);
			expect((await done).summary).toEqual({ total: 3, success: 3, failed: 0 });
		} finally {
			vi.restoreAllMocks();
		}
		const reader = new IndexedDbAdapter({ name: 'unload', indexedDB: factory });
		expect(await reader.list('settings')).toEqual({
			data: [
				{ id: 'a', value: 1 },
				{ id: 'b', value: 2 },
			],
			total: 2,
		});
	});

	it('rolls a committed batch back when a write fails after it was requested, and resolves', async () => {
		// The second put fails with a ConstraintError event.
		const adapter = await constrainedAdapter();
		await adapter.create('settings', { id: 'kept', value: 0 });
		const commit = vi.spyOn(IDBTransaction.prototype, 'commit');
		let result: Awaited<ReturnType<IndexedDbAdapter['batch']>>;
		try {
			result = await adapter.batch([
				{ method: 'POST', path: '/settings', body: { id: 'a', value: 1 } },
				{ method: 'POST', path: '/settings', body: { id: 'b', value: 1 } },
				{ method: 'DELETE', path: '/settings/kept' },
			]);
			expect(commit).toHaveBeenCalledTimes(1);
		} finally {
			vi.restoreAllMocks();
		}
		expect(result.summary).toEqual({ total: 3, success: 0, failed: 3 });
		expect(result.results.map((entry) => entry.status)).toEqual([424, 500, 424]);
		expect(result.results[1]?.error).toMatch(/ConstraintError/);
		expect(await adapter.list('settings')).toEqual({ data: [{ id: 'kept', value: 0 }], total: 1 });
	});

	it("reports a blind write's failure, not the AbortError of a read waiting behind it", async () => {
		const adapter = await constrainedAdapter();
		await adapter.create('settings', { id: 'kept', value: 0 });
		const result = await adapter.batch([
			{ method: 'POST', path: '/settings', body: { id: 'a', value: 1 } },
			{ method: 'POST', path: '/settings', body: { id: 'b', value: 1 } },
			{ method: 'PATCH', path: '/settings/kept', body: { value: 2 } },
		]);
		expect(result.summary).toEqual({ total: 3, success: 0, failed: 3 });
		expect(result.results.map((entry) => entry.status)).toEqual([424, 500, 424]);
		expect(result.results[1]?.error).toMatch(/ConstraintError/);
		expect(await adapter.list('settings')).toEqual({ data: [{ id: 'kept', value: 0 }], total: 1 });
	});

	it('keeps a batch of blind writes all or nothing when one is refused', async () => {
		const adapter = new IndexedDbAdapter({ name: 'blind-refused', indexedDB: new IDBFactory() });
		await adapter.create('settings', { id: 'kept', value: 0 });
		const result = await adapter.batch([
			{ method: 'POST', path: '/settings', body: { id: 'a', value: 1 } },
			{ method: 'DELETE', path: '/settings/kept' },
			{ method: 'POST', path: '/settings', body: { id: 'b' }, createOnly: 'yes' as never },
			{ method: 'POST', path: '/settings', body: { id: 'c' } },
		]);
		expect(result.summary).toEqual({ total: 4, success: 0, failed: 4 });
		expect(result.results[2]?.status).toBe(400);
		expect(await adapter.list('settings')).toEqual({ data: [{ id: 'kept', value: 0 }], total: 1 });
	});

	it('rolls back before any IndexedDB event when an operation after blind writes is refused', async () => {
		// On unload no event comes, so a rollback that waits for the earlier writes' events never runs.
		const adapter = new IndexedDbAdapter({ name: 'refused-at-once', indexedDB: new IDBFactory() });
		await adapter.create('settings', { id: 'kept', value: 0 });
		const abort = vi.spyOn(IDBTransaction.prototype, 'abort');
		let result: Awaited<ReturnType<IndexedDbAdapter['batch']>>;
		try {
			const done = adapter.batch([
				{ method: 'POST', path: '/settings', body: { id: 'a', value: 1 } },
				{ method: 'DELETE', path: '/settings/kept' },
				{ method: 'POST', path: '/settings', body: { id: 'b' }, createOnly: 'yes' as never },
			]);
			for (let turn = 0; turn < 20; turn++) await Promise.resolve();
			expect(abort).toHaveBeenCalled();
			result = await done;
		} finally {
			vi.restoreAllMocks();
		}
		// The refusal is reported, not the earlier writes' errors from the rollback.
		expect(result.results.map((entry) => entry.status)).toEqual([424, 424, 400]);
		expect(await adapter.list('settings')).toEqual({ data: [{ id: 'kept', value: 0 }], total: 1 });
	});

	it('rejects batch operations that are not objects or have a malformed path', async () => {
		const adapter = new IndexedDbAdapter({ name: 'batch', indexedDB: new IDBFactory() });

		const notObject = await adapter.batch([null as never]);
		expect(notObject.results[0]).toMatchObject({ status: 400 });
		const malformed = await adapter.batch([{ method: 'GET', path: '/users/%E0%A4%A' }]);
		expect(malformed.results[0]).toMatchObject({ status: 400 });
		const noId = await adapter.batch([{ method: 'DELETE', path: '/users' }]);
		expect(noId.results[0]).toMatchObject({ status: 400 });
		const listed = await adapter.batch([
			{ method: 'PUT', path: '/users/a%2Fb', body: { name: 'slash' } },
			{ method: 'GET', path: '/users' },
		]);
		expect(listed.results[1]?.data).toEqual({ data: [{ id: 'a/b', name: 'slash' }], total: 1 });
	});

	it('closes when another connection upgrades the database, then reopens', async () => {
		const factory = new IDBFactory();
		const adapter = new IndexedDbAdapter({ name: 'shared', indexedDB: factory });
		await adapter.create('users', { id: 'u1' });

		// destroy() from a second adapter deletes the database; the first one lets it.
		await new IndexedDbAdapter({ name: 'shared', indexedDB: factory }).destroy();

		expect(await adapter.get('users', 'u1')).toBeNull();
		await adapter.create('users', { id: 'u2' });
		expect((await adapter.list('users')).total).toBe(1);
	});

	it('refuses a database another program created', async () => {
		const factory = new IDBFactory();
		(await openRaw(factory, 'foreign', 1)).close();
		const adapter = new IndexedDbAdapter({ name: 'foreign', indexedDB: factory });

		await expect(adapter.list('users')).rejects.toMatchObject({
			status: 500,
			code: 'STORAGE_ERROR',
			message: expect.stringContaining('not created by IndexedDbAdapter'),
		});
		// A failed open is retried, and fails the same way.
		await expect(adapter.health()).rejects.toMatchObject({ code: 'STORAGE_ERROR' });
	});

	it('reports a failed open as STORAGE_ERROR', async () => {
		const factory = new IDBFactory();
		(await openRaw(factory, 'newer', 5)).close();
		const adapter = new IndexedDbAdapter({ name: 'newer', indexedDB: factory });

		await expect(adapter.get('users', 'u1')).rejects.toMatchObject({
			status: 500,
			code: 'STORAGE_ERROR',
			message: expect.stringContaining('VersionError'),
		});
	});

	it('rejects with STORAGE_UNAVAILABLE when there is no IndexedDB', async () => {
		expect(globalThis.indexedDB).toBeUndefined();
		const adapter = new IndexedDbAdapter({ name: 'nowhere' });

		await expect(adapter.list('users')).rejects.toBeInstanceOf(DataAdapterError);
		await expect(adapter.list('users')).rejects.toMatchObject({
			status: 503,
			code: 'STORAGE_UNAVAILABLE',
		});
		await expect(adapter.close()).resolves.toBeUndefined();
	});

	it('reports an open that throws, as in an opaque origin, as STORAGE_ERROR', async () => {
		const factory = {
			open: () => {
				throw new DOMException('opaque origin', 'SecurityError');
			},
		} as unknown as IDBFactory;
		const adapter = new IndexedDbAdapter({ name: 'opaque', indexedDB: factory });

		await expect(adapter.get('users', 'u1')).rejects.toMatchObject({
			status: 500,
			code: 'STORAGE_ERROR',
			message: expect.stringContaining('SecurityError'),
		});
	});

	it('requests and commits overlapping blind-write batches synchronously in call order once open (#3403)', async () => {
		const factory = new IDBFactory();
		const adapter = new IndexedDbAdapter({ name: 'ordered-overlap', indexedDB: factory });
		expect(adapter.orderedWrites).toBe(true);
		await adapter.create('settings', { id: 'a', value: 0 });
		const put = vi.spyOn(IDBObjectStore.prototype, 'put');
		const commit = vi.spyOn(IDBTransaction.prototype, 'commit');
		try {
			const first = adapter.batch([
				{ method: 'POST', path: '/settings', body: { id: 'a', value: 1 } },
			]);
			const second = adapter.batch([
				{ method: 'POST', path: '/settings', body: { id: 'a', value: 2 } },
			]);
			// Synchronously before any microtask or IndexedDB event.
			expect(put).toHaveBeenCalledTimes(2);
			expect(commit).toHaveBeenCalledTimes(2);
			expect((await first).summary.failed).toBe(0);
			expect((await second).summary.failed).toBe(0);
		} finally {
			vi.restoreAllMocks();
		}
		expect(await adapter.get('settings', 'a')).toEqual({ id: 'a', value: 2 });
	});

	it('needs a database name', () => {
		expect(() => new IndexedDbAdapter({ name: '' })).toThrow(DataAdapterError);
		expect(() => new IndexedDbAdapter(undefined as never)).toThrow(/nonempty database name/);
	});

	it('uses constructor upsertTables instead of hardcoded defaults', async () => {
		const adapter = new IndexedDbAdapter({
			name: 'upsert-custom',
			indexedDB: new IDBFactory(),
			upsertTables: ['prefs'],
		});

		expect(await adapter.update('prefs', 'p1', { value: 1 })).toEqual({ id: 'p1', value: 1 });
		await expect(adapter.update('settings', 'theme', { value: 'dark' })).rejects.toMatchObject({
			status: 404,
			code: 'NOT_FOUND',
		});
	});

	it('pushes filter, sort and limit to IndexedDB compound indexes without scanning the table', async () => {
		const factory = new IDBFactory();
		const adapter = new IndexedDbAdapter({
			name: 'indexed-queries',
			indexedDB: factory,
			keyRange: IDBKeyRange,
			indexes: {
				documents: [
					['workspace', 'status', 'updatedAt'],
					['workspace', 'status'],
				],
			},
		});

		await adapter.batchTyped([
			{
				op: 'create',
				table: 'documents',
				data: { id: 'd1', workspace: 'w1', status: 'active', updatedAt: 100 },
			},
			{
				op: 'create',
				table: 'documents',
				data: { id: 'd2', workspace: 'w1', status: 'active', updatedAt: 300 },
			},
			{
				op: 'create',
				table: 'documents',
				data: { id: 'd3', workspace: 'w1', status: 'active', updatedAt: 200 },
			},
			{
				op: 'create',
				table: 'documents',
				data: { id: 'd4', workspace: 'w1', status: 'archived', updatedAt: 400 },
			},
		]);

		const getAllSpy = vi.spyOn(IDBIndex.prototype, 'getAll');
		try {
			const page = await adapter.list<{ id: string }>('documents', {
				workspace: 'w1',
				status: 'active',
				sort: 'updatedAt',
				order: 'desc',
				limit: 2,
				offset: 1,
			});
			expect(page.total).toBe(3);
			expect(page.data.map((r) => r.id)).toEqual(['d3', 'd1']);
			expect(getAllSpy).not.toHaveBeenCalled();
		} finally {
			vi.restoreAllMocks();
		}
	});

	it('never drops rows missing trailing compound-index fields, and ignores order without sort', async () => {
		const adapter = new IndexedDbAdapter({
			name: 'partial-compound',
			indexedDB: new IDBFactory(),
			keyRange: IDBKeyRange,
			indexes: {
				documents: [
					['workspace', 'status'],
					['workspace', 'status', 'updatedAt'],
				],
			},
		});

		await adapter.batchTyped([
			{
				op: 'create',
				table: 'documents',
				data: { id: 'a', workspace: 'w1', status: 'active', updatedAt: 100 },
			},
			{ op: 'create', table: 'documents', data: { id: 'b', workspace: 'w1', status: 'active' } },
			{
				op: 'create',
				table: 'documents',
				data: { id: 'c', workspace: 'w1', status: 'active', updatedAt: null },
			},
			{ op: 'create', table: 'documents', data: { id: 'd', workspace: 'w1' } },
		]);

		expect(
			(await adapter.list<{ id: string }>('documents', { workspace: 'w1' })).data.map((r) => r.id)
		).toEqual(['a', 'b', 'c', 'd']);
		expect(
			(
				await adapter.list<{ id: string }>('documents', { workspace: 'w1', status: 'active' })
			).data.map((r) => r.id)
		).toEqual(['a', 'b', 'c']);
		expect(
			(
				await adapter.list<{ id: string }>('documents', {
					workspace: 'w1',
					status: 'active',
					sort: 'updatedAt',
					order: 'desc',
				})
			).total
		).toBe(3);
		// `order: 'desc'` without `sort` does not reverse ID order.
		expect(
			(await adapter.list<{ id: string }>('documents', { order: 'desc' })).data.map((r) => r.id)
		).toEqual(['a', 'b', 'c', 'd']);
	});

	it('refuses a foreign database even with version > 1, validates index fields, and supports version upgrades', async () => {
		const factory = new IDBFactory();
		await new Promise<void>((resolve, reject) => {
			const req = factory.open('foreign-v1', 1);
			req.onupgradeneeded = () => {
				req.result.createObjectStore('other');
			};
			req.onsuccess = () => {
				req.result.close();
				resolve();
			};
			req.onerror = () => reject(req.error);
		});

		const foreign = new IndexedDbAdapter({ name: 'foreign-v1', indexedDB: factory, version: 2 });
		await expect(foreign.list('items')).rejects.toMatchObject({
			status: 500,
			code: 'STORAGE_ERROR',
		});
		const check = await openRaw(factory, 'foreign-v1');
		expect(check.version).toBe(1);
		expect(Array.from(check.objectStoreNames)).toEqual(['other']);
		check.close();

		expect(() => new IndexedDbAdapter({ name: 'bad-index', indexes: ['foo-bar'] })).toThrow(
			expect.objectContaining({ status: 400, code: 'INVALID_NAME' })
		);

		// Schema version upgrade adds new indexes to an existing database.
		const v1 = new IndexedDbAdapter({ name: 'upgrade-db', indexedDB: factory, version: 1 });
		await v1.create('items', { id: 'i1', category: 'books' });
		await v1.close();
		const v2 = new IndexedDbAdapter({
			name: 'upgrade-db',
			indexedDB: factory,
			version: 2,
			indexes: ['category'],
		});
		expect(await v2.list('items', { category: 'books' })).toEqual({
			data: [{ id: 'i1', category: 'books' }],
			total: 1,
		});
		await v2.close();
	});

	it('commits typed blind-write batches synchronously before any IndexedDB event (#660)', async () => {
		const factory = new IDBFactory();
		const adapter = new IndexedDbAdapter({ name: 'typed-unload', indexedDB: factory });
		await adapter.create('settings', { id: 'gone', value: 0 });
		const put = vi.spyOn(IDBObjectStore.prototype, 'put');
		const remove = vi.spyOn(IDBObjectStore.prototype, 'delete');
		const commit = vi.spyOn(IDBTransaction.prototype, 'commit');
		try {
			const done = adapter.batchTyped([
				{ op: 'create', table: 'settings', data: { id: 'a', value: 1 } },
				{ op: 'remove', table: 'settings', id: 'gone' },
			]);
			for (let turn = 0; turn < 20; turn++) await Promise.resolve();
			expect(put).toHaveBeenCalledTimes(1);
			expect(remove).toHaveBeenCalledTimes(1);
			expect(commit).toHaveBeenCalledTimes(1);
			expect((await done).summary).toEqual({ total: 2, success: 2, failed: 0 });
		} finally {
			vi.restoreAllMocks();
		}
	});
});
