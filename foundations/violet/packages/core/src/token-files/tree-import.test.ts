/**
 * Building a tree from token files with no command registry or AFD envelope: the order nodes are
 * made in, a plan refused before anything is written, and a bound caller kept to its branch.
 */
import { describe, expect, it } from 'vitest';
import { NodeNotFoundError, resolveBoundSubtree } from '../analysis/scope.js';
import { createMemoryDatabase } from '../db/memory.js';
import { resolveNodeTokenMap } from '../engine/resolver.js';
import type { MutationStamp } from '../token-mutations.js';
import { NodeSchema } from '../types/node.js';
import { importTokenTree } from './tree-import.js';

const NOW = '2026-12-07T00:00:00.000Z';

function stamp(): MutationStamp & { drawn: string[] } {
	const drawn: string[] = [];
	let ids = 0;
	return {
		drawn,
		id: () => {
			drawn.push('id');
			return `id-${++ids}`;
		},
		now: () => {
			drawn.push('now');
			return NOW;
		},
		actor: 'import-test',
	};
}

function file(name: string, extension: Record<string, unknown>, tokens: Record<string, unknown>) {
	return {
		name,
		content: JSON.stringify({ $extensions: { 'dev.lushly.violet': extension }, ...tokens }),
	};
}

const constraint = {
	id: 'surface-colors',
	name: 'Surface colors',
	applyTo: 'color.surface',
	severity: 'error',
	enabled: true,
	config: { type: 'enum', values: ['#ffffff', '#111111'] },
};

/** base, and product-a under it */
async function stored() {
	const db = createMemoryDatabase();
	for (const [id, parentId] of [
		['base', null],
		['product-a', 'base'],
		['product-b', 'base'],
	] as const) {
		await db.createNode(
			NodeSchema.parse({ id, name: id, parentId, type: 'custom', createdAt: NOW, updatedAt: NOW }),
		);
	}
	return db;
}

async function refused(run: Promise<unknown>) {
	const error = await run.then(
		() => null,
		(thrown: unknown) => thrown,
	);
	expect(error).toBeInstanceOf(Error);
	return error as Error & { code?: string; suggestion?: string; retryable?: boolean };
}

