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
	analyzeHealth,
	analyzeViolations,
	nodeViolations,
	resolveBoundSubtree,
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
});
