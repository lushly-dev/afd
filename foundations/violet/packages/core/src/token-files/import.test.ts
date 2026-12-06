/**
 * Token-file import and its check with no command registry or AFD envelope: what is written and
 * drawn from the stamp, what refuses a whole file before anything is written, and a bound caller
 * kept to its branch.
 */
import { describe, expect, it } from 'vitest';
import { resolveBoundSubtree } from '../analysis/scope.js';
import { createMemoryDatabase } from '../db/memory.js';
import { resolveNodeTokenMap } from '../engine/resolver.js';
import { type MutationStamp, addToken } from '../token-mutations.js';
import { NodeSchema } from '../types/node.js';
import { importTokenFile, validateTokenFile } from './import.js';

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
		actor: 'import-test',
	};
}

/** base (with color.surface), and its children product-a and product-b */
async function tree() {
	const db = createMemoryDatabase();
	for (const [id, parentId] of [
		['base', null],
		['product-a', 'base'],
		['product-b', 'base'],
	] as const) {
		await db.createNode(
			NodeSchema.parse({
				id,
				name: id,
				parentId,
				type: parentId ? 'product' : 'root',
				createdAt: NOW,
				updatedAt: NOW,
			}),
		);
	}
	await addToken(
		{ db },
		{ nodeId: 'base', tokenId: 'color.surface', value: '#ffffff' },
		recorder(),
	);
	return db;
}

const file = (tokens: Record<string, unknown>) => JSON.stringify(tokens);

async function refused(run: Promise<unknown>): Promise<{ code?: string; message?: string }> {
	const error = await run.then(
		() => null,
		(thrown: unknown) => thrown,
	);
	expect(error).toBeInstanceOf(Error);
	return error as { code?: string; message?: string };
}

describe('violet-core token-file import', () => {
	it('adds new tokens and overrides inherited ones, drawing the time first for each', async () => {
		const db = await tree();
		const stamp = recorder();

		const report = await importTokenFile(
			{ db },
			{
				targetNode: 'product-a',
				content: file({
					color: { surface: { $value: '#eeeeee' }, accent: { $value: '#0078d4' } },
				}),
			},
			stamp,
		);

		expect(report).toEqual({
			targetNode: 'product-a',
			tokensImported: 2,
			tokensSkipped: 0,
			conflicts: [],
			errors: [],
			dryRun: false,
		});
		// Per token: the time, the operation's id, the audit event's id
		expect(stamp.draws).toEqual(['now', 'id-1', 'id-2', 'now', 'id-3', 'id-4']);
		const ops = await db.getOperations('product-a');
		expect(ops.map((op) => [op.tokenId, op.type, op.author])).toEqual([
			['color.surface', 'override', 'import-test'],
			['color.accent', 'add', 'import-test'],
		]);
		const resolved = await resolveNodeTokenMap(db, 'product-a');
		expect(resolved.get('color.surface')?.value).toBe('#eeeeee');
	});

	it('refuses a whole file before writing or drawing anything', async () => {
		const db = await tree();
		await importTokenFile(
			{ db },
			{ targetNode: 'product-a', content: file({ spacing: { md: { $value: '16px' } } }) },
			recorder(),
		);
		const before = (await db.getOperations('product-a')).length;
		const stamp = recorder();

		for (const [content, code, merge] of [
			['{not json', 'VALIDATION_ERROR', false],
			[file({ a: { b: { $value: '1px' } }, 'a.b': { $value: '2px' } }), 'VALIDATION_ERROR', false],
			[
				file({ __proto__x: { $value: '1px' }, constructor: { $value: '1px' } }),
				'VALIDATION_ERROR',
				false,
			],
			[
				file({ color: { x: { $value: 'red; x: y', $type: 'color' } } }),
				'INVALID_TOKEN_VALUE',
				false,
			],
			[file({ spacing: { md: { $value: '8px' } } }), 'TOKEN_ALREADY_EXISTS', false],
		] as const) {
			const error = await refused(
				importTokenFile({ db }, { targetNode: 'product-a', content, merge }, stamp),
			);
			expect(error.code).toBe(code);
		}
		expect(stamp.draws).toEqual([]);
		expect((await db.getOperations('product-a')).length).toBe(before);

		// A dry run writes nothing either, and counts what it would import
		const dry = await importTokenFile(
			{ db },
			{
				targetNode: 'product-a',
				content: file({ spacing: { md: { $value: '8px' } }, color: { x: { $value: '#000' } } }),
				dryRun: true,
			},
			stamp,
		);
		expect(dry).toMatchObject({ tokensSkipped: 1, conflicts: [{ tokenId: 'spacing.md' }] });
		expect(stamp.draws).toEqual([]);
		expect((await db.getOperations('product-a')).length).toBe(before);
	});

	it('refuses a node outside a bound branch as it refuses one that does not exist', async () => {
		const db = await tree();
		const bound = await resolveBoundSubtree(db, 'product-a');
		const content = file({ color: { x: { $value: '#000000' } } });

		const answers = [];
		for (const targetNode of ['product-b', 'base', 'gone']) {
			const imported = await refused(
				importTokenFile({ db, bound }, { targetNode, content }, recorder()),
			);
			const checked = await refused(validateTokenFile({ db, bound }, { targetNode, content }));
			for (const error of [imported, checked]) {
				expect(error).toMatchObject({ code: 'NODE_NOT_FOUND' });
				answers.push(error.message?.replace(targetNode, '<id>'));
			}
		}
		expect(new Set(answers)).toEqual(new Set(["Node '<id>' not found"]));
		expect((await db.getOperations('product-b')).length).toBe(0);

		// Its own branch imports and checks as usual
		const own = await importTokenFile(
			{ db, bound },
			{ targetNode: 'product-a', content },
			recorder(),
		);
		expect(own.tokensImported).toBe(1);
		const check = await validateTokenFile({ db, bound }, { targetNode: 'product-a', content });
		expect(check.report.diff).toEqual({ add: 0, update: 0, unchanged: 1 });

		// Unbound, a missing node is named as the import's target
		expect(
			(await refused(importTokenFile({ db }, { targetNode: 'gone', content }, recorder()))).message,
		).toBe("Target node 'gone' not found");
	});
});

