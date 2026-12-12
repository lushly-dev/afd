/**
 * Change impact with no command registry or AFD envelope: changes are staged through the token
 * change functions on an overlay, nothing is written, and a bound caller sees only its branch.
 */
import { describe, expect, it } from 'vitest';
import { createMemoryDatabase } from '../db/memory.js';
import { type MutationStamp, addToken, overrideToken } from '../token-mutations.js';
import { NodeSchema } from '../types/node.js';
import {
	type ChangeImpactReport,
	ChangePreviewError,
	analyzeChangeImpact,
	impactsEqual,
} from './impact.js';
import { NodeNotFoundError, resolveBoundSubtree } from './scope.js';

const NOW = '2026-10-29T00:00:00.000Z';

/** A stamp that records each draw, so a test can read the order and count */
function recorder(): MutationStamp & { draws: string[] } {
	const draws: string[] = [];
	let ids = 0;
	return {
		draws,
		id: () => {
			ids++;
			draws.push(`id-${ids}`);
			return `id-${ids}`;
		},
		now: () => {
			draws.push('now');
			return NOW;
		},
		actor: 'impact-test',
	};
}

/**
 * base, with product-a (and its child a-dark) and product-b; a-dark mixes in product-b and is
 * replaced by it. base sets color.surface and product-b overrides it; product-b adds color.b, which
 * a-dark takes by mixing it in.
 */
async function tree() {
	const db = createMemoryDatabase();
	for (const [id, parentId, extra] of [
		['base', null, {}],
		['product-a', 'base', {}],
		['product-b', 'base', {}],
		['a-dark', 'product-a', { includes: ['product-b'], replacedBy: 'product-b' }],
	] as const) {
		await db.createNode(
			NodeSchema.parse({
				id,
				name: id,
				parentId,
				type: parentId ? 'theme' : 'root',
				createdAt: NOW,
				updatedAt: NOW,
				...extra,
			}),
		);
	}
	const stamp = recorder();
	await addToken({ db }, { nodeId: 'base', tokenId: 'color.surface', value: '#ffffff' }, stamp);
	await addToken({ db }, { nodeId: 'base', tokenId: 'spacing.md', value: '16px' }, stamp);
	await overrideToken(
		{ db },
		{ nodeId: 'product-b', tokenId: 'color.surface', value: '#eeeeee' },
		stamp,
	);
	await addToken({ db }, { nodeId: 'product-b', tokenId: 'color.b', value: '#123456' }, stamp);
	return db;
}

async function operationCount(db: Awaited<ReturnType<typeof tree>>) {
	let count = 0;
	for (const id of ['base', 'product-a', 'product-b', 'a-dark']) {
		count += (await db.getOperations(id)).length;
	}
	return count;
}

