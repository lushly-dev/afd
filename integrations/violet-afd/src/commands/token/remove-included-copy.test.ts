/**
 * @fileoverview violet-token-remove refuses while a node copies the token from a node that includes it
 */

import { createMemoryDatabase } from '@lushly-dev/violet-core/engine';
import { beforeEach, describe, expect, it } from 'vitest';
import { nodeCreateCommand } from '../node/create.js';
import type { CommandContext } from '../registry.js';
import { tokenAddCommand } from './add.js';
import { tokenCopyCommand } from './copy.js';
import { tokenOverrideCommand } from './override.js';
import { tokenRemoveCommand } from './remove.js';
import { tokensResolveCommand } from './resolve.js';

describe('violet-token-remove and a copy of the token', () => {
	let context: CommandContext;

	// `app` reads color.brand from `library`, as its child or by including it; `other` copies it from `app`
	beforeEach(() => {
		context = { db: createMemoryDatabase(), actor: 'test' };
	});

	it.each([
		{ kind: 'alias', copyFirst: false, value: '{color.brand}', resolved: '#222222' },
		{
			kind: 'composite',
			copyFirst: true,
			value: { color: '{color.brand}' },
			resolved: JSON.stringify({ color: '#222222' }),
		},
	])(
		'protects a copied $kind that uses the destination brand',
		async ({ value, resolved, copyFirst }) => {
			for (const name of ['library', 'app']) {
				await nodeCreateCommand.handler({ name, type: 'root', parentId: null }, context);
			}
			const source = { nodeId: 'library', tokenId: 'color.link' };
			const copy = { nodeId: 'app', tokenId: 'color.link', fromNode: 'library' };
			const target = { nodeId: 'app', tokenId: 'color.brand' };
			await tokenAddCommand.handler({ ...target, nodeId: 'library', value: '#111111' }, context);
			await tokenAddCommand.handler({ ...source, value }, context);
			// A copy also follows a brand added after it, since references resolve at read time.
			if (copyFirst) await tokenCopyCommand.handler(copy, context);
			const brand = await tokenAddCommand.handler({ ...target, value: '#222222' }, context);
			if (!copyFirst) await tokenCopyCommand.handler(copy, context);
			const link = async () =>
				(await tokensResolveCommand.handler({ nodeId: 'app' }, context)).data?.tokens.find(
					(t) => t.id === 'color.link',
				)?.resolvedValue;
			expect(await link()).toEqual(resolved);
			const result = await tokenRemoveCommand.handler(
				copyFirst ? { nodeId: 'app', operationId: brand.data?.operationId } : target,
				context,
			);
			expect(result.error?.code).toBe('OPERATION_NOT_ALLOWED');
			expect(result.error?.message).toContain('app (references it)');
			expect(await link()).toEqual(resolved);

			await tokenOverrideCommand.handler({ ...source, value: '#abcdef' }, context);
			expect((await tokenRemoveCommand.handler(target, context)).success).toBe(true);
			expect(await link()).toBe('#abcdef');
		},
	);

	const tree = async (app: { parentId: string | null; includes: string[] }) => {
		const done = [
			await nodeCreateCommand.handler({ name: 'library', type: 'root', parentId: null }, context),
			await tokenAddCommand.handler(
				{ nodeId: 'library', tokenId: 'color.brand', value: '#5b3fd1' },
				context,
			),
			await nodeCreateCommand.handler({ name: 'app', type: 'product', ...app }, context),
			await nodeCreateCommand.handler({ name: 'other', type: 'root', parentId: null }, context),
			await tokenCopyCommand.handler(
				{ nodeId: 'other', tokenId: 'color.brand', fromNode: 'app' },
				context,
			),
		];
		expect(done.map((result) => result.error?.message)).toEqual(done.map(() => undefined));
	};

	const brandOfOther = async () => {
		const result = await tokensResolveCommand.handler({ nodeId: 'other' }, context);
		return result.data?.tokens.find((token) => token.id === 'color.brand')?.resolvedValue;
	};

	it.each([
		['a child of the library', { parentId: 'library', includes: [] }],
		['a node that includes the library', { parentId: null, includes: ['library'] }],
	])('refuses while another node copies it from %s', async (_where, app) => {
		await tree(app);
		expect(await brandOfOther()).toBe('#5b3fd1');

		const result = await tokenRemoveCommand.handler(
			{ nodeId: 'library', tokenId: 'color.brand' },
			context,
		);

		expect(
			{ refused: result.error?.code, brandOfOther: await brandOfOther() },
			'the add was removed under a node that still copies it',
		).toEqual({ refused: 'OPERATION_NOT_ALLOWED', brandOfOther: '#5b3fd1' });
		expect(result.error?.message).toContain('other (copies it)');
	});
});
