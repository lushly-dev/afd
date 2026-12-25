import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { createIndexedDbAdapter } from './indexeddb-adapter.js';
import { createMemoryAdapter } from './memory-adapter.js';
import type { DataAdapter, IndexDefinition, QueryParams } from './types.js';

const ROWS = [{ id: 'Banana' }, { id: 'apple' }, { id: 'cherry' }];

/** The ids `adapter` lists for `params`, once it holds `rows`. */
async function ids(adapter: DataAdapter, rows: { id: string }[], params: QueryParams) {
	for (const row of rows) await adapter.create('fruit', row);
	return (await adapter.list<{ id: string }>('fruit', params)).data.map(({ id }) => id);
}

const indexedDb = (indexes: IndexDefinition[] = []) =>
	createIndexedDbAdapter({
		name: 'sort-order',
		indexedDB: new IDBFactory(),
		keyRange: IDBKeyRange,
		indexes,
	});

describe('IndexedDbAdapter list({ sort })', () => {
	it('sorts by another text field as MemoryAdapter does', async () => {
		const rows = ROWS.map(({ id }) => ({ id, name: id }));

		expect(await ids(indexedDb(), rows, { sort: 'name' })).toEqual(
			await ids(createMemoryAdapter(), rows, { sort: 'name' })
		);
	});

	it('sorts by id as MemoryAdapter does', async () => {
		expect(await ids(indexedDb(), ROWS, { sort: 'id' })).toEqual(
			await ids(createMemoryAdapter(), ROWS, { sort: 'id' })
		);
	});

	it('sorts filtered and paged records by id as MemoryAdapter does', async () => {
		const rows = ROWS.map(({ id }) => ({ id, kind: 'sweet' }));

		for (const params of [
			{ sort: 'id', order: 'desc' },
			{ sort: 'id', limit: 1, offset: 1 },
			{ sort: 'id', kind: 'sweet' },
			{ sort: 'id', kind: 'sweet', order: 'desc', limit: 2 },
		] as const) {
			expect(await ids(indexedDb(['kind']), rows, params)).toEqual(
				await ids(createMemoryAdapter(), rows, params)
			);
		}
	});

	it('keeps ties in id order on every page of an indexed descending sort', async () => {
		const rows = [1, 2, 2, 2, 3, 3, 4, 4].map((rank, at) => ({
			id: `r${at}`,
			kind: 'sweet',
			rank,
		}));
		const memory = createMemoryAdapter();
		const indexed = indexedDb(['rank', 'kind', ['kind', 'rank']]);
		for (const row of rows) {
			await memory.create('fruit', row);
			await indexed.create('fruit', row);
		}

		for (const filter of [{}, { kind: 'sweet' }]) {
			for (let offset = 0; offset <= rows.length; offset++) {
				for (const limit of [undefined, 0, 1, 2, 3, 4, 5, 6, 7, 8]) {
					const params: QueryParams = { ...filter, sort: 'rank', order: 'desc', offset, limit };
					expect(await indexed.list('fruit', params), JSON.stringify(params)).toEqual(
						await memory.list('fruit', params)
					);
				}
			}
		}
	});
});