describe('violet-core tree import', () => {
	it('makes parents first, imports each file and stores its constraints', async () => {
		const db = createMemoryDatabase();
		const s = stamp();
		const constraints = [constraint];
		const report = await importTokenTree(
			{ db },
			{
				files: [
					file(
						'dark.tokens.json',
						{ parent: 'base', type: 'theme' },
						{ color: { surface: { $value: '#111111' } } },
					),
					file(
						'base.tokens.json',
						{ constraints },
						{ color: { $type: 'color', surface: { $value: '#ffffff' } } },
					),
				],
			},
			s,
		);

		expect(report.nodes).toEqual([
			{ id: 'base', parentId: null, file: 'base.tokens.json', tokensImported: 1 },
			{ id: 'dark', parentId: 'base', file: 'dark.tokens.json', tokensImported: 1 },
		]);
		expect((await db.getNode('dark'))?.type).toBe('theme');
		expect((await resolveNodeTokenMap(db, 'dark')).get('color.surface')?.value).toBe('#111111');
		// Stored as given, with no audit event of their own, and not shared with the input
		expect(await db.getConstraints('base')).toEqual(constraints);
		expect(await db.getConstraints('base')).not.toBe(constraints);
		// Per node: the node's time and audit id, then the token's time, operation id and audit id
		expect(s.drawn).toEqual(['now', 'id', 'now', 'id', 'id', 'now', 'id', 'now', 'id', 'id']);
	});

	it('refuses the whole plan before writing anything', async () => {
		const db = createMemoryDatabase();
		const error = await refused(
			importTokenTree(
				{ db },
				{
					files: [
						file(
							'base.tokens.json',
							{},
							{ color: { $type: 'color', surface: { $value: '#fff' } } },
						),
						file(
							'dark.tokens.json',
							{ parent: 'base' },
							{ color: { surface: { $value: 'red; x: y' } } },
						),
					],
				},
				stamp(),
			),
		);
		expect(error).toMatchObject({ code: 'INVALID_TOKEN_VALUE' });
		expect(error.message).toContain('dark.tokens.json');
		expect(await db.listNodes()).toEqual([]);

		// A parent in neither the files nor the store
		expect(
			await refused(
				importTokenTree({ db }, { files: [file('a.json', { parent: 'missing' }, {})] }, stamp()),
			),
		).toMatchObject({ code: 'INVALID_PARENT' });
	});

	it('keeps a bound caller to its branch', async () => {
		const db = await stored();
		const bound = await resolveBoundSubtree(db, 'product-a');
		const liveBefore = [...bound.liveIds];
		const allBefore = [...bound.allIds];

		// An omitted parent is its own node, and a later file may sit under a node made before it
		const report = await importTokenTree(
			{ db, bound },
			{
				files: [
					file('product-a.web.tokens.json', {}, {}),
					file('x.json', { node: 'product-a.web.dark', parent: 'product-a.web' }, {}),
				],
			},
			stamp(),
		);
		expect(report.nodes.map((n) => [n.id, n.parentId])).toEqual([
			['product-a.web', 'product-a'],
			['product-a.web.dark', 'product-a.web'],
		]);
		// The caller's own scope is left as it was
		expect([...bound.liveIds]).toEqual(liveBefore);
		expect([...bound.allIds]).toEqual(allBefore);

		// A root node
		expect(
			await refused(
				importTokenTree(
					{ db, bound },
					{ files: [file('product-a.r.json', { parent: null }, {})] },
					stamp(),
				),
			),
		).toMatchObject({ code: 'OPERATION_NOT_ALLOWED' });

		// An id outside its namespace, with advice that names the file
		const outside = await refused(
			importTokenTree({ db, bound }, { files: [file('web.tokens.json', {}, {})] }, stamp()),
		);
		expect(outside).toMatchObject({ code: 'VALIDATION_ERROR' });
		expect(outside.message).toContain("'web.tokens.json': ");
		expect(outside.suggestion).toContain("Name the file 'product-a.web.tokens.json'");

		// A parent or include in another branch, refused as a missing node
		for (const extension of [{ parent: 'product-b' }, { includes: ['base'] }]) {
			const error = await refused(
				importTokenTree(
					{ db, bound },
					{ files: [file('product-a.x.json', extension, {})] },
					stamp(),
				),
			);
			expect(error).toBeInstanceOf(NodeNotFoundError);
		}

		// A bound node that is gone
		const lost = await resolveBoundSubtree(db, 'gone');
		expect(
			await refused(
				importTokenTree({ db, bound: lost }, { files: [file('gone.x.json', {}, {})] }, stamp()),
			),
		).toBeInstanceOf(NodeNotFoundError);
		expect((await db.listNodes()).map((n) => n.id).sort()).toEqual([
			'base',
			'product-a',
			'product-a.web',
			'product-a.web.dark',
			'product-b',
		]);
	});

	it("tells a bound caller's inheritance cycle without naming a node", async () => {
		const db = await stored();
		// product-a and product-b include each other
		await db.updateNode('product-a', { includes: ['product-b'] });
		await db.updateNode('product-b', { includes: ['product-a'] });
		const bound = await resolveBoundSubtree(db, 'product-a');
		const input = { files: [file('product-a.x.json', { parent: 'product-a' }, {})] };

		const error = await refused(importTokenTree({ db, bound }, input, stamp()));
		expect(error).toMatchObject({
			code: 'CIRCULAR_REFERENCE',
			message: 'Circular token inheritance or copy dependency detected',
			retryable: false,
		});
		// Unbound, the resolver's own error passes through
		expect(await refused(importTokenTree({ db }, input, stamp()))).not.toHaveProperty('code');
	});

	it('refuses an include chain past the depth limit before writing, naming no other branch', async () => {
		// root.c0 includes a chain of 63 nodes in another branch: deep enough that the new node,
		// one level above it, would pass the limit when resolved (#4525)
		async function deepChain() {
			const db = createMemoryDatabase();
			const make = (id: string, parentId: string | null, includes: string[]) =>
				db.createNode(
					NodeSchema.parse({
						id,
						name: id,
						parentId,
						includes,
						type: 'custom',
						createdAt: NOW,
						updatedAt: NOW,
					}),
				);
			await make('root', null, []);
			await make('other', null, []);
			for (let i = 63; i >= 1; i--) await make(`s${i}`, 'other', i < 63 ? [`s${i + 1}`] : []);
			await make('root.c0', 'root', ['s1']);
			return db;
		}
		const input = { files: [file('root.x.json', { includes: ['root.c0'] }, {})] };

		for (const bound of [true, false]) {
			const db = await deepChain();
			const scope = bound ? { db, bound: await resolveBoundSubtree(db, 'root') } : { db };
			const error = await refused(importTokenTree(scope, input, stamp()));
			expect(error).toMatchObject({ code: 'CIRCULAR_REFERENCE' });
			expect(error.message).toContain("'root.x.json' would make node 'root.x' resolve through 64");
			expect(error.message).not.toMatch(/s\d/);
			// The plan's check refused it, so no node was made
			expect(await db.getNode('root.x')).toBeNull();
		}
	});

	it('reads a scope whose fields are getters', async () => {
		const db = await stored();
		const bound = await resolveBoundSubtree(db, 'product-a');
		class Scope {
			get db() {
				return db;
			}
			get bound() {
				return bound;
			}
		}
		const report = await importTokenTree(
			new Scope(),
			{
				files: [
					file('product-a.web.json', {}, {}),
					file('x.json', { node: 'product-a.web.dark', parent: 'product-a.web' }, {}),
				],
			},
			stamp(),
		);
		expect(report.nodes.map((n) => n.id)).toEqual(['product-a.web', 'product-a.web.dark']);
	});

	it("names the file in a step's failure, except a bound caller's missing node", async () => {
		const input = { files: [file('product-a.web.json', {}, {})] };
		// A store that loses a node between the plan's check and the write
		const losing = async () => {
			const db = await stored();
			db.createNode = async () => {
				throw new NodeNotFoundError('product-a');
			};
			return db;
		};

		const unbound = await refused(importTokenTree({ db: await losing() }, input, stamp()));
		expect(unbound).not.toBeInstanceOf(NodeNotFoundError);
		expect(unbound).toMatchObject({
			code: 'NODE_NOT_FOUND',
			message: "Failed to create node from 'product-a.web.json': Node 'product-a' not found",
		});

		const db = await losing();
		const bound = await resolveBoundSubtree(db, 'product-a');
		const error = await refused(importTokenTree({ db, bound }, input, stamp()));
		expect(error).toBeInstanceOf(NodeNotFoundError);
		expect(error.message).toBe("Node 'product-a' not found");
	});
});
