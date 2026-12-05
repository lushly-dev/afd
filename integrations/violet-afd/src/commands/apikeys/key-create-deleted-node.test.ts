import { describe, expect, it } from 'vitest';
import { useKeyHarness } from './keys.test-support.js';

const h = useKeyHarness();

describe('a deleted node', () => {
	it('is refused as a binding and as a filter, as a missing node is', async () => {
		await h.run('violet-node-delete', { id: 'client-b' });
		const created = await h.run('violet-key-create', {
			id: 'k',
			name: 'K',
			node: 'client-b',
			scopes: ['read'],
		});
		expect(created.error.code).toBe('NODE_NOT_FOUND');
		expect(created.error.suggestion).toContain('violet-node-list');
		const listed = await h.run('violet-key-list', { node: 'client-b' });
		expect(listed.error.code).toBe('NODE_NOT_FOUND');
	});
});
