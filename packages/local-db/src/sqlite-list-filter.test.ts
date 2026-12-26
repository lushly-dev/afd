import { afterEach, describe, expect, it } from 'vitest';
import { createMemoryAdapter } from './memory-adapter.js';
import { createSqliteAdapter } from './sqlite-adapter.js';
import type { DataAdapter } from './types.js';

const sqlite = createSqliteAdapter({ path: ':memory:' });

/** The ids `adapter` lists for `{ tags: 'red' }` when one record holds `tags`. */
async function matching(adapter: DataAdapter, tags: unknown): Promise<string[]> {
	await adapter.create('notes', { id: 'n1', tags });
	const { data } = await adapter.list<{ id: string }>('notes', { tags: 'red' });
	return data.map(({ id }) => id);
}

describe('a list filter on a field that holds an array', () => {
	afterEach(() => sqlite.close());

	it('finds a record whose field is the text itself', async () => {
		expect(await matching(createMemoryAdapter(), 'red')).toEqual(['n1']);
		expect(await matching(sqlite, 'red')).toEqual(['n1']);
	});

	it('finds the same record in SqliteAdapter as in MemoryAdapter', async () => {
		expect(await matching(createMemoryAdapter(), ['red'])).toEqual(['n1']);
		expect(await matching(sqlite, ['red'])).toEqual(['n1']);
	});
});
