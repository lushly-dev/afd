import { describe, expect, it } from 'vitest';
import { registry } from '../registry.js';
import { ROOT, useKeyHarness } from './keys.test-support.js';
import type { KeyStore } from './store.js';

const h = useKeyHarness();

describe('a key store that fails', () => {
	it('answers INTERNAL_ERROR with a way to recover', async () => {
		const failing: KeyStore = {
			...h.keys,
			async list() {
				throw new Error('connection reset');
			},
		};
		const result = (await registry.execute(
			'violet-key-list',
			{},
			{ ...h.context, keys: failing, scope: ROOT },
		)) as { error?: { code: string; suggestion?: string } };
		expect(result.error?.code).toBe('INTERNAL_ERROR');
		expect(result.error?.suggestion).toContain('violet-key-list');
	});
});