describe('violet-core token-file check', () => {
	it('diffs a file against the node without writing', async () => {
		const db = await tree();
		await addToken(
			{ db },
			{ nodeId: 'product-a', tokenId: 'spacing.md', value: '16px' },
			recorder(),
		);
		await addToken(
			{ db },
			{ nodeId: 'product-a', tokenId: 'spacing.lg', value: '24px' },
			recorder(),
		);

		const check = await validateTokenFile(
			{ db },
			{
				targetNode: 'product-a',
				content: file({
					spacing: { md: { $value: '16px' }, lg: { $value: '32px' } },
					color: { x: { $value: '#000' } },
				}),
			},
		);
		expect(check.parsed).toBe(true);
		expect(check.report).toMatchObject({
			valid: true,
			tokenCount: 3,
			diff: { add: 1, update: 1, unchanged: 1 },
		});
		expect(check.report.tokens.map((token) => [token.id, token.status])).toEqual([
			['spacing.md', 'unchanged'],
			['spacing.lg', 'update'],
			['color.x', 'add'],
		]);
	});

	it('reports unreadable content and refuses YAML', async () => {
		const db = await tree();
		const unreadable = await validateTokenFile({ db }, { targetNode: 'product-a', content: '{no' });
		expect(unreadable.parsed).toBe(false);
		expect(unreadable.report.valid).toBe(false);
		expect(unreadable.report.errors[0]?.error).toMatch(/^Invalid JSON content: /);

		const yaml = await refused(
			validateTokenFile({ db }, { targetNode: 'product-a', content: 'a: 1', format: 'yaml' }),
		);
		expect(yaml).toMatchObject({
			code: 'VALIDATION_ERROR',
			message: 'YAML format not yet supported',
		});

		const duplicated = await validateTokenFile(
			{ db },
			{
				targetNode: 'product-a',
				content: file({ a: { b: { $value: '1px' } }, 'a.b': { $value: '2px' } }),
			},
		);
		expect(duplicated.report.valid).toBe(false);
		expect(duplicated.report.errors).toContainEqual({
			tokenId: 'a.b',
			error: 'Token ID is defined more than once',
		});
	});
});
