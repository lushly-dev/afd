import { describe, expect, it } from 'vitest';
import { createMemoryDatabase } from './db/memory.js';
import { resolveNodeTokenMap } from './engine/resolver.js';
import { type MutationStamp, addToken, subtractToken } from './token-mutations.js';
import { NodeSchema } from './types/node.js';

const NOW = '2026-10-29T00:00:00.000Z';

function stamp(): MutationStamp {
	let ids = 0;
	return { id: () => `id-${++ids}`, now: () => NOW, actor: 'readd-test' };
}

/** `base` with a child `product`. */
async function tree() {
	const db = createMemoryDatabase();
	for (const [id, parentId] of [
		['base', null],
		['product', 'base'],
	] as const) {
		await db.createNode(
			NodeSchema.parse({
				id,
				name: id,
				parentId,
				type: parentId ? 'theme' : 'root',
				createdAt: NOW,
				updatedAt: NOW,
			}),
		);
	}
	return db;
}

const value = async (db: Awaited<ReturnType<typeof tree>>, nodeId: string) =>
	(await resolveNodeTokenMap(db, nodeId)).get('color.brand')?.resolvedValue;

describe('adding a token that was removed', () => {
	it('adds it on another node after its first node removed it', async () => {
		const db = await tree();
		const marks = stamp();
		await addToken({ db }, { nodeId: 'base', tokenId: 'color.brand', value: '#111111' }, marks);
		await subtractToken({ db }, { nodeId: 'base', tokenId: 'color.brand' }, marks);

		await addToken({ db }, { nodeId: 'product', tokenId: 'color.brand', value: '#222222' }, marks);

		expect(await value(db, 'product')).toBe('#222222');
	});

	it('adds it again on the node that removed it', async () => {
		const db = await tree();
		const marks = stamp();
		await addToken({ db }, { nodeId: 'base', tokenId: 'color.brand', value: '#111111' }, marks);
		await subtractToken({ db }, { nodeId: 'base', tokenId: 'color.brand' }, marks);
		expect(await value(db, 'base')).toBeUndefined();

		await addToken({ db }, { nodeId: 'base', tokenId: 'color.brand', value: '#222222' }, marks);

		expect(await value(db, 'base')).toBe('#222222');
		await expect(
			addToken({ db }, { nodeId: 'base', tokenId: 'color.brand', value: '#333333' }, marks),
		).rejects.toMatchObject({ code: 'TOKEN_ALREADY_EXISTS' });
	});
});