describe('violet-core change impact', () => {
	it('reads a store a host defines as a getter (#4459)', async () => {
		const db = await tree();
		// A spread copies neither a class getter nor anything behind its private fields
		class HostScope {
			readonly #db = db;
			get db() {
				return this.#db;
			}
		}
		const { report } = await analyzeChangeImpact(
			new HostScope(),
			{
				nodeId: 'base',
				changes: [{ type: 'override', tokenId: 'color.surface', value: '#000000' }],
			},
			recorder(),
		);
		expect(report.nodes.find((entry) => entry.id === 'base')?.effect).toBe('changes');
	});

	it('previews a change across the graph, drawing from the stamp and writing nothing', async () => {
		const db = await tree();
		const before = await operationCount(db);
		const stamp = recorder();

		const { report, node } = await analyzeChangeImpact(
			{ db },
			{
				nodeId: 'base',
				changes: [{ type: 'override', tokenId: 'color.surface', value: '#000000' }],
			},
			stamp,
		);

		expect(node.id).toBe('base');
		const effects = Object.fromEntries(report.nodes.map((entry) => [entry.id, entry.effect]));
		expect(effects).toMatchObject({
			base: 'changes',
			'product-a': 'changes',
			'product-b': 'shielded',
		});
		expect(report.nodes.find((entry) => entry.id === 'product-b')?.tokens[0]?.shieldedBy).toBe(
			'product-b',
		);
		expect(report.apply).toEqual([
			{
				command: 'violet-token-override',
				input: { nodeId: 'base', tokenId: 'color.surface', value: '#000000' },
				cli: "violet token override --node base --token color.surface --value '#000000'",
			},
		]);
		// Staged as a real change: the operation's id, the time, the audit event's id
		expect(stamp.draws).toEqual(['id-1', 'now', 'id-2']);
		expect(await operationCount(db)).toBe(before);
	});

	it('names the change a token change function refuses, before drawing from the stamp', async () => {
		const db = await tree();
		const stamp = recorder();

		const refused = await analyzeChangeImpact(
			{ db },
			{
				nodeId: 'product-a',
				changes: [
					{ type: 'override', tokenId: 'spacing.md', value: '8px' },
					{ type: 'subtract', tokenId: 'color.none' },
				],
			},
			stamp,
		).then(
			() => null,
			(error: unknown) => error,
		);

		expect(refused).toBeInstanceOf(ChangePreviewError);
		const preview = refused as ChangePreviewError;
		expect(preview.change).toEqual({ type: 'subtract', tokenId: 'color.none' });
		expect(preview.code).toBe('TOKEN_NOT_FOUND');
		expect(preview.cause.code).toBe('TOKEN_NOT_FOUND');
		expect(preview.message).toBe(`Cannot preview subtract 'color.none': ${preview.cause.message}`);
		expect(preview.suggestion).toBe(preview.cause.suggestion);
		// Only the first change was staged
		expect(stamp.draws).toEqual(['id-1', 'now', 'id-2']);

		await expect(
			analyzeChangeImpact(
				{ db },
				{ nodeId: 'gone', changes: [{ type: 'subtract', tokenId: 'spacing.md' }] },
				recorder(),
			),
		).rejects.toBeInstanceOf(NodeNotFoundError);
	});

	it('keeps a bound caller to its branch and names nothing outside it', async () => {
		const db = await tree();
		const bound = await resolveBoundSubtree(db, 'product-a');
		const scope = { db, bound };

		// A node in another branch is refused exactly as one that does not exist
		const refusals = [];
		for (const nodeId of ['product-b', 'gone']) {
			const refused = await analyzeChangeImpact(
				scope,
				{ nodeId, changes: [{ type: 'subtract', tokenId: 'spacing.md' }] },
				recorder(),
			).then(
				() => null,
				(error: unknown) => error,
			);
			expect(refused).toBeInstanceOf(NodeNotFoundError);
			expect(refused).not.toBeInstanceOf(ChangePreviewError);
			const { message, suggestion } = refused as NodeNotFoundError;
			refusals.push({ message: message.replace(nodeId, '<id>'), suggestion });
		}
		expect(refusals[0]).toEqual(refusals[1]);

		// A reset to an ancestor outside the branch is refused while staging
		const ancestor = await analyzeChangeImpact(
			scope,
			{
				nodeId: 'a-dark',
				changes: [{ type: 'reset', tokenId: 'spacing.md', toAncestor: 'base' }],
			},
			recorder(),
		).then(
			() => null,
			(error: unknown) => error as ChangePreviewError,
		);
		expect(ancestor).toBeInstanceOf(ChangePreviewError);
		expect(ancestor?.message).toBe("Cannot preview reset 'spacing.md': Node 'base' not found");

		const { report, node } = await analyzeChangeImpact(
			scope,
			{
				nodeId: 'a-dark',
				changes: [{ type: 'override', tokenId: 'spacing.md', value: '8px' }],
			},
			recorder(),
		);
		expect(report.nodes.map((entry) => entry.id)).toEqual(['a-dark']);
		expect(node.includes).toEqual([]);
		expect(node).not.toHaveProperty('replacedBy');

		// An unbound preview of the same change reaches the same node and names the mix-in
		const whole = await analyzeChangeImpact(
			{ db },
			{
				nodeId: 'product-b',
				changes: [{ type: 'override', tokenId: 'spacing.md', value: '8px' }],
			},
			recorder(),
		);
		expect(whole.report.nodes.find((entry) => entry.id === 'a-dark')).toMatchObject({
			via: 'include',
			through: 'product-b',
		});

		// Bound to product-b, the same change stops at the branch: a-dark is in another
		const ownBranch = await analyzeChangeImpact(
			{ db, bound: await resolveBoundSubtree(db, 'product-b') },
			{
				nodeId: 'product-b',
				changes: [{ type: 'override', tokenId: 'spacing.md', value: '8px' }],
			},
			recorder(),
		);
		expect(ownBranch.report.nodes.map((entry) => entry.id)).toEqual(['product-b']);
	});

	it('withholds the sources of a bound caller’s values in other branches', async () => {
		const db = await tree();
		const bound = await resolveBoundSubtree(db, 'a-dark');
		const { report } = await analyzeChangeImpact(
			{ db, bound },
			{
				nodeId: 'a-dark',
				changes: [{ type: 'override', tokenId: 'color.b', value: '#111111' }],
			},
			recorder(),
		);
		const [token] = report.nodes[0]?.tokens ?? [];
		// The value it had before is kept; where it came from is not
		expect(token?.before).toMatchObject({ state: 'include', value: '#123456' });
		expect(JSON.stringify(report)).not.toContain('product-b');
	});

	it('computes whole-tree impact past 200 nodes and pages the node list (#3633)', async () => {
		const db = createMemoryDatabase();
		const stamp = recorder();
		await db.createNode(
			NodeSchema.parse({
				id: 'base',
				name: 'Base',
				parentId: null,
				type: 'root',
				createdAt: NOW,
				updatedAt: NOW,
			}),
		);
		await addToken({ db }, { nodeId: 'base', tokenId: 'color.brand', value: '#112233' }, stamp);

		const descendantCount = 204;
		for (let i = 1; i <= descendantCount; i++) {
			await db.createNode(
				NodeSchema.parse({
					id: `leaf-${String(i).padStart(3, '0')}`,
					name: `Leaf ${i}`,
					parentId: 'base',
					type: 'product',
					createdAt: NOW,
					updatedAt: NOW,
				}),
			);
		}

		// Default call past 200 nodes returns the first page of 200 and full summary over all 205
		const first = await analyzeChangeImpact(
			{ db },
			{
				nodeId: 'base',
				changes: [{ type: 'override', tokenId: 'color.brand', value: '#445566' }],
				includeViolations: false,
			},
			stamp,
		);
		expect(first.report.summary.nodes).toBe(205);
		expect(first.report.summary.effects.changes).toBe(205);
		expect(first.report.nodes).toHaveLength(200);
		expect(first.report.page).toEqual({
			total: 205,
			offset: 0,
			limit: 200,
			hasMore: true,
		});

		// Second page returns the remaining 5 nodes
		const second = await analyzeChangeImpact(
			{ db },
			{
				nodeId: 'base',
				changes: [{ type: 'override', tokenId: 'color.brand', value: '#445566' }],
				includeViolations: false,
				limit: 200,
				offset: 200,
			},
			stamp,
		);
		expect(second.report.summary.nodes).toBe(205);
		expect(second.report.nodes).toHaveLength(5);
		expect(second.report.page).toEqual({
			total: 205,
			offset: 200,
			limit: 200,
			hasMore: false,
		});

		// All 205 distinct node ids covered across both pages
		const seen = new Set([...first.report.nodes, ...second.report.nodes].map((n) => n.id));
		expect(seen.size).toBe(205);

		// Explicit small page size works on any tree
		const small = await analyzeChangeImpact(
			{ db },
			{
				nodeId: 'base',
				changes: [{ type: 'override', tokenId: 'color.brand', value: '#445566' }],
				includeViolations: false,
				limit: 10,
				offset: 5,
			},
			stamp,
		);
		expect(small.report.nodes).toHaveLength(10);
		expect(small.report.page).toEqual({
			total: 205,
			offset: 5,
			limit: 10,
			hasMore: true,
		});
	});

	it('impactsEqual ignores JSONB object key order in composite values and referenceError (#3633)', async () => {
		const db = createMemoryDatabase();
		const stamp = recorder();
		await db.createNode(
			NodeSchema.parse({
				id: 'base',
				name: 'Base',
				parentId: null,
				type: 'root',
				createdAt: NOW,
				updatedAt: NOW,
			}),
		);
		await addToken(
			{ db },
			{
				nodeId: 'base',
				tokenId: 'typography.body',
				value: { fontFamily: 'Inter', fontSize: '16px', lineHeight: 1.5 },
			},
			stamp,
		);
		const { report } = await analyzeChangeImpact(
			{ db },
			{
				nodeId: 'base',
				changes: [
					{
						type: 'override',
						tokenId: 'typography.body',
						value: { fontFamily: 'Inter', fontSize: '18px', lineHeight: 1.4 },
					},
				],
			},
			stamp,
			{ allNodes: true },
		);

		// Simulate Postgres JSONB reordering object keys by length then byte order
		const reordered: ChangeImpactReport = structuredClone(report);
		const tok = reordered.nodes[0]?.tokens[0];
		if (tok) {
			tok.before.value = { lineHeight: 1.5, fontSize: '16px', fontFamily: 'Inter' };
			tok.after.value = { fontSize: '18px', fontFamily: 'Inter', lineHeight: 1.4 };
			tok.before.referenceError = { code: 'MISSING', path: ['a'], message: 'missing' };
			if (report.nodes[0]?.tokens[0]) {
				report.nodes[0].tokens[0].before.referenceError = {
					code: 'MISSING',
					message: 'missing',
					path: ['a'],
				};
			}
		}
		expect(impactsEqual(report, reordered)).toBe(true);
	});
});
