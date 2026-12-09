import { parseAuditTime } from '@lushly-dev/violet-core/analysis';
import { createMemoryDatabase } from '@lushly-dev/violet-core/engine';
import type { AuditEvent } from '@lushly-dev/violet-core/types';
import { beforeEach, describe, expect, it } from 'vitest';
import { nodeCreateCommand } from '../node/create.js';
import type { CommandContext } from '../registry.js';
import { tokenAddCommand } from '../token/add.js';
import { tokenOverrideCommand } from '../token/override.js';
import { auditListCommand } from './list.js';

async function list(context: CommandContext, input = {}) {
	const result = await auditListCommand.handler(input, context);
	if (!result.success || !result.data) throw new Error(result.error?.message);
	return result.data;
}

describe('parseAuditTime', () => {
	const now = Date.parse('2026-10-27T12:00:00.000Z');

	it('reads spans back from now', () => {
		expect(parseAuditTime('30d', now)).toBe('2026-09-27T12:00:00.000Z');
		expect(parseAuditTime('12h', now)).toBe('2026-10-27T00:00:00.000Z');
		expect(parseAuditTime('2W', now)).toBe('2026-10-13T12:00:00.000Z');
	});

	it('reads dates and times, and rejects anything else', () => {
		expect(parseAuditTime('2026-10-01', now)).toBe('2026-10-01T00:00:00.000Z');
		expect(parseAuditTime('2026-10-01T09:30:00+02:00', now)).toBe('2026-10-01T07:30:00.000Z');
		expect(parseAuditTime('last week', now)).toBeNull();
		expect(parseAuditTime('30x', now)).toBeNull();
	});
});

