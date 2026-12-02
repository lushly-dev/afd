import { describe, expect, it } from 'vitest';
import { useKeyHarness } from './keys.test-support.js';

const h = useKeyHarness();
const codes = (result: { warnings?: { code: string }[] }) =>
	(result.warnings ?? []).map((w) => w.code);

describe('violet-key-create with a binding', () => {
	it('warns only for origins (not node binding, which is enforced)', async () => {
		const bound = await h.run('violet-key-create', {
			id: 'b',
			name: 'B',
			node: 'client-a',
			scopes: ['read'],
		});
		expect(codes(bound)).not.toContain('BINDING_NOT_ENFORCED');
		const page = await h.run('violet-key-create', {
			id: 'p',
			name: 'P',
			scopes: ['tokens:read'],
			origins: ['https://a.example'],
		});
		expect(codes(page)).toContain('BINDING_NOT_ENFORCED');
		const plain = await h.run('violet-key-create', { id: 'c', name: 'C', scopes: ['tokens:read'] });
		expect(codes(plain)).not.toContain('BINDING_NOT_ENFORCED');
	});
});
