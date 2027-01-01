/**
 * Writing a tree as token files with no command registry or AFD envelope: what the files hold,
 * what a file cannot carry, and a bound caller kept to its branch.
 */
import { describe, expect, it } from 'vitest';
import { resolveBoundSubtree } from '../analysis/scope.js';
import { createMemoryDatabase } from '../db/memory.js';
import { type MutationStamp, addToken, overrideToken, subtractToken } from '../token-mutations.js';
import { NodeSchema } from '../types/node.js';
import { fileNames, nodeIdFromFileName } from './names.js';
import { exportTokenTree } from './tree-export.js';

const NOW = '2026-10-29T00:00:00.000Z';

function stamp(): MutationStamp {
	let ids = 0;
	return { id: () => `id-${++ids}`, now: () => NOW, actor: 'export-test' };
}

/** base (color.surface), product-a (overrides it, adds color.brand) and product-b, a sibling */
async function tree() {
	const db = createMemoryDatabase();
	for (const [id, parentId, includes] of [
		['base', null, []],
		['product-a', 'base', ['product-b']],
		['product-b', 'base', []],
	] as const) {
		await db.createNode(
			NodeSchema.parse({
				id,
				name: id,
				parentId,
				includes,
				type: parentId ? 'product' : 'root',
				createdAt: NOW,
				updatedAt: NOW,
			}),
		);
	}
	const s = stamp();
	await addToken(
		{ db },
		{ nodeId: 'base', tokenId: 'color.surface', value: '#ffffff', metadata: { type: 'color' } },
		s,
	);
	await overrideToken(
		{ db },
		{ nodeId: 'product-a', tokenId: 'color.surface', value: '#000000' },
		s,
	);
	await addToken({ db }, { nodeId: 'product-a', tokenId: 'color.brand', value: '#ff0000' }, s);
	return db;
}

async function refused(run: Promise<unknown>): Promise<{ code?: string; message?: string }> {
	const error = await run.then(
		() => null,
		(thrown: unknown) => thrown,
	);
	expect(error).toBeInstanceOf(Error);
	return error as { code?: string; message?: string };
}

describe('violet-core tree export', () => {
	it('reports node descriptions that token files cannot carry', async () => {
		const db = await tree();
		await db.updateNode('base', { description: 'Base tokens' });
		const { dropped } = await exportTokenTree({ db }, {});
		expect(dropped).toEqual([{ node: 'base', fields: ['description'] }]);
	});

	it("writes one file per node with only that node's own tokens", async () => {
		const db = await tree();
		const { files, dropped } = await exportTokenTree({ db }, {});
		expect(files.map((f) => [f.name, f.node])).toEqual([
			['base.tokens.json', 'base'],
			['product-a.tokens.json', 'product-a'],
			['product-b.tokens.json', 'product-b'],
		]);
		const a = JSON.parse(files[1]?.content ?? '');
		expect(a.color).toEqual({ brand: { $value: '#ff0000' }, surface: { $value: '#000000' } });
		expect(a.$extensions['dev.lushly.violet']).toMatchObject({
			parent: 'base',
			type: 'product',
			includes: ['product-b'],
		});
		expect(files[1]?.content.endsWith('\n')).toBe(true);
		// A node that only inherits a token writes none
		const b = JSON.parse(files[2]?.content ?? '');
		expect(Object.keys(b)).toEqual(['$extensions']);
		expect(dropped).toEqual([]);
	});

	it('refuses a tree holding a stored constraint a tree import would not read', async () => {
		const db = await tree();
		await db.setConstraints('product-b', [
			{
				id: 'hex',
				name: 'hex',
				config: { type: 'pattern', pattern: '^#' },
				applyTo: 'color.*',
				severity: 'error',
				enabled: true,
				disabledReason: 'not used',
			},
		] as never);
		expect(await refused(exportTokenTree({ db }, {}))).toMatchObject({
			code: 'VALIDATION_ERROR',
			message:
				'1 stored constraint(s) cannot be written as files violet-import-tree would read: product-b: disabledReason is set on enabled constraint(s): hex',
		});
	});

	it('refuses a tree holding an operation a file cannot carry', async () => {
		const db = await tree();
		await subtractToken({ db }, { nodeId: 'product-b', tokenId: 'color.surface' }, stamp());
		expect(await refused(exportTokenTree({ db }, {}))).toMatchObject({
			code: 'OPERATION_NOT_ALLOWED',
			message:
				"1 operation(s) cannot be written as token files: product-b: a subtract of 'color.surface'",
		});
	});

	it('keeps a bound caller to its branch', async () => {
		const db = await tree();
		const bound = await resolveBoundSubtree(db, 'product-a');

		// Its own node by default, with an include outside its branch left out
		const { files, dropped } = await exportTokenTree({ db, bound }, {});
		expect(files.map((f) => f.node)).toEqual(['product-a']);
		expect(JSON.parse(files[0]?.content ?? '').$extensions['dev.lushly.violet']).not.toHaveProperty(
			'includes',
		);
		expect(dropped).toEqual([{ node: 'product-a', fields: ['includes (outside scope)'] }]);

		// A sibling, an ancestor and a missing node are refused alike
		for (const rootId of ['product-b', 'base', 'gone']) {
			expect(await refused(exportTokenTree({ db, bound }, { rootId }))).toMatchObject({
				code: 'NODE_NOT_FOUND',
				message: `Node '${rootId}' not found`,
			});
		}
		// A bound node that is gone, or no node at all, writes nothing rather than every tree
		for (const rootId of ['gone', '']) {
			const lost = await resolveBoundSubtree(db, rootId);
			expect(await refused(exportTokenTree({ db, bound: lost }, {}))).toMatchObject({
				code: 'NODE_NOT_FOUND',
			});
		}

		// Unbound, a missing root is refused the same way
		expect(await refused(exportTokenTree({ db }, { rootId: 'gone' }))).toMatchObject({
			code: 'NODE_NOT_FOUND',
			message: "Node 'gone' not found",
		});
	});

	it("tells a bound caller's inheritance cycle without naming a node", async () => {
		const db = await tree();
		// product-a and product-b include each other
		await db.updateNode('product-b', { includes: ['product-a'] });
		const bound = await resolveBoundSubtree(db, 'product-a');
		const error = await refused(exportTokenTree({ db, bound }, {}));
		expect(error).toMatchObject({
			code: 'CIRCULAR_REFERENCE',
			message: 'Circular token inheritance or copy dependency detected',
			retryable: false,
		});
		expect(error.message).not.toContain('product-b');
		// Unbound, the resolver's own error passes through
		const raw = await refused(exportTokenTree({ db }, {}));
		expect(raw).not.toHaveProperty('code');
	});

	it('names files from ids alone, and reads a node id back from a file name', () => {
		expect([...fileNames(['b', 'a/x', 'a_x']).entries()]).toEqual([
			['a/x', 'a_x.tokens.json'],
			['a_x', 'a_x-2.tokens.json'],
			['b', 'b.tokens.json'],
		]);
		expect(nodeIdFromFileName('themes/vintage-dark.tokens.json')).toBe('vintage-dark');
		expect(nodeIdFromFileName('themes\\base.json')).toBe('base');
	});
});
