/**
 * Node creation and constraint setting with no command registry or AFD envelope: what is written
 * and drawn from the stamp, what refuses a change before anything is written, and a bound caller
 * kept to its branch.
 */
import { describe, expect, it } from 'vitest';
import { resolveBoundSubtree } from './analysis/scope.js';
import { setConstraints } from './constraint-mutations.js';
import { createMemoryDatabase } from './db/memory.js';
import { checkDeprecationPlan, createNode } from './node-mutations.js';
import type { MutationStamp } from './token-mutations.js';
import type { Constraint } from './types/constraint.js';
import { NodeSchema } from './types/node.js';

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
		actor: 'node-test',
	};
}

/** base, its children product-a and product-b, and old (deprecated) under base */
async function tree() {
	const db = createMemoryDatabase();
	for (const [id, parentId, status] of [
		['base', null, 'active'],
		['product-a', 'base', 'active'],
		['product-b', 'base', 'active'],
		['old', 'base', 'deprecated'],
	] as const) {
		await db.createNode(
			NodeSchema.parse({
				id,
				name: id,
				parentId,
				type: parentId ? 'product' : 'root',
				status,
				createdAt: NOW,
				updatedAt: NOW,
			}),
		);
	}
	return db;
}

async function refused(
	run: Promise<unknown>,
): Promise<{ code?: string; message?: string; retryable?: boolean }> {
	const error = await run.then(
		() => null,
		(thrown: unknown) => thrown,
	);
	expect(error).toBeInstanceOf(Error);
	return error as { code?: string; message?: string; retryable?: boolean };
}

const rule = (id: string, extra: Partial<Constraint> = {}): Constraint =>
	({
		id,
		name: id,
		config: { type: 'pattern', pattern: '^#[0-9a-f]{6}$' },
		applyTo: 'color.*',
		severity: 'error',
		enabled: true,
		...extra,
	}) as Constraint;

describe('violet-core node creation', () => {
	it('creates a node and its audit event, drawing the time, then the id', async () => {
		const db = await tree();
		const stamp = recorder();
		const { node, warnings } = await createNode(
			{ db },
			{ name: 'Web App', parentId: 'product-a', includes: ['product-b'], sunsetAt: '2027-03-31' },
			stamp,
		);

		expect(stamp.draws).toEqual(['now', 'id-1']);
		expect(node).toMatchObject({
			id: 'web-app',
			parentId: 'product-a',
			includes: ['product-b'],
			createdAt: NOW,
		});
		expect(await db.getNode('web-app')).toMatchObject({ id: 'web-app', parentId: 'product-a' });
		const [event] = await db.getAuditEvents({ targetNode: 'web-app' });
		expect(event).toMatchObject({ id: 'id-1', eventType: 'node_created', actor: 'node-test' });
		// The returned node is the caller's own: editing it leaves the stored node as written
		node.includes.push('base');
		node.tags.push('edited');
		expect(await db.getNode('web-app')).toMatchObject({ includes: ['product-b'], tags: [] });
		// A sunset with no replacement is kept, with a warning
		expect(warnings.map((w) => w.code)).toEqual(['SUNSET_WITHOUT_REPLACEMENT']);
	});

	it('refuses a node before writing or drawing anything', async () => {
		const db = await tree();
		const stamp = recorder();
		const cases: [Parameters<typeof createNode>[1], string, string][] = [
			[{ name: 'base' }, 'NODE_ALREADY_EXISTS', "Node 'base' already exists"],
			[{ name: 'x', parentId: 'gone' }, 'INVALID_PARENT', "Parent node 'gone' not found"],
			[{ name: 'x', includes: ['gone'] }, 'NODE_NOT_FOUND', "Include node 'gone' not found"],
			[{ name: 'x', replacedBy: 'x' }, 'VALIDATION_ERROR', 'A node cannot replace itself'],
			[{ name: 'x', replacedBy: 'gone' }, 'NODE_NOT_FOUND', "Replacement node 'gone' not found"],
		];
		for (const [input, code, message] of cases) {
			const error = await refused(createNode({ db }, input, stamp));
			expect(error).toMatchObject({ code, message });
			// These refusals say nothing of retrying, as the command's never did
			expect(Object.hasOwn(error, 'retryable')).toBe(false);
		}
		expect(stamp.draws).toEqual([]);
		expect(await db.getNode('x')).toBeNull();
	});

	it('warns of a deprecated replacement', async () => {
		const db = await tree();
		expect(
			(await checkDeprecationPlan(db, 'product-a', { replacedBy: 'old' })).map((w) => w.code),
		).toEqual(['REPLACEMENT_DEPRECATED']);
	});

	it('keeps a bound caller to its branch and its namespace', async () => {
		const db = await tree();
		const bound = await resolveBoundSubtree(db, 'product-a');
		const stamp = recorder();

		// With no parent, under its own node, with an id under its node's prefix
		const { node } = await createNode({ db, bound }, { name: 'Web' }, stamp);
		expect(node).toMatchObject({ id: 'product-a.web', parentId: 'product-a' });

		// A sibling, an ancestor and a missing node, as parent, include or replacement, are refused
		// alike, before anything else is read or drawn
		const drawn = stamp.draws.length;
		const reads: string[] = [];
		const getNode = db.getNode.bind(db);
		db.getNode = async (id) => {
			reads.push(id);
			return getNode(id);
		};
		for (const ref of ['product-b', 'base', 'gone']) {
			for (const input of [
				{ name: 'x', parentId: ref },
				{ name: 'x', includes: [ref] },
				{ name: 'x', replacedBy: ref },
			]) {
				expect(await refused(createNode({ db, bound }, input, stamp))).toMatchObject({
					code: 'NODE_NOT_FOUND',
					message: `Node '${ref}' not found`,
				});
			}
		}
		expect(
			await refused(createNode({ db, bound }, { name: 'x', parentId: null }, stamp)),
		).toMatchObject({ code: 'OPERATION_NOT_ALLOWED', retryable: false });
		// An id outside the namespace is refused whether or not it exists
		for (const id of ['product-b', 'elsewhere', 'product-a.']) {
			expect(await refused(createNode({ db, bound }, { name: 'x', id }, stamp))).toMatchObject({
				code: 'VALIDATION_ERROR',
				retryable: false,
			});
		}
		expect(await refused(createNode({ db, bound }, { name: '!!!' }, stamp))).toMatchObject({
			code: 'VALIDATION_ERROR',
			message: "No node id can be made from the name '!!!'",
		});
		expect(stamp.draws.length).toBe(drawn);
		expect(reads).toEqual([]);
		db.getNode = getNode;

		// A bound node that is gone refuses every create
		const lost = await resolveBoundSubtree(db, 'gone');
		expect(await refused(createNode({ db, bound: lost }, { name: 'x' }, stamp))).toMatchObject({
			code: 'NODE_NOT_FOUND',
			message: "Node 'gone' not found",
		});
	});
});

