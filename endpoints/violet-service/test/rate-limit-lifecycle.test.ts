/**
 * The rate limit's lifecycle, with a fixed clock and storage reset before and after every case
 * (#5322): a key's window fills, refuses with Retry-After, and opens again exactly when it ends;
 * `resetDatabase()` forgets every in-memory window; and on a disposable Postgres database the
 * Neon store counts, rolls over and resets the rows of `api_rate_limits` the same way.
 */
import { createNeonPostgresClient } from '@lushly-dev/violet-core/neon';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { resetDatabase } from '../src/middleware/context.js';
import { runNeonMigrations } from '../src/storage/migrations.js';
import { createNeonRateLimitStore } from '../src/storage/neon.js';
import type { ApiKeyData, ApiKeyStore, Bindings } from '../src/types.js';
import { baseTestNeonUrl, withDisposableDatabase } from './disposable-postgres.test-support.js';

const WINDOW_MS = 60_000;
/** A fixed instant on a window boundary, so every count below is exact. */
const T0 = Date.UTC(2026, 11, 16, 12, 0, 0);

function keyStore(keys: Record<string, Partial<ApiKeyData>>): ApiKeyStore {
	return {
		async getByToken(token) {
			const data = keys[token];
			if (!data) return null;
			return {
				id: token,
				name: token,
				createdAt: new Date(T0).toISOString(),
				scopes: ['nodes:read'],
				...data,
			};
		},
	};
}

const memoryEnv = (keys: Record<string, Partial<ApiKeyData>>): Bindings => ({
	ENVIRONMENT: 'production',
	USE_MEMORY_DATABASE: true,
	API_KEYS: keyStore(keys),
});

function list(app: ReturnType<typeof createApp>, token: string, env: Bindings) {
	return app.request('/api/v1/nodes', { headers: { 'X-API-Key': token } }, env);
}

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(T0);
	await resetDatabase();
});

afterEach(async () => {
	await resetDatabase();
	vi.useRealTimers();
});

describe('rate limit lifecycle in memory', () => {
	const app = createApp();

	it('fills a window, refuses with Retry-After, and opens again when the window ends', async () => {
		const env = memoryEnv({ 'lifecycle-key': { rateLimit: 2 } });
		const reset = String((T0 + WINDOW_MS) / 1000);

		const first = await list(app, 'lifecycle-key', env);
		expect(first.status).toBe(200);
		expect(first.headers.get('X-RateLimit-Limit')).toBe('2');
		expect(first.headers.get('X-RateLimit-Remaining')).toBe('1');
		expect(first.headers.get('X-RateLimit-Reset')).toBe(reset);

		expect((await list(app, 'lifecycle-key', env)).headers.get('X-RateLimit-Remaining')).toBe('0');

		const refused = await list(app, 'lifecycle-key', env);
		expect(refused.status).toBe(429);
		expect(refused.headers.get('Retry-After')).toBe('60');
		expect(refused.headers.get('X-RateLimit-Remaining')).toBe('0');
		expect((await refused.json()).error.code).toBe('RATE_LIMITED');

		vi.setSystemTime(T0 + 45_000);
		const later = await list(app, 'lifecycle-key', env);
		expect(later.status).toBe(429);
		expect(later.headers.get('Retry-After')).toBe('15');

		// A client that waits exactly Retry-After is served from a fresh window.
		vi.setSystemTime(T0 + WINDOW_MS);
		const reopened = await list(app, 'lifecycle-key', env);
		expect(reopened.status).toBe(200);
		expect(reopened.headers.get('X-RateLimit-Remaining')).toBe('1');
		expect(reopened.headers.get('X-RateLimit-Reset')).toBe(String((T0 + 2 * WINDOW_MS) / 1000));
	});

	it('keeps each key in its own window', async () => {
		const env = memoryEnv({ 'key-a': { rateLimit: 1 }, 'key-b': { rateLimit: 1 } });
		expect((await list(app, 'key-a', env)).status).toBe(200);
		expect((await list(app, 'key-a', env)).status).toBe(429);
		expect((await list(app, 'key-b', env)).status).toBe(200);
	});

	it('starts every window over after resetDatabase()', async () => {
		const env = memoryEnv({ 'teardown-key': { rateLimit: 1 } });
		expect((await list(app, 'teardown-key', env)).status).toBe(200);
		expect((await list(app, 'teardown-key', env)).status).toBe(429);

		await resetDatabase();

		const fresh = await list(app, 'teardown-key', env);
		expect(fresh.status).toBe(200);
		expect(fresh.headers.get('X-RateLimit-Remaining')).toBe('0');
	});
});