describe('violet-audit-list command', () => {
	let context: CommandContext;

	beforeEach(async () => {
		context = { db: createMemoryDatabase(), actor: 'alice', traceId: 'test-trace' };
		await nodeCreateCommand.handler({ name: 'global', parentId: null, type: 'root' }, context);
		await nodeCreateCommand.handler({ name: 'xbox', parentId: 'global', type: 'product' }, context);
		await nodeCreateCommand.handler(
			{ name: 'xbox-dark', parentId: 'xbox', type: 'theme' },
			context,
		);
		await tokenAddCommand.handler(
			{ nodeId: 'global', tokenId: 'color.primary', value: '#0066CC' },
			context,
		);
		const bob = { ...context, actor: 'bob' };
		await tokenOverrideCommand.handler(
			{ nodeId: 'xbox', tokenId: 'color.primary', value: '#107C10', reason: 'brand' },
			bob,
		);
		await tokenOverrideCommand.handler(
			{ nodeId: 'xbox-dark', tokenId: 'color.primary', value: '#52B043' },
			bob,
		);
	});

	it('lists every event newest first with values parsed', async () => {
		const data = await list(context);

		expect(data.summary.total).toBe(6);
		expect(data.summary.byType).toEqual({ node_created: 3, token_created: 1, token_updated: 2 });
		// Events written in the same millisecond keep the order they were written in
		expect(data.events.map((event) => `${event.eventType} ${event.targetNode}`)).toEqual([
			'token_updated xbox-dark',
			'token_updated xbox',
			'token_created global',
			'node_created xbox-dark',
			'node_created xbox',
			'node_created global',
		]);
		expect(data.events[0]).toMatchObject({
			actor: 'bob',
			targetToken: 'color.primary',
			oldValue: '#107C10',
			newValue: '#52B043',
			metadata: { oldValueFrom: 'xbox', inherited: true },
		});
		// A first override records the value it replaced, inherited from global
		expect(data.events[1]).toMatchObject({
			oldValue: '#0066CC',
			newValue: '#107C10',
			metadata: { reason: 'brand', oldValueFrom: 'global', inherited: true },
		});
		expect(data.page).toEqual({ offset: 0, limit: 50, returned: 6, nextOffset: null });
	});

	it('filters by node, optionally with its subtree', async () => {
		const own = await list(context, { nodeId: 'xbox' });
		expect(own.events.map((event) => event.eventType).sort()).toEqual([
			'node_created',
			'token_updated',
		]);

		const subtree = await list(context, { nodeId: 'xbox', subtree: true });
		expect(subtree.summary.nodes).toEqual(['xbox', 'xbox-dark']);
		expect(subtree.summary.total).toBe(4);
	});

	it('filters by token, event type and actor', async () => {
		const data = await list(context, {
			tokenId: 'color.primary',
			eventTypes: ['token_updated'],
			actor: 'bob',
		});
		expect(data.events.map((event) => event.targetNode).sort()).toEqual(['xbox', 'xbox-dark']);
	});

	it('counts events per day across every page', async () => {
		const extra: AuditEvent = {
			id: 'old',
			timestamp: '2026-01-15T10:00:00.000Z',
			eventType: 'node_updated',
			actor: 'carol',
			targetNode: 'xbox',
			targetToken: null,
			oldValue: null,
			newValue: null,
			metadata: null,
		};
		await context.db.addAuditEvent(extra);

		const data = await list(context, { limit: 2 });
		const today = new Date().toISOString().slice(0, 10);
		expect(data.days).toEqual([
			{ date: '2026-01-15', count: 1, byType: { node_updated: 1 } },
			{ date: today, count: 6, byType: { node_created: 3, token_created: 1, token_updated: 2 } },
		]);
		expect(data.page).toEqual({ offset: 0, limit: 2, returned: 2, nextOffset: 2 });

		const last = await list(context, { limit: 2, offset: 6 });
		expect(last.events.map((event) => event.id)).toEqual(['old']);
		expect(last.page.nextOffset).toBeNull();
	});

	it('applies a time range given as spans or dates', async () => {
		await context.db.addAuditEvent({
			id: 'old',
			timestamp: '2026-01-15T10:00:00.000Z',
			eventType: 'node_updated',
			actor: 'carol',
			targetNode: 'xbox',
			targetToken: null,
			oldValue: null,
			newValue: null,
			metadata: null,
		});

		const recent = await list(context, { since: '30d' });
		expect(recent.summary.total).toBe(6);
		expect(recent.summary.since).toMatch(/^\d{4}-\d{2}-\d{2}T/);

		const january = await list(context, { since: '2026-01-01', until: '2026-02-01' });
		expect(january.events.map((event) => event.id)).toEqual(['old']);
		expect(january.summary).toMatchObject({
			since: '2026-01-01T00:00:00.000Z',
			until: '2026-02-01T00:00:00.000Z',
		});
	});

	it('counts a span back from an injected clock, not the wall clock (#4228)', async () => {
		await context.db.addAuditEvent({
			id: 'old',
			timestamp: '2026-01-15T10:00:00.000Z',
			eventType: 'node_updated',
			actor: 'carol',
			targetNode: 'xbox',
			targetToken: null,
			oldValue: null,
			newValue: null,
			metadata: null,
		});
		// The host's clock reads 2026-01-20, whatever the wall clock says
		const clocked = { ...context, now: () => Date.parse('2026-01-20T12:00:00.000Z') };
		const week = await list(clocked, { since: '7d', until: '1d' });
		expect(week.events.map((event) => event.id)).toEqual(['old']);
		expect(week.summary).toMatchObject({
			since: '2026-01-13T12:00:00.000Z',
			until: '2026-01-19T12:00:00.000Z',
		});
	});

	it('rejects an unreadable time and an unknown subtree', async () => {
		const badTime = await auditListCommand.handler({ since: 'yesterday' }, context);
		expect(badTime.error?.code).toBe('VALIDATION_ERROR');
		expect(badTime.error?.message).toContain("since 'yesterday'");

		const badNode = await auditListCommand.handler({ nodeId: 'nope', subtree: true }, context);
		expect(badNode.error?.code).toBe('NODE_NOT_FOUND');

		// Without subtree, an unknown node is just one with no history
		expect((await list(context, { nodeId: 'nope' })).summary.total).toBe(0);
	});

	it('withholds from a bound reader an old value holding a reference, on a record made before its origin was kept (#3929)', async () => {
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
		// An older record: no oldValueWrittenAt, and an old value naming a token outside the branch
		await localDb.addAuditEvent({
			id: 'legacy',
			timestamp: '2026-11-01T00:00:00.000Z',
			eventType: 'token_updated',
			actor: 'root',
			targetNode: 'client-a',
			targetToken: 'color.a.points',
			oldValue: JSON.stringify('{color.b.legacy-secret}'),
			newValue: JSON.stringify('#000000'),
			metadata: JSON.stringify({ oldValueFrom: 'client-a', inherited: false }),
		});

		const boundCtx: CommandContext = {
			db: localDb,
			actor: 'key-a',
			scope: { key: 'key-a', node: 'client-a', scopes: ['read'] },
		};
		const bound = await registry.execute('violet-audit-list', {}, boundCtx);
		expect(bound.success).toBe(true);
		expect(JSON.stringify(bound.data)).not.toContain('legacy-secret');
		const entry = (bound.data as { events: Array<{ id: string; oldValue?: unknown }> }).events.find(
			(event) => event.id === 'legacy',
		);
		expect(entry?.oldValue).toEqual({ unresolvedReference: true });

		const root = await registry.execute('violet-audit-list', {}, rootCtx);
		expect(JSON.stringify(root.data)).toContain('legacy-secret');
	});

	it('redacts metadata.oldValueFrom when overriding a sibling-supplied included token', async () => {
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
		await registry.execute(
			'violet-token-add',
			{ nodeId: 'client-b', tokenId: 'color.b.only', value: '#ff00ff' },
			rootCtx,
		);
		await registry.execute(
			'violet-node-create',
			{ id: 'client-a-web', name: 'A Web', parentId: 'client-a', includes: ['client-b'] },
			rootCtx,
		);

		const boundCtx: CommandContext = {
			db: localDb,
			actor: 'key-a',
			scope: { key: 'key-a', node: 'client-a', scopes: ['read', 'write'] },
		};
		await registry.execute(
			'violet-token-override',
			{ nodeId: 'client-a-web', tokenId: 'color.b.only', value: '#998877' },
			boundCtx,
		);

		const audit = await registry.execute('violet-audit-list', {}, boundCtx);
		expect(audit.success).toBe(true);
		expect(JSON.stringify(audit)).not.toContain('client-b');
	});
});
