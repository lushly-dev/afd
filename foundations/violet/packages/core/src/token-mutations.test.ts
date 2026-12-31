/**
 * Token changes with no command registry or AFD envelope: each validates, writes its operation and
 * audit event stamped in a fixed order, and keeps a bound caller inside its branch.
 */
import { describe, expect, it } from 'vitest';
import { resolveBoundSubtree } from './analysis/scope.js';
import { createMemoryDatabase } from './db/memory.js';
import { resolveNodeTokenMap } from './engine/resolver.js';
import {
	type MutationStamp,
	addToken,
	overrideToken,
	resetToken,
	subtractToken,
} from './token-mutations.js';
import { NodeSchema } from './types/node.js';
import { TokenValueSchema } from './types/token.js';

it('accepts flat token lists and rejects unsupported list members', () => {
	for (const value of [[], ['none', { inset: true }], [0, 0.2, 0.8, 1]]) {
		expect(TokenValueSchema.parse(value)).toEqual(value);
	}
	for (const value of [[true], [null], [['nested']]]) {
		expect(TokenValueSchema.safeParse(value).success).toBe(false);
	}
});

const NOW = '2026-10-29T00:00:00.000Z';

/** base, with product-a (and its child a-dark) and product-b */
async function tree() {
	const db = createMemoryDatabase();
	for (const [id, parentId] of [
		['base', null],
		['product-a', 'base'],
		['a-dark', 'product-a'],
		['product-b', 'base'],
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
		actor: 'mutations-test',
	};
}

async function refusedWith(run: Promise<unknown>): Promise<{ code?: string; message?: string }> {
	const error = await run.then(
		() => null,
		(thrown: unknown) => thrown,
	);
	expect(error).toBeInstanceOf(Error);
	return error as { code?: string; message?: string };
}

describe('violet-core token changes', () => {
	it('adds, overrides, subtracts and resets, auditing each with the value it replaced', async () => {
		const db = await tree();
		const scope = { db };
		const stamp = recorder();

		const added = await addToken(
			scope,
			{ nodeId: 'base', tokenId: 'color.surface', value: '#ffffff' },
			stamp,
		);
		expect(added.change).toEqual({
			nodeId: 'base',
			tokenId: 'color.surface',
			value: '#ffffff',
			operationId: 'id-1',
		});
		expect(added.node.name).toBe('base');
		// The operation's id, then the time, then the audit event's id
		expect(stamp.draws).toEqual(['id-1', 'now', 'id-2']);

		const first = await overrideToken(
			scope,
			{ nodeId: 'product-a', tokenId: 'color.surface', value: '#eeeeee' },
			stamp,
		);
		expect(first).toMatchObject({
			change: { oldValue: '#ffffff', newValue: '#eeeeee' },
			replaced: false,
		});
		const second = await overrideToken(
			scope,
			{ nodeId: 'product-a', tokenId: 'color.surface', value: '#dddddd' },
			stamp,
		);
		expect(second.replaced).toBe(true);

		await subtractToken(scope, { nodeId: 'product-b', tokenId: 'color.surface' }, stamp);
		expect((await resolveNodeTokenMap(db, 'product-b')).has('color.surface')).toBe(false);

		const reset = await resetToken(scope, { nodeId: 'a-dark', tokenId: 'color.surface' }, stamp);
		expect(reset.change.toAncestor).toBe('product-a');

		// Every change draws its operation's id, then the time, then its audit event's id
		expect(stamp.draws).toEqual([1, 3, 5, 7, 9].flatMap((n) => [`id-${n}`, 'now', `id-${n + 1}`]));
		expect([first, second, reset].map((made) => made.change.operationId)).toEqual([
			'id-3',
			'id-5',
			'id-9',
		]);
		const operations = await db.getOperations('product-b');
		expect(operations.map((operation) => operation.id)).toEqual(['id-7']);

		const { events } = await db.queryAuditEvents({ limit: 10, offset: 0 });
		const subtracted = events.find((event) => event.eventType === 'token_deleted');
		expect(subtracted).toMatchObject({
			targetNode: 'product-b',
			oldValue: JSON.stringify('#ffffff'),
			actor: 'mutations-test',
		});
		expect(JSON.parse(subtracted?.metadata ?? '{}')).toMatchObject({
			oldValueFrom: 'base',
			inherited: true,
		});
	});

	it('refuses an invalid change before drawing an id or the time', async () => {
		const db = await tree();
		const scope = { db };
		const stamp = recorder();
		await addToken(scope, { nodeId: 'base', tokenId: 'color.surface', value: '#ffffff' }, stamp);
		stamp.draws.length = 0;

		const refusals: Array<[Promise<unknown>, string]> = [
			[
				addToken(scope, { nodeId: 'base', tokenId: '__proto__', value: '1' }, stamp),
				'VALIDATION_ERROR',
			],
			[
				addToken(scope, { nodeId: 'base', tokenId: 'color.x', value: 'red; x: y' }, stamp),
				'INVALID_TOKEN_VALUE',
			],
			[
				addToken(scope, { nodeId: 'product-a', tokenId: 'color.surface', value: '#000000' }, stamp),
				'TOKEN_ALREADY_EXISTS',
			],
			[
				addToken(scope, { nodeId: 'gone', tokenId: 'color.x', value: '#000000' }, stamp),
				'NODE_NOT_FOUND',
			],
			[
				overrideToken(
					scope,
					{ nodeId: 'product-a', tokenId: 'color.none', value: '#000000' },
					stamp,
				),
				'TOKEN_NOT_FOUND',
			],
			[
				subtractToken(scope, { nodeId: 'product-a', tokenId: 'color.none' }, stamp),
				'TOKEN_NOT_FOUND',
			],
			[resetToken(scope, { nodeId: 'base', tokenId: 'color.surface' }, stamp), 'INVALID_PARENT'],
			[
				resetToken(
					scope,
					{ nodeId: 'a-dark', tokenId: 'color.surface', toAncestor: 'product-b' },
					stamp,
				),
				'INVALID_PARENT',
			],
		];
		for (const [run, code] of refusals) {
			expect((await refusedWith(run)).code).toBe(code);
		}
		expect(stamp.draws).toEqual([]);
	});

	it('keeps a bound caller inside its branch, and names no ancestor outside it', async () => {
		const db = await tree();
		await addToken(
			{ db },
			{ nodeId: 'base', tokenId: 'color.surface', value: '#ffffff' },
			recorder(),
		);
		const bound = await resolveBoundSubtree(db, 'product-a');
		const scope = { db, bound };
		const stamp = recorder();

		const refusals: Array<[() => Promise<unknown>, string]> = [
			[
				() => addToken(scope, { nodeId: 'product-b', tokenId: 'color.x', value: '#000000' }, stamp),
				'product-b',
			],
			[
				() =>
					overrideToken(
						scope,
						{ nodeId: 'base', tokenId: 'color.surface', value: '#000000' },
						stamp,
					),
				'base',
			],
			[
				() => subtractToken(scope, { nodeId: 'product-b', tokenId: 'color.surface' }, stamp),
				'product-b',
			],
			[
				() => resetToken(scope, { nodeId: 'product-b', tokenId: 'color.surface' }, stamp),
				'product-b',
			],
			[
				() =>
					resetToken(
						scope,
						{ nodeId: 'a-dark', tokenId: 'color.surface', toAncestor: 'base' },
						stamp,
					),
				'base',
			],
		];
		for (const [run, refusedId] of refusals) {
			// The same answer as for a node that does not exist
			expect(await refusedWith(run())).toMatchObject({
				code: 'NODE_NOT_FOUND',
				message: `Node '${refusedId}' not found`,
			});
		}
		expect(stamp.draws).toEqual([]);

		// An ancestor that is not one: only ancestors inside the branch are suggested
		const refused = (await refusedWith(
			resetToken(
				scope,
				{ nodeId: 'a-dark', tokenId: 'color.surface', toAncestor: 'a-dark' },
				stamp,
			),
		)) as { suggestion?: string };
		expect(refused.suggestion).toBe('Valid ancestors: product-a');

		const changed = await overrideToken(
			scope,
			{ nodeId: 'a-dark', tokenId: 'color.surface', value: '#111111' },
			stamp,
		);
		expect(changed.change.oldValue).toBe('#ffffff');
	});

	it('returns the changed node without references outside the bound branch', async () => {
		const db = await tree();
		await db.updateNode('a-dark', {
			includes: ['product-b'],
			replacedBy: 'product-b',
			updatedAt: NOW,
		});
		await addToken(
			{ db },
			{ nodeId: 'base', tokenId: 'color.surface', value: '#ffffff' },
			recorder(),
		);
		const bound = await resolveBoundSubtree(db, 'product-a');

		const scope = { db, bound };
		const stamp = recorder();
		const nodeId = 'a-dark';
		const changed = [
			await addToken(scope, { nodeId, tokenId: 'color.y', value: '#000000' }, stamp),
			await overrideToken(scope, { nodeId, tokenId: 'color.surface', value: '#111111' }, stamp),
			await resetToken(scope, { nodeId, tokenId: 'color.surface' }, stamp),
			await subtractToken(scope, { nodeId, tokenId: 'color.surface' }, stamp),
		];
		for (const { node } of changed) {
			expect(node.includes).toEqual([]);
			expect(node).not.toHaveProperty('replacedBy');
		}

		// An unbound caller sees the node as stored
		const { node: whole } = await overrideToken(
			{ db },
			{ nodeId: 'a-dark', tokenId: 'color.y', value: '#222222' },
			recorder(),
		);
		expect(whole).toMatchObject({ includes: ['product-b'], replacedBy: 'product-b' });
	});

	it('reports an include loop to a bound caller without naming the nodes in it', async () => {
		const db = await tree();
		await addToken(
			{ db },
			{ nodeId: 'base', tokenId: 'color.surface', value: '#ffffff' },
			recorder(),
		);
		await db.updateNode('product-a', { includes: ['product-b'], updatedAt: NOW });
		await db.updateNode('product-b', { includes: ['product-a'], updatedAt: NOW });
		const bound = await resolveBoundSubtree(db, 'product-a');

		for (const run of [
			() =>
				addToken(
					{ db, bound },
					{ nodeId: 'a-dark', tokenId: 'color.x', value: '#000000' },
					recorder(),
				),
			() =>
				overrideToken(
					{ db, bound },
					{ nodeId: 'a-dark', tokenId: 'color.surface', value: '#000000' },
					recorder(),
				),
			() =>
				subtractToken({ db, bound }, { nodeId: 'a-dark', tokenId: 'color.surface' }, recorder()),
		]) {
			const refused = await refusedWith(run());
			expect(refused.code).toBe('CIRCULAR_REFERENCE');
			expect(refused.message).toBe('Circular token inheritance or copy dependency detected');
		}
	});
});