describe.skipIf(!baseTestNeonUrl)(
	'rate limit lifecycle on disposable Postgres',
	{ timeout: 60_000 },
	() => {
		/** A window boundary just ahead of the server clock, so its daily cleanup never touches it. */
		const nextWindow = () => Math.ceil(Date.now() / WINDOW_MS) * WINDOW_MS + WINDOW_MS;

		async function rows(url: string, identifier: string): Promise<number[]> {
			const client = createNeonPostgresClient(url);
			try {
				const found = await client.query<{ count: number }>(
					'SELECT count FROM api_rate_limits WHERE identifier = $1 ORDER BY window_start',
					[identifier],
				);
				return found.map((row) => row.count);
			} finally {
				await client.close();
			}
		}

		it('counts, rolls over and resets api_rate_limits rows in the Neon store', async () => {
			await withDisposableDatabase('rate_store', async (url) => {
				await runNeonMigrations(url);
				vi.useRealTimers();
				const start = nextWindow();
				vi.useFakeTimers({ toFake: ['Date'] });
				vi.setSystemTime(start);
				const store = await createNeonRateLimitStore(url);

				expect(await store.increment('rate:store-key', WINDOW_MS)).toEqual({
					count: 1,
					resetAt: start + WINDOW_MS,
				});
				expect((await store.increment('rate:store-key', WINDOW_MS)).count).toBe(2);
				expect(await store.getStatus?.('rate:store-key', WINDOW_MS)).toEqual({
					count: 2,
					resetAt: start + WINDOW_MS,
				});

				vi.setSystemTime(start + WINDOW_MS);
				expect(await store.increment('rate:store-key', WINDOW_MS)).toEqual({
					count: 1,
					resetAt: start + 2 * WINDOW_MS,
				});
				expect(await rows(url, 'rate:store-key')).toEqual([2, 1]);

				await store.reset?.('rate:store-key');
				expect(await store.getStatus?.('rate:store-key', WINDOW_MS)).toBeNull();
				expect(await rows(url, 'rate:store-key')).toEqual([]);
			});
		});

		it('refuses over the limit and serves the next window through the app', async () => {
			await withDisposableDatabase('rate_app', async (url) => {
				await runNeonMigrations(url);
				vi.useRealTimers();
				const start = nextWindow();
				vi.useFakeTimers({ toFake: ['Date'] });
				vi.setSystemTime(start);
				const app = createApp();
				const env: Bindings = {
					ENVIRONMENT: 'production',
					VIOLET_NEON_DATABASE_URL: url,
					API_KEY_BOOTSTRAP: [
						{
							token: 'neon-lifecycle-token',
							data: {
								id: 'neon-lifecycle-key',
								name: 'Neon lifecycle key',
								createdAt: new Date(start).toISOString(),
								scopes: ['nodes:read'],
								rateLimit: 2,
							},
						},
					],
				};

				expect((await list(app, 'neon-lifecycle-token', env)).status).toBe(200);
				expect((await list(app, 'neon-lifecycle-token', env)).status).toBe(200);
				const refused = await list(app, 'neon-lifecycle-token', env);
				expect(refused.status).toBe(429);
				expect(refused.headers.get('Retry-After')).toBe('60');

				vi.setSystemTime(start + WINDOW_MS);
				const reopened = await list(app, 'neon-lifecycle-token', env);
				expect(reopened.status).toBe(200);
				expect(reopened.headers.get('X-RateLimit-Remaining')).toBe('1');
				expect(await rows(url, 'rate:neon-lifecycle-key')).toEqual([3, 1]);
			});
		});
	},
);
