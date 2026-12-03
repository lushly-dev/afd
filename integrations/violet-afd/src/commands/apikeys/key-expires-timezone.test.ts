/**
 * Regression test for explicit-timezone `expiresAt` validation and canonical
 * UTC normalization across seed parsing and key creation (#3785).
 */

import { describe, expect, it } from 'vitest';
import { registry } from '../registry.js';
import { selectApiKeySeeds } from './keys.js';
import { ROOT, useKeyHarness } from './keys.test-support.js';

describe('API key expiresAt explicit timezone and canonical UTC (#3785)', () => {
	const harness = useKeyHarness();

	it('rejects timezone-less expiresAt in VIOLET_API_KEYS_JSON and normalizes offsets to UTC', () => {
		const raw = JSON.stringify([
			{
				token: 'a'.repeat(64),
				data: {
					id: 'offset-key',
					name: 'Offset Key',
					createdAt: '2026-12-01T00:00:00.000Z',
					scopes: ['tokens:read'],
					expiresAt: '2099-01-01T02:00:00+02:00',
				},
			},
			{
				token: 'b'.repeat(64),
				data: {
					id: 'no-tz-key',
					name: 'No TZ Key',
					createdAt: '2026-12-01T00:00:00.000Z',
					scopes: ['tokens:read'],
					expiresAt: '2099-01-01T00:00:00',
				},
			},
		]);

		const result = selectApiKeySeeds(raw);
		expect(result.accepted).toHaveLength(1);
		expect(result.accepted[0]?.data.expiresAt).toBe('2099-01-01T00:00:00.000Z');
		expect(result.issues).toEqual([
			expect.objectContaining({
				code: 'INVALID_EXPIRES_AT',
				entry: 2,
				keyId: 'no-tz-key',
			}),
		]);
	});

	it('rejects timezone-less expiresAt in violet-key-create and normalizes offsets to UTC', async () => {
		const ctx = { ...harness.context, actor: 'root', scope: ROOT };

		const rejected = await registry.execute(
			'violet-key-create',
			{
				id: 'no-tz',
				name: 'No TZ',
				scopes: ['tokens:read'],
				expiresAt: '2099-01-01T00:00:00',
			},
			ctx,
		);
		expect(rejected.success).toBe(false);
		expect(rejected.error?.code).toBe('VALIDATION_ERROR');

		const accepted = await registry.execute(
			'violet-key-create',
			{
				id: 'offset-created',
				name: 'Offset Created',
				scopes: ['tokens:read'],
				expiresAt: '2099-01-01T02:00:00+02:00',
			},
			ctx,
		);
		expect(accepted.success).toBe(true);
		expect(accepted.data.expiresAt).toBe('2099-01-01T00:00:00.000Z');
	});
});
