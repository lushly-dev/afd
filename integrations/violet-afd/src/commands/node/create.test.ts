import { createMemoryDatabase } from '@lushly-dev/violet-core/engine';
import { beforeEach, describe, expect, it } from 'vitest';
import { initializeCore, registry } from '../../index.js';
import type { CommandContext } from '../registry.js';
import { nodeCreateCommand } from './create.js';

describe('violet-node-create command', () => {
	let db: ReturnType<typeof createMemoryDatabase>;
	let context: CommandContext;

	beforeEach(() => {
		db = createMemoryDatabase();
		context = { db, actor: 'test', traceId: 'test-trace' };
	});

	it('persists a description through violet-node-create', async () => {
		initializeCore();
		const result = await registry.execute(
			'violet-node-create',
			{ name: 'Shop', description: 'Tokens for the shop' },
			context,
		);
		expect(result.data).toMatchObject({ node: { description: 'Tokens for the shop' } });
		expect((await db.getNode('shop'))?.description).toBe('Tokens for the shop');
	});

	it('should create a root node', async () => {
		const result = await nodeCreateCommand.handler(
			{
				name: 'global-base',
				type: 'root',
				parentId: null,
			},
			context,
		);

		expect(result.success).toBe(true);
		expect(result.data?.node.name).toBe('global-base');
		expect(result.data?.node.type).toBe('root');
		expect(result.data?.node.parentId).toBeNull();
	});

	it('should create a child node', async () => {
		// First create parent
		await nodeCreateCommand.handler({ name: 'global-base', type: 'root', parentId: null }, context);

		// Then create child
		const result = await nodeCreateCommand.handler(
			{
				name: 'xbox',
				type: 'product',
				parentId: 'global-base',
			},
			context,
		);

		expect(result.success).toBe(true);
		expect(result.data?.node.parentId).toBe('global-base');
	});

	it('should fail if parent does not exist', async () => {
		const result = await nodeCreateCommand.handler(
			{
				name: 'orphan',
				type: 'product',
				parentId: 'nonexistent',
			},
			context,
		);

		expect(result.success).toBe(false);
		expect(result.error?.code).toBe('INVALID_PARENT');
	});

	it('should fail if node already exists', async () => {
		await nodeCreateCommand.handler({ name: 'global-base', type: 'root', parentId: null }, context);

		const result = await nodeCreateCommand.handler(
			{ name: 'global-base', type: 'root', parentId: null },
			context,
		);

		expect(result.success).toBe(false);
		expect(result.error?.code).toBe('NODE_ALREADY_EXISTS');
	});

	it('should generate ID from name', async () => {
		const result = await nodeCreateCommand.handler(
			{
				name: 'My Cool Product',
				type: 'product',
				parentId: null,
			},
			context,
		);

		expect(result.success).toBe(true);
		expect(result.data?.node.id).toBe('my-cool-product');
	});

	it('should use provided ID', async () => {
		const result = await nodeCreateCommand.handler(
			{
				id: 'custom-id',
				name: 'My Product',
				type: 'product',
				parentId: null,
			},
			context,
		);

		expect(result.success).toBe(true);
		expect(result.data?.node.id).toBe('custom-id');
	});

	it('should support includes', async () => {
		// Create include targets first
		await nodeCreateCommand.handler(
			{ name: 'accessibility', type: 'shared', parentId: null },
			context,
		);

		const result = await nodeCreateCommand.handler(
			{
				name: 'my-app',
				type: 'product',
				parentId: null,
				includes: ['accessibility'],
			},
			context,
		);

		expect(result.success).toBe(true);
		expect(result.data?.node.includes).toContain('accessibility');
	});

	it('should fail if include does not exist', async () => {
		const result = await nodeCreateCommand.handler(
			{
				name: 'my-app',
				type: 'product',
				parentId: null,
				includes: ['nonexistent'],
			},
			context,
		);

		expect(result.success).toBe(false);
		expect(result.error?.code).toBe('NODE_NOT_FOUND');
	});

	it('rejects empty string node references in bound violet-node-create and violet-webhook-register/update', async () => {
		initializeCore();
		const rootCtx: CommandContext = {
			db,
			actor: 'root',
			scope: { key: 'root', node: null, scopes: ['*'] },
		};
		await registry.execute('violet-node-create', { id: 'client-a', name: 'Client A' }, rootCtx);
		const wh = await registry.execute(
			'violet-webhook-register',
			{
				name: 'Hook A',
				url: 'https://client-a.example/hook',
				events: ['token.updated'],
				nodeFilter: 'client-a',
			},
			rootCtx,
		);
		const whId = (wh.data as { webhook: { id: string } }).webhook.id;
		const boundCtx: CommandContext = {
			db,
			actor: 'key-a',
			scope: { key: 'key-a', node: 'client-a', scopes: ['read', 'write'] },
		};

		const emptyParent = await registry.execute(
			'violet-node-create',
			{ id: 'escaped-node', name: 'Escaped', parentId: '' },
			boundCtx,
		);
		expect(emptyParent.success).toBe(false);
		expect(await db.getNode('escaped-node')).toBeNull();

		const emptyWh = await registry.execute(
			'violet-webhook-register',
			{
				name: 'Escaped Hook',
				url: 'https://client-a.example/escaped',
				events: ['token.updated'],
				nodeFilter: '',
			},
			boundCtx,
		);
		expect(emptyWh.success).toBe(false);

		const emptyUpdate = await registry.execute(
			'violet-webhook-update',
			{ id: whId, nodeFilter: '' },
			boundCtx,
		);
		expect(emptyUpdate.success).toBe(false);
	});

	it('called directly from a node-bound key, refuses a parent, include or replacement outside the branch as a missing node', async () => {
		for (const [id, parentId] of [
			['base', null],
			['client-a', 'base'],
			['client-b', 'base'],
		] as const) {
			await nodeCreateCommand.handler({ id, name: id, parentId }, context);
		}
		for (const scopes of [['nodes:write', 'nodes:read'], ['nodes:write']]) {
			// No cached boundScope: the handler resolves the key's branch itself
			const bound: CommandContext = {
				db,
				actor: 'key-a',
				scope: { key: 'key-a', node: 'client-a', scopes },
			};
			const expected = {
				code: 'NODE_NOT_FOUND',
				message: "Node '<id>' not found",
				suggestion: scopes.includes('nodes:read')
					? "Use 'violet-node-list' to see available nodes"
					: 'Check the node id and try again',
				retryable: false,
			};
			for (const ref of ['client-b', 'base', 'gone']) {
				for (const input of [
					{ name: 'x', parentId: ref },
					{ name: 'x', includes: [ref] },
					{ name: 'x', replacedBy: ref },
				]) {
					const result = await nodeCreateCommand.handler(input, bound);
					expect(JSON.parse(JSON.stringify(result.error).replaceAll(ref, '<id>'))).toEqual(
						expected,
					);
				}
			}
			expect((await db.listNodes()).map((n) => n.id).sort()).toEqual([
				'base',
				'client-a',
				'client-b',
			]);
		}
		const own = await nodeCreateCommand.handler(
			{ name: 'web' },
			{ db, actor: 'key-a', scope: { key: 'key-a', node: 'client-a', scopes: ['nodes:write'] } },
		);
		expect(own.data?.node).toMatchObject({ id: 'client-a.web', parentId: 'client-a' });
	});

	it('serializes violet-node-create and violet-import-tree under lockTree: true (#3633)', async () => {
		initializeCore();
		const lockCalls: Array<{ lockTree?: boolean }> = [];
		const origTx = db.transaction.bind(db);
		db.transaction = (fn, options) => {
			lockCalls.push(options ?? {});
			return origTx(fn, options);
		};
		const rootCtx: CommandContext = {
			db,
			actor: 'root',
			scope: { key: 'root', node: null, scopes: ['*'] },
		};
		const created = await registry.execute(
			'violet-node-create',
			{ id: 'locked-root', name: 'Locked Root' },
			rootCtx,
		);
		expect(created.success).toBe(true);
		const imported = await registry.execute(
			'violet-import-tree',
			{
				files: [
					{
						name: 'imported-root.tokens.json',
						content: '{"color":{"bg":{"$value":"#FFFFFF","$type":"color"}}}',
					},
				],
			},
			rootCtx,
		);
		expect(imported.success).toBe(true);
		expect(lockCalls.filter((o) => o.lockTree === true).length).toBeGreaterThanOrEqual(2);
	});
});
