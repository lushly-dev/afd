import { describe, expect, it } from 'vitest';
import { useKeyHarness } from './keys.test-support.js';

const h = useKeyHarness();

describe('violet-key-revoke on the calling key', () => {
	it('refuses, so the deployment keeps a key that can manage keys', async () => {
		const result = await h.run('violet-key-revoke', { id: 'root' });
		expect(result.error.code).toBe('CONFLICT');
		expect(result.error.suggestion).toContain('violet apikeys create');
	});
});
