/**
 * Analysis with no command registry or AFD envelope: a caller bound to one branch sees only that
 * branch, whatever root or baseline it names.
 */
import { describe, expect, it } from 'vitest';
import { createMemoryDatabase } from '../db/memory.js';
import { NodeSchema } from '../types/node.js';
import type { OperationRecord } from '../types/operation.js';
import {
	NodeNotFoundError,
	analyzeDeviations,
	analyzeHealth,
	analyzeViolations,
	checkInterface,
	nodeViolations,
	resolveBoundSubtree,
	resolveNodeTokens,
} from './index.js';

const NOW = '2026-10-29T00:00:00.000Z';

/** base, with two branches: product-a (and its child a-dark) and product-b */
async function branches() {
	const db = createMemoryDatabase();
	let sequence = 0;
	const node = (id: string, parentId: string | null) =>
		db.createNode(
			NodeSchema.parse({
				id,
				name: id,
				parentId,
				type: parentId ? 'theme' : 'root',
				createdAt: NOW,
				updatedAt: NOW,
			}),
		);
	const op = (nodeId: string, type: OperationRecord['type'], tokenId: string, value: string) => {
		sequence++;
		return db.addOperation({
			id: `op-${sequence}`,
			nodeId,
			sequence,
			type,
			tokenId,
			value: JSON.stringify(value),
			metadata: type === 'add' ? JSON.stringify({ category: 'color' }) : null,
			fromNode: null,
			asTokenId: null,
			toAncestor: null,
			reason: null,
			author: 'analysis-test',
			createdAt: NOW,
		});
	};
	await node('base', null);
	await node('product-a', 'base');
	await node('a-dark', 'product-a');
	await node('product-b', 'base');
	await op('base', 'add', 'color.surface', '#ffffff');
	await op('product-a', 'override', 'color.surface', '#eeeeee');
	await op('product-b', 'override', 'color.surface', '#dddddd');
	return db;
}

/** Adds an operation after the fixture's own, numbered from 100 */
let extra = 100;
function addOp(
	db: Awaited<ReturnType<typeof branches>>,
	nodeId: string,
	fields: Partial<OperationRecord> & Pick<OperationRecord, 'type' | 'tokenId'>,
) {
	extra++;
	return db.addOperation({
		id: `op-${extra}`,
		nodeId,
		sequence: extra,
		value: null,
		metadata: null,
		fromNode: null,
		asTokenId: null,
		toAncestor: null,
		reason: null,
		author: 'analysis-test',
		createdAt: NOW,
		...fields,
	});
}

/** product-b owns brand.mark; a root key copied it into product-a */
async function borrowed() {
	const db = await branches();
	await addOp(db, 'product-b', {
		type: 'add',
		tokenId: 'brand.mark',
		value: JSON.stringify('#123456'),
		metadata: JSON.stringify({ category: 'color', owner: 'team-b' }),
	});
	await addOp(db, 'product-a', { type: 'copy', tokenId: 'brand.mark', fromNode: 'product-b' });
	await addOp(db, 'product-a', {
		type: 'add',
		tokenId: 'color.broken',
		value: JSON.stringify('{color.missing}'),
		metadata: JSON.stringify({ category: 'color' }),
	});
	return db;
}

async function refusal(run: Promise<unknown>): Promise<NodeNotFoundError> {
	const error = await run.then(
		() => null,
		(thrown: unknown) => thrown,
	);
	expect(error).toBeInstanceOf(NodeNotFoundError);
	return error as NodeNotFoundError;
}

