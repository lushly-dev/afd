import { describe, expect, it } from 'vitest';
import { useKeyHarness } from './keys.test-support.js';

const h = useKeyHarness();
const codes = (result: { warnings?: { code: string }[] }) =>
	(result.warnings ?? []).map((w) => w.code);

describe('violet-key-create with a binding', () => {
	it("warns that a page's key is public and says what the origin check is not", async () => {
		const bound = await h.run('violet-key-create', {
			id: 'b',
			name: 'B',
			node: 'client-a',
			scopes: ['read'],
		});
		expect(codes(bound)).not.toContain('PAGE_KEY');
		const page = await h.run('violet-key-create', {
			id: 'p',
			name: 'P',
			node: 'client-a',
			scopes: ['theme:read'],
			origins: ['https://a.example'],
		});
		expect(page.success).toBe(true);
		expect(codes(page)).toEqual(['PAGE_KEY']);
		const warning = (page.warnings ?? []).find((w: { code: string }) => w.code === 'PAGE_KEY');
		expect(warning?.message).toContain('not authentication');
		// Origins are enforced now (phase B3), so nothing says they are not
		expect(codes(page)).not.toContain('BINDING_NOT_ENFORCED');
		const plain = await h.run('violet-key-create', { id: 'c', name: 'C', scopes: ['tokens:read'] });
		expect(codes(plain)).not.toContain('PAGE_KEY');
	});

	it("tells the maker to put a page's key in the page, not in a secret store", async () => {
		const page = await h.run('violet-key-create', {
			id: 'p',
			name: 'P',
			node: 'client-a',
			scopes: ['theme:read'],
			origins: ['https://a.example'],
		});
		expect(page.success).toBe(true);
		// The warning says every visitor can read it, so the reasoning must not ask to keep it secret
		expect(page.reasoning).not.toContain('secret store');
		expect(page.reasoning).toContain('every visitor can read it');
		const plain = await h.run('violet-key-create', { id: 'c', name: 'C', scopes: ['tokens:read'] });
		expect(plain.reasoning).toContain('secret store');
	});
});
