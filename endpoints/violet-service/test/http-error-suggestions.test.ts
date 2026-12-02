/**
 * Errors the service raises itself (a missing or refused key, a failing key store) carry a
 * suggestion, as command errors do (#3716).
 */

import { createMemoryKeyStore, generateKeyToken } from '@lushly-dev/violet-afd/worker';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { initializeApiCore } from '../src/core.js';
import { resetDatabase } from '../src/middleware/context.js';
import { INTERNAL_ERROR_SUGGESTION } from '../src/respond.js';

beforeAll(() => {
	initializeApiCore();
});

afterEach(async () => {
	await resetDatabase();
});

describe('errors the service raises itself', () => {
	it('tell a caller with an unknown or revoked key what to do', async () => {
		const app = createApp();
		const res = await app.request(
			'/api/v1/nodes',
			{ headers: { 'X-API-Key': generateKeyToken() } },
			{ ENVIRONMENT: 'production', USE_MEMORY_DATABASE: true, KEY_STORE: createMemoryKeyStore() },
		);
		expect(res.status).toBe(401);
		const body = (await res.json()) as { error: { suggestion?: string } };
		expect(body.error.suggestion).toContain('root key');
	});

	it('mask a failing key store as a 500 that says what to do', async () => {
		const app = createApp();
		const keys = createMemoryKeyStore();
		const res = await app.request(
			'/api/v1/nodes',
			{ headers: { 'X-API-Key': generateKeyToken() } },
			{
				ENVIRONMENT: 'production',
				USE_MEMORY_DATABASE: true,
				KEY_STORE: {
					...keys,
					async findByTokenHash() {
						throw new Error('connection reset');
					},
				},
			},
		);
		expect(res.status).toBe(500);
		const body = (await res.json()) as { error: { code: string; suggestion?: string } };
		expect(body.error.code).toBe('INTERNAL_ERROR');
		expect(body.error.suggestion).toBe(INTERNAL_ERROR_SUGGESTION);
	});
});
