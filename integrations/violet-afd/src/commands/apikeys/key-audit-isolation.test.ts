/**
 * Regression test for isolating API key audit events from node/subtree audit
 * queries even when a node ID literally starts with `key:` (#3819).
 */

import { describe, expect, it } from 'vitest';
import { registry } from '../registry.js';
import { ROOT, useKeyHarness } from './keys.test-support.js';

describe('API key audit isolation from node-filtered queries (#3819)', () => {
	const harness = useKeyHarness();

	it('excludes key lifecycle events from node and subtree audit queries even if a node id is literally key:<id>', async () => {
		const rootCtx = { ...harness.context, actor: 'root', scope: ROOT };

		const collidingNode = await registry.execute(
			'violet-node-create',
			{ id: 'key:client-a', name: 'Colliding Node', parentId: 'base' },
			rootCtx,
		);
		expect(collidingNode.success).toBe(true);

		const created = await registry.execute(
			'violet-key-create',
			{ id: 'client-a', name: 'Client A key', scopes: ['tokens:read'] },
			rootCtx,
		);
		expect(created.success).toBe(true);
		const revoked = await registry.execute('violet-key-revoke', { id: 'client-a' }, rootCtx);
		expect(revoked.success).toBe(true);

		const nodeAudit = await registry.execute(
			'violet-audit-list',
			{ nodeId: 'key:client-a' },
			rootCtx,
		);
		expect(nodeAudit.success).toBe(true);
		expect(nodeAudit.data.summary.total).toBe(1);
		expect(nodeAudit.data.events.map((e: { eventType: string }) => e.eventType)).toEqual([
			'node_created',
		]);
		expect(nodeAudit.data.summary.byType).toEqual({ node_created: 1 });

		const subtreeAudit = await registry.execute(
			'violet-audit-list',
			{ nodeId: 'base', subtree: true },
			rootCtx,
		);
		expect(subtreeAudit.success).toBe(true);
		expect(subtreeAudit.data.summary.byType.api_key_created).toBeUndefined();
		expect(subtreeAudit.data.summary.byType.api_key_revoked).toBeUndefined();

		const explicitKeyOnNode = await registry.execute(
			'violet-audit-list',
			{ nodeId: 'key:client-a', eventTypes: ['api_key_created', 'api_key_revoked'] },
			rootCtx,
		);
		expect(explicitKeyOnNode.success).toBe(true);
		expect(explicitKeyOnNode.data.summary.total).toBe(0);
		expect(explicitKeyOnNode.data.events).toEqual([]);
	});
});
