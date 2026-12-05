import { createMemoryDatabase } from '@lushly-dev/violet-core/engine';
import { beforeEach, describe, expect, it } from 'vitest';
import type { CommandContext } from '../registry.js';
import { nodeCreateCommand } from './create.js';

describe('violet-node-create command', () => {
	let db: ReturnType<typeof createMemoryDatabase>;
	let context: CommandContext;

	beforeEach(() => {
		db = createMemoryDatabase();
		context = { db, actor: 'test', traceId: 'test-trace' };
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
		const { initializeCore, registry } = await import('../../index.js');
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
});
