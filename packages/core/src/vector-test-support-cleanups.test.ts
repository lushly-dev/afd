/**
 * `useCleanups` runs every cleanup when one throws, so a failing close leaks no server (#3156;
 * the shared helpers' other cases are in `vector-test-support.test.ts`).
 */
import { describe, expect, it } from 'vitest';
import { runCleanups } from '../test-support/mcp-http.js';

describe('runCleanups', () => {
	it('runs every cleanup, last first, and rethrows the first error', async () => {
		const ran: string[] = [];
		await expect(
			runCleanups([
				() => ran.push('server'),
				() => {
					ran.push('client');
					throw new Error('close failed');
				},
				() => ran.push('last'),
			])
		).rejects.toThrow('close failed');
		expect(ran).toEqual(['last', 'client', 'server']);
	});
});
