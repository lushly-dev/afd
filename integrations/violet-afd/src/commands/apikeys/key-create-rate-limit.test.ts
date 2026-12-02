import { describe, expect, it } from 'vitest';
import { useKeyHarness } from './keys.test-support.js';

const h = useKeyHarness();

describe('violet-key-create rateLimit', () => {
	it('takes a rate limit the service can store, and no larger', async () => {
		const most = await h.run('violet-key-create', {
			id: 'most',
			name: 'M',
			scopes: ['read'],
			rateLimit: 2_147_483_647,
		});
		expect(most.data.rateLimit).toBe(2_147_483_647);
		const over = await h.run('violet-key-create', {
			id: 'over',
			name: 'O',
			scopes: ['read'],
			rateLimit: 2_147_483_648,
		});
		expect(over.error.code).toBe('VALIDATION_ERROR');
	});
});
