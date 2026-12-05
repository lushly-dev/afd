import { describe, expect, it } from 'vitest';
import { registry } from '../registry.js';
import { ROOT, useKeyHarness } from './keys.test-support.js';

const h = useKeyHarness();

describe('the key commands name only steps the caller can take', () => {
	it('says to make a root key with the Violet CLI, not a command the service lacks', async () => {
		const star = await h.run('violet-key-create', { id: 'k', name: 'K', scopes: ['*'] });
		expect(star.error.suggestion).toContain('violet apikeys create');
		const noStore = (await registry.execute(
			'violet-key-create',
			{ id: 'k', name: 'K', scopes: ['read'] },
			{ db: h.context.db, scope: ROOT },
		)) as { error?: { code: string; suggestion?: string } };
		expect(noStore.error?.code).toBe('NOT_IMPLEMENTED');
		expect(noStore.error?.suggestion).toContain('violet apikeys create');
		expect(noStore.error?.suggestion).not.toContain('violet-key-seed');
	});
});
