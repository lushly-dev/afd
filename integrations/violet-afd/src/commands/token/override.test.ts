/**
 * @fileoverview Unit tests for violet-token-override command
 */

import { createMemoryDatabase } from '@lushly-dev/violet-core/engine';
import { beforeEach, describe, expect, it } from 'vitest';
import { nodeCreateCommand } from '../node/create.js';
import type { CommandContext } from '../registry.js';
import { tokenAddCommand } from './add.js';
import { tokenOverrideCommand } from './override.js';
import { tokensResolveCommand } from './resolve.js';

// ═══════════════════════════════════════════════════════════════════════════════
// TEST SETUP
// ═══════════════════════════════════════════════════════════════════════════════

describe('violet-token-override command', () => {
	let db: ReturnType<typeof createMemoryDatabase>;
	let context: CommandContext;

	beforeEach(async () => {
		db = createMemoryDatabase();
		context = { db, actor: 'test', traceId: 'test-trace' };

		// Set up test hierarchy
		await nodeCreateCommand.handler({ name: 'global-base', type: 'root', parentId: null }, context);
		await nodeCreateCommand.handler(
			{ name: 'xbox', type: 'product', parentId: 'global-base' },
			context,
		);
		await nodeCreateCommand.handler(
			{ name: 'xbox-ios', type: 'platform', parentId: 'xbox' },
			context,
		);

		// Add base token
		await tokenAddCommand.handler(
			{
				nodeId: 'global-base',
				tokenId: 'color.primary',
				value: '#0066CC',
			},
			context,
		);
	});

	// ═══════════════════════════════════════════════════════════════════════════
	// SUCCESS CASES
	// ═══════════════════════════════════════════════════════════════════════════

	it('overrides an inherited token value', async () => {
		const result = await tokenOverrideCommand.handler(
			{
				nodeId: 'xbox',
				tokenId: 'color.primary',
				value: '#107C10',
			},
			context,
		);

		expect(result.success).toBe(true);
		expect(result.data?.nodeId).toBe('xbox');
		expect(result.data?.tokenId).toBe('color.primary');
		expect(result.data?.newValue).toBe('#107C10');
		expect(result.data?.operationId).toBeDefined();
	});

	it('override affects resolved token', async () => {
		await tokenOverrideCommand.handler(
			{
				nodeId: 'xbox',
				tokenId: 'color.primary',
				value: '#107C10',
			},
			context,
		);

		const resolveResult = await tokensResolveCommand.handler({ nodeId: 'xbox' }, context);

		expect(resolveResult.success).toBe(true);
		const token = resolveResult.data?.tokens.find((t) => t.id === 'color.primary');
		expect(token?.value).toBe('#107C10');
		expect(token?.resolvedAt).toBe('xbox');
	});

	it('override cascades to child nodes', async () => {
		await tokenOverrideCommand.handler(
			{
				nodeId: 'xbox',
				tokenId: 'color.primary',
				value: '#107C10',
			},
			context,
		);

		const resolveResult = await tokensResolveCommand.handler({ nodeId: 'xbox-ios' }, context);

		expect(resolveResult.success).toBe(true);
		const token = resolveResult.data?.tokens.find((t) => t.id === 'color.primary');
		expect(token?.value).toBe('#107C10');
		expect(token?.resolvedAt).toBe('xbox');
	});

	it('child override takes precedence', async () => {
		await tokenOverrideCommand.handler(
			{
				nodeId: 'xbox',
				tokenId: 'color.primary',
				value: '#107C10',
			},
			context,
		);
		await tokenOverrideCommand.handler(
			{
				nodeId: 'xbox-ios',
				tokenId: 'color.primary',
				value: '#FF5500',
			},
			context,
		);

		const resolveResult = await tokensResolveCommand.handler({ nodeId: 'xbox-ios' }, context);

		expect(resolveResult.success).toBe(true);
		const token = resolveResult.data?.tokens.find((t) => t.id === 'color.primary');
		expect(token?.value).toBe('#FF5500');
		expect(token?.resolvedAt).toBe('xbox-ios');
	});

	it('overrides with reason', async () => {
		const result = await tokenOverrideCommand.handler(
			{
				nodeId: 'xbox',
				tokenId: 'color.primary',
				value: '#107C10',
				reason: 'Xbox brand green override',
			},
			context,
		);

		expect(result.success).toBe(true);
	});

	// ═══════════════════════════════════════════════════════════════════════════
	// ERROR CASES
	// ═══════════════════════════════════════════════════════════════════════════

	it('fails if node does not exist', async () => {
		const result = await tokenOverrideCommand.handler(
			{
				nodeId: 'nonexistent',
				tokenId: 'color.primary',
				value: '#FF0000',
			},
			context,
		);

		expect(result.success).toBe(false);
		expect(result.error?.code).toBe('NODE_NOT_FOUND');
	});

	// ═══════════════════════════════════════════════════════════════════════════
	// REASONING TESTS
	// ═══════════════════════════════════════════════════════════════════════════

	it('includes reasoning in response', async () => {
		const result = await tokenOverrideCommand.handler(
			{
				nodeId: 'xbox',
				tokenId: 'color.primary',
				value: '#107C10',
			},
			context,
		);

		expect(result.success).toBe(true);
		expect(result.reasoning).toBeDefined();
	});

	it.each(['__proto__.polluted', 'constructor.prototype.x'])(
		"rejects token id '%s' with a validation error and stores nothing",
		async (tokenId) => {
			const result = await tokenOverrideCommand.handler(
				{ nodeId: 'xbox', tokenId, value: 'yes' },
				context,
			);

			expect(result.success).toBe(false);
			expect(result.error?.code).toBe('VALIDATION_ERROR');
			expect(await db.getOperations('xbox')).toHaveLength(0);
		},
	);

	it('omits violet-token-resolve from TOKEN_NOT_FOUND suggestion when caller lacks tokens:read', async () => {
		const { initializeCore, registry } = await import('../../index.js');
		initializeCore();
		const localDb = createMemoryDatabase();
		const rootCtx: CommandContext = {
			db: localDb,
			actor: 'root',
			scope: { key: 'root', node: null, scopes: ['*'] },
		};
		await registry.execute('violet-node-create', { id: 'client-a', name: 'A' }, rootCtx);

		const writeOnlyCtx: CommandContext = {
			db: localDb,
			actor: 'key-a-write',
			scope: { key: 'key-a-write', node: 'client-a', scopes: ['tokens:write'] },
		};
		const res = await registry.execute(
			'violet-token-override',
			{ nodeId: 'client-a', tokenId: 'color.does.not.exist', value: '#123456' },
			writeOnlyCtx,
		);
		expect(res.success).toBe(false);
		expect(res.error?.code).toBe('TOKEN_NOT_FOUND');
		expect(res.error?.suggestion).not.toContain('violet-token-resolve');
	});

	it('serializes direct token overrides and protection toggles under lockTree: true (#3633)', async () => {
		const { initializeCore, registry } = await import('../../index.js');
		initializeCore();
		const localDb = createMemoryDatabase();
		const lockCalls: Array<{ lockTree?: boolean }> = [];
		const origTx = localDb.transaction.bind(localDb);
		localDb.transaction = (fn, options) => {
			lockCalls.push(options ?? {});
			return origTx(fn, options);
		};
		const rootCtx: CommandContext = {
			db: localDb,
			actor: 'root',
			scope: { key: 'root', node: null, scopes: ['*'] },
		};
		await registry.execute('violet-node-create', { id: 'base', name: 'Base' }, rootCtx);
		await registry.execute(
			'violet-token-add',
			{ nodeId: 'base', tokenId: 'color.brand', value: '#111111' },
			rootCtx,
		);
		lockCalls.length = 0;

		await registry.execute(
			'violet-token-override',
			{ nodeId: 'base', tokenId: 'color.brand', value: '#222222' },
			rootCtx,
		);
		await registry.execute(
			'violet-node-update',
			{ id: 'base', updates: { protected: true } },
			rootCtx,
		);
		expect(lockCalls.filter((o) => o.lockTree === true).length).toBeGreaterThanOrEqual(2);
	});
});