describe('violet-core constraint setting', () => {
	it("replaces or merges a node's constraints with one audit event, drawing the id, then the time", async () => {
		const db = await tree();
		const stamp = recorder();
		const set = await setConstraints(
			{ db },
			{ nodeId: 'base', constraints: [rule('a'), rule('b')] },
			stamp,
		);
		expect(set).toEqual({ nodeId: 'base', constraintsSet: 2, totalConstraints: 2, merge: false });
		expect(stamp.draws).toEqual(['id-1', 'now']);

		const merged = await setConstraints(
			{ db },
			{ nodeId: 'base', constraints: [rule('b', { severity: 'warning' }), rule('c')], merge: true },
			stamp,
		);
		expect(merged).toMatchObject({ constraintsSet: 2, totalConstraints: 3, merge: true });
		expect((await db.getConstraints('base')).map((c) => [c.id, c.severity])).toEqual([
			['a', 'error'],
			['b', 'warning'],
			['c', 'error'],
		]);
		const events = await db.getAuditEvents({ targetNode: 'base' });
		expect(events.map((e) => e.eventType)).toEqual(['constraint_set', 'constraint_set']);
	});

	it('refuses a list before writing or drawing anything', async () => {
		const db = await tree();
		const stamp = recorder();
		const cases: [Parameters<typeof setConstraints>[1], string, string][] = [
			[{ nodeId: 'gone', constraints: [] }, 'NODE_NOT_FOUND', "Node 'gone' not found"],
			[
				{ nodeId: 'base', constraints: [rule('a'), rule('a')] },
				'DUPLICATE_CONSTRAINT_ID',
				'Duplicate constraint IDs: a',
			],
			[
				{ nodeId: 'base', constraints: [rule('a', { disabledReason: 'why' })] },
				'VALIDATION_ERROR',
				'disabledReason is set on enabled constraint(s): a',
			],
			[
				{
					nodeId: 'base',
					constraints: [rule('a', { config: { type: 'pattern', pattern: '(a+)+$' } })],
				},
				'VALIDATION_ERROR',
				"Constraint 'a' has an unusable pattern",
			],
		];
		for (const [input, code, message] of cases) {
			const error = await refused(setConstraints({ db }, input, stamp));
			expect(error.code).toBe(code);
			expect(error.message).toContain(message);
		}
		expect(stamp.draws).toEqual([]);
		expect(await db.getConstraints('base')).toEqual([]);
	});

	it('refuses a node outside a bound branch as it refuses one that does not exist', async () => {
		const db = await tree();
		const bound = await resolveBoundSubtree(db, 'product-a');
		const stamp = recorder();
		for (const nodeId of ['product-b', 'base', 'gone']) {
			expect(
				await refused(setConstraints({ db, bound }, { nodeId, constraints: [rule('a')] }, stamp)),
			).toMatchObject({ code: 'NODE_NOT_FOUND', message: `Node '${nodeId}' not found` });
		}
		expect(stamp.draws).toEqual([]);
		expect(await db.getConstraints('product-b')).toEqual([]);

		const own = await setConstraints(
			{ db, bound },
			{ nodeId: 'product-a', constraints: [rule('a')] },
			stamp,
		);
		expect(own.totalConstraints).toBe(1);
	});

	it('reports a failed write as an internal error, with its cause', async () => {
		const db = await tree();
		const cause = new Error('disk full');
		db.setConstraints = async () => {
			throw cause;
		};
		const error = (await refused(
			setConstraints({ db }, { nodeId: 'base', constraints: [rule('a')] }, recorder()),
		)) as { code?: string; message?: string; cause?: unknown };
		expect(error).toMatchObject({
			code: 'INTERNAL_ERROR',
			message: "Failed to save constraints and audit event on 'base': disk full",
		});
		expect(error.cause).toBe(cause);
	});
});
