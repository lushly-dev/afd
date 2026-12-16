/**
 * The post-deploy smoke run against a hosted configuration (#5322): preview on Neon storage, with
 * the default `expectStorage: 'neon'`, over a disposable database made for each case and dropped
 * after it. Requests go to the app in process; nothing leaves the machine but the test server's
 * own connections. The smoke node is soft-deleted, and the run refuses to write where it should.
 */
import { createNeonPostgresClient } from '@lushly-dev/violet-core/neon';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { resetDatabase } from '../src/middleware/context.js';
import { runSmokeChecks } from '../src/smoke.js';
import { listMigrationFiles, runNeonMigrations } from '../src/storage/migrations.js';
import type { ApiKeySeed, Bindings } from '../src/types.js';
import { baseTestNeonUrl, withDisposableDatabase } from './disposable-postgres.test-support.js';

const SMOKE_TOKEN = 'smoke-neon-token-5322';
const LIMITED_TOKEN = 'smoke-neon-limited-token-5322';

const seeds: ApiKeySeed[] = [
	{
		token: SMOKE_TOKEN,
		data: {
			id: 'smoke-neon-key',
			name: 'Smoke key',
			createdAt: '2026-12-16T00:00:00.000Z',
			scopes: [
				'nodes:read',
				'nodes:write',
				'tokens:read',
				'tokens:write',
				'export:read',
				'analyze:read',
			],
		},
	},
	{
		token: LIMITED_TOKEN,
		data: {
			id: 'smoke-neon-limited-key',
			name: 'Smoke limited key',
			createdAt: '2026-12-16T00:00:00.000Z',
			scopes: ['nodes:read'],
			rateLimit: 4,
		},
	},
];

function hostedEnv(url: string, environment: 'preview' | 'production' = 'preview'): Bindings {
	return {
		ENVIRONMENT: environment,
		VERCEL_ENV: environment,
		VIOLET_NEON_DATABASE_URL: url,
		API_KEY_BOOTSTRAP: seeds,
	};
}

function smoke(env: Bindings, runId: string, allowProduction = false) {
	const app = createApp();
	return runSmokeChecks({
		baseUrl: 'https://violet-smoke.invalid/',
		apiKey: SMOKE_TOKEN,
		limitedKey: LIMITED_TOKEN,
		runId,
		allowProduction,
		fetch: (input, init) => Promise.resolve(app.request(input, init, env)),
	});
}

async function query<T>(url: string, sql: string, params: unknown[] = []): Promise<T[]> {
	const client = createNeonPostgresClient(url);
	try {
		return await client.query<T>(sql, params);
	} finally {
		await client.close();
	}
}

beforeEach(async () => await resetDatabase());
afterEach(async () => await resetDatabase());

describe.skipIf(!baseTestNeonUrl)(
	'post-deploy smoke checks on disposable Neon storage',
	{ timeout: 60_000 },
	() => {
		it('passes every check against preview on Neon and soft-deletes its node', async () => {
			await withDisposableDatabase('smoke_pass', async (url) => {
				await runNeonMigrations(url);
				const report = await smoke(hostedEnv(url), 'neon-pass');

				expect(report.checks.filter((check) => !check.ok)).toEqual([]);
				expect(report).toMatchObject({ ok: true, environment: 'preview' });
				expect(report.nodeId).toBe('violet-smoke-neon-pass');
				expect(report.checks.map((check) => check.name)).toEqual([
					'health',
					'missing key is rejected',
					'invalid key is rejected',
					'write: create smoke node',
					'write: add token',
					'read: get node',
					'read: resolve tokens',
					'export: json',
					'analyze: compliance',
					'missing scope is rejected',
					'rate limit is enforced',
					'cleanup: soft-delete smoke node',
					'health after seeding',
				]);

				const after = await createApp().request(
					`/api/v1/nodes/${report.nodeId}`,
					{ headers: { 'X-API-Key': SMOKE_TOKEN } },
					hostedEnv(url),
				);
				expect(after.status).toBe(404);
				// Soft-deleted, as the README's cleanup section expects: the row stays, marked deleted.
				const node = await query<{ deleted: boolean }>(
					url,
					'SELECT deleted_at IS NOT NULL AS deleted FROM nodes WHERE id = $1',
					[report.nodeId],
				);
				expect(node).toEqual([{ deleted: true }]);
				// Both keys were seeded into this database, and only they spent a budget there.
				const keys = await query<{ key_id: string }>(
					url,
					'SELECT key_id FROM api_keys ORDER BY key_id',
				);
				expect(keys.map((row) => row.key_id)).toEqual(['smoke-neon-key', 'smoke-neon-limited-key']);
				const buckets = await query<{ identifier: string }>(
					url,
					'SELECT DISTINCT identifier FROM api_rate_limits ORDER BY identifier',
				);
				expect(buckets.map((row) => row.identifier)).toEqual([
					'rate:smoke-neon-key',
					'rate:smoke-neon-limited-key',
				]);
			});
		});

		it('stops at health and writes nothing while migrations are pending', async () => {
			await withDisposableDatabase('smoke_pending', async (url) => {
				const files = await listMigrationFiles();
				await runNeonMigrations(url);
				// As a database a release has not migrated yet: its last migration is not recorded.
				await query(url, 'DELETE FROM schema_migrations WHERE filename = $1', [files.at(-1)]);

				const report = await smoke(hostedEnv(url), 'neon-pending');
				expect(report.ok).toBe(false);
				expect(report.checks.map((check) => check.name)).toEqual(['health']);
				expect(report.checks[0]).toMatchObject({ ok: false, status: 503 });
				expect(await query(url, 'SELECT id FROM nodes')).toEqual([]);
			});
		});

		it('refuses to write to production on Neon without --allow-production', async () => {
			await withDisposableDatabase('smoke_prod', async (url) => {
				await runNeonMigrations(url);
				const refused = await smoke(hostedEnv(url, 'production'), 'neon-prod');
				expect(refused.ok).toBe(false);
				expect(refused.checks.at(-1)?.name).toBe('production guard');
				expect(await query(url, 'SELECT id FROM nodes')).toEqual([]);

				const allowed = await smoke(hostedEnv(url, 'production'), 'neon-prod-allowed', true);
				expect(allowed.checks.filter((check) => !check.ok)).toEqual([]);
				expect(allowed.environment).toBe('production');
			});
		});
	},
);