describe('violet-core/analysis', () => {
	it('reports every tree to an unbound caller', async () => {
		const db = await branches();
		const health = await analyzeHealth({ db }, { includeViolations: false });
		expect(health.nodes.map((node) => node.id).sort()).toEqual([
			'a-dark',
			'base',
			'product-a',
			'product-b',
		]);
		const violations = await analyzeViolations({ db });
		expect(violations.checked).toBe(4);
		expect(violations.summary.total).toBe(0);
	});

	it('confines a bound caller to its branch, defaulting the root to the bound node', async () => {
		const db = await branches();
		const bound = await resolveBoundSubtree(db, 'product-a');
		const health = await analyzeHealth({ db, bound }, { includeViolations: false });
		expect(health.nodes.map((node) => node.id).sort()).toEqual(['a-dark', 'product-a']);
		expect((await analyzeViolations({ db, bound })).checked).toBe(2);
	});

	it('refuses a root, baseline or node outside the bound branch as if it did not exist', async () => {
		const db = await branches();
		const bound = await resolveBoundSubtree(db, 'product-a');

		const root = await refusal(analyzeHealth({ db, bound }, { rootId: 'product-b' }));
		expect(root).toMatchObject({ nodeId: 'product-b', message: "Node 'product-b' not found" });
		expect(root.reference).toBeUndefined();

		expect((await refusal(analyzeViolations({ db, bound }, { rootId: 'product-b' }))).nodeId).toBe(
			'product-b',
		);
		expect((await refusal(analyzeHealth({ db, bound }, { baseline: 'product-b' }))).nodeId).toBe(
			'product-b',
		);
		expect((await refusal(analyzeHealth({ db, bound }, { baseline: 'base' }))).nodeId).toBe('base');
		expect(
			(await refusal(nodeViolations({ db, bound }, { id: 'product-b' }, undefined))).nodeId,
		).toBe('product-b');
	});

	it('names a missing baseline as the baseline', async () => {
		const db = await branches();
		const missing = await refusal(analyzeHealth({ db }, { baseline: 'gone' }));
		expect(missing).toMatchObject({
			nodeId: 'gone',
			reference: 'baseline',
			message: "Baseline node 'gone' not found",
		});
		expect((await refusal(analyzeViolations({ db }, { rootId: 'gone' }))).nodeId).toBe('gone');
	});

	it('lets a bound caller measure drift against a node in its branch', async () => {
		const db = await branches();
		const bound = await resolveBoundSubtree(db, 'product-a');
		const health = await analyzeHealth(
			{ db, bound },
			{ baseline: 'product-a', includeViolations: false },
		);
		expect(health.baseline).toBe('product-a');
	});
	it('resolves, compares and checks only inside the bound branch', async () => {
		const db = await branches();
		const bound = await resolveBoundSubtree(db, 'product-a');
		const scope = { db, bound };

		expect((await refusal(resolveNodeTokens(scope, { nodeId: 'product-b' }))).nodeId).toBe(
			'product-b',
		);
		const own = await resolveNodeTokens(scope, { nodeId: 'a-dark' });
		expect(own.tokens.map((token) => [token.id, token.resolvedValue])).toEqual([
			['color.surface', '#eeeeee'],
		]);

		expect((await refusal(analyzeDeviations(scope, { nodeId: 'product-b' }))).nodeId).toBe(
			'product-b',
		);
		expect(
			(await refusal(analyzeDeviations(scope, { nodeId: 'a-dark', fromAncestor: 'base' }))).nodeId,
		).toBe('base');
		expect(
			(await refusal(analyzeDeviations(scope, { nodeId: 'a-dark', fromAncestor: '' }))).nodeId,
		).toBe('');
		const deviations = await analyzeDeviations(scope, { nodeId: 'product-a' });
		expect(deviations).toMatchObject({ comparedTo: 'product-a', totalDeviations: 0 });

		const contract = { contractVersion: 4, tokens: { 'color.surface': { type: 'color' } } };
		expect(
			(await refusal(checkInterface(scope, { interface: contract, nodes: ['product-b'] }))).nodeId,
		).toBe('product-b');
		const checked = await checkInterface(scope, { interface: contract });
		expect(checked.nodes).toEqual(['a-dark', 'product-a']);
		expect(checked.complete).toBe(true);
	});

	it("gives a page's key only ids and values", async () => {
		const db = await branches();
		const page = await resolveNodeTokens({ db }, { nodeId: 'product-a' }, { themeOnly: true });
		expect(page).toEqual({
			nodeId: 'product-a',
			tokens: [
				{
					id: 'color.surface',
					value: '#eeeeee',
					resolvedValue: '#eeeeee',
					finalValue: '#eeeeee',
					resolvedAt: 'product-a',
				},
			],
			total: 1,
		});
		const full = await resolveNodeTokens({ db }, { nodeId: 'product-a' });
		expect(full.ancestryChain).toEqual(['base']);
	});
	it('withholds another branch from a bound caller: owner, source and lineage', async () => {
		const db = await borrowed();
		const mark = (tokens: { id: string }[]) => tokens.find((token) => token.id === 'brand.mark');

		const unbound = mark(
			(await resolveNodeTokens({ db }, { nodeId: 'product-a', includeLineage: true })).tokens,
		);
		expect(unbound).toMatchObject({ resolvedValue: '#123456', metadata: { owner: 'team-b' } });
		expect(JSON.stringify(unbound)).toContain('product-b');

		const bound = await resolveBoundSubtree(db, 'product-a');
		for (const includeLineage of [false, true]) {
			const seen = mark(
				(await resolveNodeTokens({ db, bound }, { nodeId: 'product-a', includeLineage })).tokens,
			) as Record<string, unknown> & { metadata: Record<string, unknown> };
			expect(seen.resolvedValue).toBe('#123456');
			expect(seen.metadata.owner).toBeUndefined();
			expect(JSON.stringify(seen)).not.toContain('product-b');
			if (includeLineage) {
				expect(seen.operationHistory).toContainEqual(
					expect.objectContaining({ outsideScope: true }),
				);
			} else {
				expect(seen.operationHistory).toBeUndefined();
			}
		}
	});

	it("leaves broken references out of a page's view, bound or not", async () => {
		const db = await borrowed();
		const full = await resolveNodeTokens({ db }, { nodeId: 'product-a' });
		expect(full.tokens.find((token) => token.id === 'color.broken')?.referenceError).toBeDefined();

		const bound = await resolveBoundSubtree(db, 'product-a');
		for (const scope of [{ db }, { db, bound }]) {
			const page = await resolveNodeTokens(scope, { nodeId: 'product-a' }, { themeOnly: true });
			expect(page.ancestryChain).toBeUndefined();
			expect(page.tokens.map((token) => token.id).sort()).toEqual(['brand.mark', 'color.surface']);
			for (const token of page.tokens) {
				for (const key of Object.keys(token)) {
					expect(['finalValue', 'id', 'resolvedAt', 'resolvedValue', 'value']).toContain(key);
				}
				expect(token).not.toHaveProperty('metadata');
				expect(token.resolvedAt).toBe('product-a');
			}
		}
	});
});
