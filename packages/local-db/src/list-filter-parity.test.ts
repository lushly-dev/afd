import type { DatabaseSync } from 'node:sqlite';
import { IDBFactory, IDBIndex, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createIndexedDbAdapter } from './indexeddb-adapter.js';
import { createMemoryAdapter } from './memory-adapter.js';
import { createSqliteAdapter, type SqliteAdapter } from './sqlite-adapter.js';
import type { DataAdapter, IndexDefinition, QueryParams } from './types.js';

const VALUES = [
	'red',
	['red'],
	[['red']],
	['red', 'blue'],
	'red,blue',
	[['red'], 'blue'],
	['red', null],
	'red,',
	[],
	[null],
	'',
	[1],
	1,
	'1',
	[1.5, 1e21],
	[true],
	true,
	'true',
	[false, 'red'],
	['null'],
	null,
	['undefined'],
	undefined,
	{},
	{ red: 'red' },
	[{}],
	['red', {}],
	'[object Object]',
	'["red"]',
	'{}',
	'[red',
	'{red',
];

/** Every string form in `VALUES`, and forms that match nothing. */
const FILTERS = [...new Set([...VALUES.map(String), 'blue', '["red"', 'zebra'])];

const INDEXES: Record<string, IndexDefinition[]> = {
	none: [],
	'one field': ['tags'],
	'two single fields': ['tags', 'kind'],
	'tags first': [
		['tags', 'kind'],
		['tags', 'kind', 'rank'],
	],
	'tags last': [
		['kind', 'tags'],
		['kind', 'tags', 'rank'],
		['tags', 'rank'],
	],
};

const open: SqliteAdapter[] = [];
afterEach(() => {
	for (const adapter of open.splice(0)) adapter.close();
	vi.restoreAllMocks();
});

const backends: Record<string, (indexes: IndexDefinition[]) => DataAdapter> = {
	SqliteAdapter: (indexes) => {
		const adapter = createSqliteAdapter({ path: ':memory:', indexes: { notes: indexes } });
		open.push(adapter);
		return adapter;
	},
	IndexedDbAdapter: (indexes) =>
		createIndexedDbAdapter({
			name: 'list-filter',
			indexedDB: new IDBFactory(),
			keyRange: IDBKeyRange,
			indexes,
		}),
	'IndexedDbAdapter without IDBKeyRange': (indexes) =>
		createIndexedDbAdapter({ name: 'list-filter', indexedDB: new IDBFactory(), indexes }),
};

/** Notes holding each of `values`, with a kind that is text or an array of that text. */
async function fill(adapter: DataAdapter, values: readonly unknown[]): Promise<void> {
	const notes = values.flatMap((tags) => [
		{ tags, kind: 'a' },
		{ tags, kind: ['a'] },
		{ tags, kind: 'b' },
	]);
	await adapter.batch(
		notes.map((note, rank) => ({
			method: 'POST',
			path: '/notes',
			body: { id: `n${String(rank).padStart(3, '0')}`, rank, ...note },
		}))
	);
	// Another table's array says nothing about this one.
	await adapter.create('notes2', { id: 'other', tags: ['red'], kind: ['a'] });
}

describe.each(Object.keys(backends))('%s list filter', (backend) => {
	it.each(Object.keys(INDEXES))(
		'matches arrays and objects as MemoryAdapter does, indexes: %s',
		async (indexes) => {
			// One value alone too: among them all, an array another filter finds would hide a missed one.
			for (const values of [VALUES, ...VALUES.map((only) => [only])]) {
				const memory = createMemoryAdapter();
				await fill(memory, values);
				const adapter = backends[backend]?.(INDEXES[indexes] ?? []) as DataAdapter;
				await fill(adapter, values);

				for (const tags of values === VALUES ? FILTERS : values.map(String)) {
					const queries: QueryParams[] = [
						{ tags },
						{ tags, limit: 2, offset: 1 },
						{ tags, kind: 'a' },
						{ kind: 'a', tags, limit: 2 },
						{ tags, sort: 'rank', order: 'desc', limit: 2 },
						{ tags, kind: 'a', sort: 'rank', limit: 2 },
						{ tags, kind: 'a', sort: 'rank', order: 'desc' },
					];
					for (const query of queries) {
						expect(
							await adapter.list('notes', query),
							`${JSON.stringify(values)} ${JSON.stringify(query)}`
						).toEqual(await memory.list('notes', query));
					}
				}
			}
		}
	);
});

