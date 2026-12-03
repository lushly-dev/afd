import { describe, expect, it } from 'vitest';
import { initializeCore, registry } from '../index.js';

describe('CommandRegistry mutation metadata', () => {
	it('declares explicit boolean mutation metadata on every registered command', () => {
		initializeCore();
		const listed = registry.list();
		expect(listed.length).toBeGreaterThan(0);

		for (const meta of listed) {
			expect(typeof meta.mutation, `${meta.name} in registry.list()`).toBe('boolean');
			const def = registry.get(meta.name);
			expect(def?.mutation, `${meta.name} in registry.get()`).toBe(meta.mutation);
		}

		for (const mutating of [
			'analyze.snapshot',
			'constraints.set',
			'import.json',
			'import.tree',
			'node.create',
			'node.delete',
			'node.update',
			'specimen.set',
			'token.add',
			'token.copy',
			'token.override',
			'token.remove',
			'token.reset',
			'token.subtract',
			'webhooks.delete',
			'webhooks.register',
			'webhooks.test',
			'webhooks.update',
		]) {
			expect(registry.get(mutating)?.mutation, mutating).toBe(true);
		}

		for (const readOnly of [
			'analyze.health',
			'analyze.violations',
			'apikeys.create',
			'changes.impact',
			'export',
			'export.tree',
			'export.record',
			'import.validate',
			'node.list',
			'tokens.resolve',
		]) {
			expect(registry.get(readOnly)?.mutation, readOnly).toBe(false);
		}
	});

	it('enforces command resource scopes in registry.execute so read-only bound keys cannot mutate', async () => {
		const { createMemoryDatabase } = await import('@lushly-dev/violet-core/engine');
		initializeCore();
		const db = createMemoryDatabase();
		const rootCtx = { db, actor: 'root', scope: { key: 'root', node: null, scopes: ['*'] } };
		await registry.execute('node.create', { id: 'client-a', name: 'Client A' }, rootCtx);
		await registry.execute(
			'node.create',
			{ id: 'client-a-web', name: 'Client A Web', parentId: 'client-a' },
			rootCtx,
		);

		const readOnlyCtx = {
			db,
			actor: 'key-a-read',
			scope: { key: 'key-a-read', node: 'client-a', scopes: ['read'] },
		};
		for (const [command, input] of [
			['node.delete', { id: 'client-a-web' }],
			['node.create', { id: 'client-a-ro', name: 'RO' }],
			['token.add', { nodeId: 'client-a', tokenId: 'color.ro', value: '#000000' }],
		] as const) {
			const res = await registry.execute(command, input, readOnlyCtx);
			expect({ command, success: res.success, code: res.error?.code }).toEqual({
				command,
				success: false,
				code: 'INSUFFICIENT_SCOPE',
			});
		}
		expect((await db.getNode('client-a-web'))?.deletedAt).toBeNull();
	});
});
