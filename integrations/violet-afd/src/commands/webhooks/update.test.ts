import { createMemoryDatabase } from '@lushly-dev/violet-core/engine';
import { beforeEach, describe, expect, it } from 'vitest';
import type { CommandContext } from '../registry.js';
import { webhooksGetCommand } from './get.js';
import { webhooksRegisterCommand } from './register.js';
import { webhooksUpdateCommand } from './update.js';

describe('violet-webhook-update command', () => {
	let db: ReturnType<typeof createMemoryDatabase>;
	let context: CommandContext;
	let webhookId: string;

	beforeEach(async () => {
		db = createMemoryDatabase();
		context = { db, actor: 'test', traceId: 'test-trace' };

		// Register a webhook for testing updates
		const result = await webhooksRegisterCommand.handler(
			{
				url: 'https://example.com/webhook',
				events: ['token.added'],
				description: 'Original description',
			},
			context,
		);
		webhookId = result.data!.webhook.id;
	});

	it('should update webhook URL', async () => {
		const result = await webhooksUpdateCommand.handler(
			{ id: webhookId, url: 'https://new-url.com/webhook' },
			context,
		);

		expect(result.success).toBe(true);
		expect(result.data?.url).toBe('https://new-url.com/webhook');
	});

	it('should update webhook events', async () => {
		const result = await webhooksUpdateCommand.handler(
			{ id: webhookId, events: ['node.created', 'node.deleted'] },
			context,
		);

		expect(result.success).toBe(true);
		expect(result.data?.events).toEqual(['node.created', 'node.deleted']);
	});

	it('should update webhook description', async () => {
		const result = await webhooksUpdateCommand.handler(
			{ id: webhookId, description: 'Updated description' },
			context,
		);

		expect(result.success).toBe(true);
		expect(result.data?.description).toBe('Updated description');
	});

	it('should update webhook node filter', async () => {
		const result = await webhooksUpdateCommand.handler(
			{ id: webhookId, nodeFilter: 'xbox.*' },
			context,
		);

		expect(result.success).toBe(true);
		expect(result.data?.nodeFilter).toBe('xbox.*');
	});

	it('should clear node filter with null', async () => {
		// First set a filter
		await webhooksUpdateCommand.handler({ id: webhookId, nodeFilter: 'xbox.*' }, context);

		// Then clear it
		const result = await webhooksUpdateCommand.handler(
			{ id: webhookId, nodeFilter: null },
			context,
		);

		expect(result.success).toBe(true);
		expect(result.data?.nodeFilter).toBeNull();
	});

	it('should deactivate webhook', async () => {
		const result = await webhooksUpdateCommand.handler({ id: webhookId, active: false }, context);

		expect(result.success).toBe(true);
		expect(result.data?.active).toBe(false);
	});

	it('should reactivate webhook', async () => {
		// Deactivate first
		await webhooksUpdateCommand.handler({ id: webhookId, active: false }, context);

		// Reactivate
		const result = await webhooksUpdateCommand.handler({ id: webhookId, active: true }, context);

		expect(result.success).toBe(true);
		expect(result.data?.active).toBe(true);
	});

	it('should regenerate secret when requested', async () => {
		// Get original (we don't have access to it after registration, but we can check new one is returned)
		const result = await webhooksUpdateCommand.handler(
			{ id: webhookId, regenerateSecret: true },
			context,
		);

		expect(result.success).toBe(true);
		expect(result.data?.secret).toBeDefined();
		expect(result.data?.secret?.length).toBeGreaterThanOrEqual(32);
	});

	it('should not return secret when regenerateSecret is false', async () => {
		const result = await webhooksUpdateCommand.handler(
			{ id: webhookId, description: 'New description' },
			context,
		);

		expect(result.success).toBe(true);
		expect(result.data?.secret).toBeUndefined();
	});

	it('should fail for non-existent webhook', async () => {
		const result = await webhooksUpdateCommand.handler(
			{ id: 'wh_nonexistent', description: 'Test' },
			context,
		);

		expect(result.success).toBe(false);
		expect(result.error?.code).toBe('WEBHOOK_NOT_FOUND');
	});

	it('should reject non-HTTPS URL for non-localhost', async () => {
		const result = await webhooksUpdateCommand.handler(
			{ id: webhookId, url: 'http://example.com/webhook' },
			context,
		);

		expect(result.success).toBe(false);
		expect(result.error?.code).toBe('INVALID_URL');
	});

	it('should allow localhost URL update', async () => {
		const result = await webhooksUpdateCommand.handler(
			{ id: webhookId, url: 'http://localhost:3000/webhook' },
			context,
		);

		expect(result.success).toBe(true);
		expect(result.data?.url).toBe('http://localhost:3000/webhook');
	});

	it('should update timestamp on modification', async () => {
		// Get original
		const original = await webhooksGetCommand.handler({ id: webhookId }, context);
		const originalUpdatedAt = original.data?.updatedAt;

		// Wait a tiny bit to ensure different timestamp
		await new Promise((resolve) => setTimeout(resolve, 10));

		// Update
		const result = await webhooksUpdateCommand.handler(
			{ id: webhookId, description: 'Updated' },
			context,
		);

		expect(result.success).toBe(true);
		expect(result.data?.updatedAt).not.toBe(originalUpdatedAt);
	});

	it('should update multiple fields at once', async () => {
		const result = await webhooksUpdateCommand.handler(
			{
				id: webhookId,
				url: 'https://new-url.com/webhook',
				events: ['node.created'],
				description: 'New description',
				active: false,
			},
			context,
		);

		expect(result.success).toBe(true);
		expect(result.data?.url).toBe('https://new-url.com/webhook');
		expect(result.data?.events).toEqual(['node.created']);
		expect(result.data?.description).toBe('New description');
		expect(result.data?.active).toBe(false);
	});

	it('stamps the update with the context clock (#1324)', async () => {
		const clocked: CommandContext = { ...context, now: () => Date.UTC(2026, 0, 1) };
		const result = await webhooksUpdateCommand.handler(
			{ id: webhookId, url: 'https://clocked.example.com/webhook' },
			clocked,
		);
		expect(result.success).toBe(true);
		expect((await db.getWebhook(webhookId))?.updatedAt).toBe('2026-01-01T00:00:00.000Z');
	});

	it('scopes webhook audit events by recorded nodeFilter rather than node-ID namespace', async () => {
		const { initializeCore, registry } = await import('../../index.js');
		initializeCore();
		const localDb = createMemoryDatabase();
		const rootCtx: CommandContext = {
			db: localDb,
			actor: 'root',
			scope: { key: 'root', node: null, scopes: ['*'] },
		};
		await registry.execute('violet-node-create', { id: 'base', name: 'Base' }, rootCtx);
		await registry.execute(
			'violet-node-create',
			{ id: 'client-a', name: 'A', parentId: 'base' },
			rootCtx,
		);
		await registry.execute(
			'violet-node-create',
			{ id: 'client-b', name: 'B', parentId: 'base' },
			rootCtx,
		);
		const whA = (
			await registry.execute(
				'violet-webhook-register',
				{
					name: 'Hook A',
					url: 'https://client-a.example/hook',
					events: ['token.updated'],
					nodeFilter: 'client-a',
				},
				rootCtx,
			)
		).data as { webhook: { id: string } };
		const whB = (
			await registry.execute(
				'violet-webhook-register',
				{
					name: 'Hook B',
					url: 'https://client-b.example/hook',
					events: ['token.updated'],
					nodeFilter: 'client-b',
				},
				rootCtx,
			)
		).data as { webhook: { id: string } };

		const boundCtx: CommandContext = {
			db: localDb,
			actor: 'key-a',
			scope: { key: 'key-a', node: 'client-a', scopes: ['read', 'write'] },
		};
		// Namespace collision trap: node in branch A shares branch B's webhook ID
		await registry.execute(
			'violet-node-create',
			{ id: whB.webhook.id, name: 'Collision Node', parentId: 'client-a' },
			boundCtx,
		);

		const audit = await registry.execute('violet-audit-list', {}, boundCtx);
		expect(audit.success).toBe(true);
		const events = (audit.data as { events: Array<{ eventType: string; targetNode: string }> })
			.events;
		expect(
			events.some((e) => e.eventType === 'webhook_registered' && e.targetNode === whA.webhook.id),
		).toBe(true);
		expect(
			events.some((e) => e.eventType === 'webhook_registered' && e.targetNode === whB.webhook.id),
		).toBe(false);
	});
});