describe('a list filter on an indexed field that holds no array', () => {
	it('still reads only the index in IndexedDbAdapter', async () => {
		const adapter = backends.IndexedDbAdapter?.(['kind']) as DataAdapter;
		await adapter.create('notes', { id: 'n1', kind: 'a', tags: ['red'] });
		await adapter.create('notes', { id: 'n2', kind: 'b' });
		const getAll = vi.spyOn(IDBIndex.prototype, 'getAll');

		expect((await adapter.list('notes', { kind: 'a', limit: 1 })).total).toBe(1);
		expect(getAll).not.toHaveBeenCalled();
		expect((await adapter.list('notes', { kind: 'a' })).total).toBe(1);
		expect(getAll.mock.contexts.map((index) => (index as IDBIndex).name)).toEqual(['by:kind']);
	});

	it('still filters through any declared index in SqliteAdapter', async () => {
		const adapter = backends.SqliteAdapter?.(['kind', ['group', 'rank']]) as SqliteAdapter;
		await adapter.create('notes', { id: 'n1', kind: 'a', group: 'g', rank: 1, tags: ['red'] });
		await adapter.list('notes', { kind: 'a', group: 'g', sort: 'rank', limit: 1 });

		// The statements `list()` ran, not a copy of their SQL.
		const { database, queryCache } = adapter as unknown as {
			database: DatabaseSync;
			queryCache: Map<string, unknown>;
		};
		const page = [...queryCache.keys()].find((sql) => sql.includes('LIMIT')) as string;
		expect(page).not.toContain('localdb_string_form');
		const plan = database.prepare(`EXPLAIN QUERY PLAN ${page}`).all('notes', 'a', 'g', 1, 0);
		expect(JSON.stringify(plan)).toContain('USING INDEX idx_localdb_');
	});

	it('looks for arrays by index seeks alone in SqliteAdapter', async () => {
		const adapter = backends.SqliteAdapter?.([
			['rank', 'kind'],
			['group', 'done', 'kind'],
		]) as SqliteAdapter;
		await adapter.create('notes', { id: 'n1', kind: 'a', group: 'g', rank: 1, done: true });
		await adapter.list('notes', { rank: 1, kind: 'a' });
		await adapter.list('notes', { group: 'g', done: true, kind: 'a' });

		const { database, queryCache } = adapter as unknown as {
			database: DatabaseSync;
			queryCache: Map<string, unknown>;
		};
		const probes = [...queryCache.keys()].filter((sql) => sql.includes('EXISTS'));
		expect(probes.length).toBeGreaterThan(0);
		for (const probe of probes) {
			const bound = Array(probe.split('?').length - 1).fill('notes');
			const plan = database.prepare(`EXPLAIN QUERY PLAN ${probe}`).all(...bound);
			expect(JSON.stringify(plan), probe).toContain('USING INDEX idx_localdb_');
		}
	});
});

describe('an index that repeats a field', () => {
	const REPEATED_INDEXES: Record<string, IndexDefinition[]> = {
		'repeated filter field': [['kind', 'kind']],
		'repeated filter field with sort index': [
			['kind', 'kind'],
			['kind', 'kind', 'rank'],
		],
		'distinct filter index with repeated-prefix sort index': [
			['kind', 'status'],
			['kind', 'kind', 'rank'],
		],
	};

	const DATASETS: Record<string, readonly Record<string, unknown>[]> = {
		numeric: [
			{ id: 'i1', kind: 'a', status: 'open', rank: 30 },
			{ id: 'i2', kind: 'a', status: 'closed', rank: 10 },
			{ id: 'i3', kind: 'a', status: 'open', rank: 20 },
			{ id: 'i4', kind: 'b', status: 'open', rank: 5 },
		],
		mixed: [
			{ id: 'i1', kind: 'a', status: 'open', rank: 30 },
			{ id: 'i2', kind: 'a', status: 'closed', rank: 10 },
			{ id: 'i3', kind: 'a', status: 'open', rank: 20 },
			{ id: 'i4', kind: 'b', status: 'open', rank: 5 },
			{ id: 'i5', kind: 'a', status: 'open', rank: 'unranked' },
		],
	};

	const QUERIES: QueryParams[] = [
		{ kind: 'a', status: 'open' },
		{ kind: 'a', status: 'open', limit: 2 },
		{ kind: 'a', status: 'open', limit: 2, offset: 1 },
		{ kind: 'a', status: 'open', sort: 'rank' },
		{ kind: 'a', status: 'open', sort: 'rank', order: 'desc' },
		{ kind: 'a', status: 'open', sort: 'rank', limit: 2 },
		{ kind: 'a', status: 'open', sort: 'rank', order: 'desc', limit: 2 },
		{ kind: 'a', limit: 2 },
		{ kind: 'a', sort: 'rank', limit: 2 },
		{ kind: 'a', sort: 'rank', order: 'desc', limit: 2 },
	];

	async function expectMatchesMemory(
		makeAdapter: (name: string, indexes: IndexDefinition[]) => DataAdapter
	): Promise<void> {
		for (const [dataset, rows] of Object.entries(DATASETS)) {
			const memory = createMemoryAdapter();
			for (const item of rows) await memory.create('items', item);

			for (const [label, indexes] of Object.entries(REPEATED_INDEXES)) {
				const adapter = makeAdapter(`repeated-${dataset}-${label}`, indexes);
				for (const item of rows) await adapter.create('items', item);

				for (const query of QUERIES) {
					expect(
						await adapter.list('items', query),
						`${dataset} ${label} ${JSON.stringify(query)}`
					).toEqual(await memory.list('items', query));
				}
			}
		}
	}

	it('keeps all filters in IndexedDbAdapter when an index repeats a field', async () => {
		await expectMatchesMemory((name, indexes) =>
			createIndexedDbAdapter({
				name,
				indexedDB: new IDBFactory(),
				keyRange: IDBKeyRange,
				indexes: { items: indexes },
			})
		);
	});

	it('keeps all filters in SqliteAdapter when an index repeats a field', async () => {
		await expectMatchesMemory((_, indexes) => {
			const adapter = createSqliteAdapter({ path: ':memory:', indexes: { items: indexes } });
			open.push(adapter);
			return adapter;
		});
	});
});
