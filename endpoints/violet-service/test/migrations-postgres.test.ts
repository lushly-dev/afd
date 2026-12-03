/**
 * Hosted SQL migration contract tests against a disposable Postgres database
 * (via VIOLET_TEST_NEON_DATABASE_URL / VIOLET_NEON_LOCAL_PROXY=1).
 */
import { createPostgresDatabase } from '@lushly-dev/violet-core';
import { createNeonPostgresClient } from '@lushly-dev/violet-core/neon';
import { describe, expect, it } from 'vitest';
import { hashApiKey } from '../src/api-keys.js';
import { createApp } from '../src/app.js';
import { resetDatabase } from '../src/middleware/context.js';
import { runNeonMigrations } from '../src/storage/migrations.js';

const baseTestNeonUrl = process.env.VIOLET_TEST_NEON_DATABASE_URL;

if (process.env.VIOLET_TEST_POSTGRES === 'required' && !baseTestNeonUrl) {
	throw new Error(
		'VIOLET_TEST_POSTGRES=required needs VIOLET_TEST_NEON_DATABASE_URL (or VIOLET_NEON_LOCAL_PROXY=1 with VIOLET_TEST_POSTGRES_URL)',
	);
}

function withDatabaseName(connectionString: string, dbName: string): string {
	const url = new URL(connectionString);
	url.pathname = `/${dbName}`;
	return url.toString();
}

async function withDisposableDatabase(fn: (dbUrl: string) => Promise<void>): Promise<void> {
	const dbName = `violet_mig_test_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
	const admin = createNeonPostgresClient(baseTestNeonUrl as string);
	try {
		await admin.query(`CREATE DATABASE ${dbName}`);
	} finally {
		await admin.close();
	}

	const dbUrl = withDatabaseName(baseTestNeonUrl as string, dbName);
	try {
		await fn(dbUrl);
	} finally {
		const cleanup = createNeonPostgresClient(baseTestNeonUrl as string);
		try {
			await cleanup.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
		} finally {
			await cleanup.close();
		}
	}
}

describe.skipIf(!baseTestNeonUrl)('Hosted SQL Migrations on disposable Postgres', () => {
	it('provisions constraints.disabled_reason via migrations alone so PostgresDatabase.addConstraint works', async () => {
		await withDisposableDatabase(async (dbUrl) => {
			await runNeonMigrations(dbUrl);
			const client = createNeonPostgresClient(dbUrl);
			try {
				const db = createPostgresDatabase(client);
				const now = new Date().toISOString();
				await db.createNode({
					id: 'mig-root',
					name: 'Migration Root',
					parentId: null,
					type: 'root',
					status: 'active',
					includes: [],
					includePolicy: 'merge',
					tags: [],
					createdAt: now,
					updatedAt: now,
				});
				await db.addConstraint('mig-root', {
					id: 'contrast-rule',
					name: 'Contrast Rule',
					config: {
						type: 'contrast',
						foreground: 'color.text.*',
						background: 'color.bg',
						minRatio: 4.5,
					},
					severity: 'error',
					applyTo: 'color.text.*',
					enabled: false,
					disabledReason: 'Legacy brand palette exception',
				});
				const saved = await db.getConstraints('mig-root');
				expect(saved).toEqual([
					expect.objectContaining({
						id: 'contrast-rule',
						enabled: false,
						disabledReason: 'Legacy brand palette exception',
					}),
				]);
			} finally {
				await client.close();
			}
		});
	});

	it('upgrades a legacy api_keys row missing id and name without copying the raw bearer token', async () => {
		await withDisposableDatabase(async (dbUrl) => {
			const secretToken = 'vlt_live_secret_token_never_store_plaintext';
			const setup = createNeonPostgresClient(dbUrl);
			try {
				await setup.query(`
					CREATE TABLE api_keys (
						token TEXT PRIMARY KEY,
						data JSONB NOT NULL DEFAULT '{}'::jsonb,
						created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
						updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
					)
				`);
				await setup.query(`INSERT INTO api_keys (token, data) VALUES ($1, '{}'::jsonb)`, [
					secretToken,
				]);
			} finally {
				await setup.close();
			}

			await runNeonMigrations(dbUrl);

			const verify = createNeonPostgresClient(dbUrl);
			try {
				const rows = await verify.query<{ key_id: string; token_hash: string; name: string }>(
					'SELECT key_id, token_hash, name FROM api_keys',
				);
				expect(rows).toHaveLength(1);
				expect(rows[0].token_hash).toBe(hashApiKey(secretToken));
				expect(rows[0].key_id).not.toContain(secretToken);
				expect(rows[0].name).not.toContain(secretToken);
				expect(rows[0].key_id).toMatch(/^legacy-[0-9a-f]{16}$/);
			} finally {
				await verify.close();
			}
		});
	});

	it('fails the 0002 migration transaction on duplicate legacy metadata ids without dropping the legacy table', async () => {
		await withDisposableDatabase(async (dbUrl) => {
			const setup = createNeonPostgresClient(dbUrl);
			try {
				await setup.query(`
					CREATE TABLE api_keys (
						token TEXT PRIMARY KEY,
						data JSONB NOT NULL DEFAULT '{}'::jsonb,
						created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
						updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
					)
				`);
				await setup.query(
					`INSERT INTO api_keys (token, data) VALUES ($1, '{"id":"dup-key","name":"First"}'::jsonb), ($2, '{"id":"dup-key","name":"Second"}'::jsonb)`,
					['vlt_dup_token_1', 'vlt_dup_token_2'],
				);
			} finally {
				await setup.close();
			}

			await expect(runNeonMigrations(dbUrl)).rejects.toThrow();

			const verify = createNeonPostgresClient(dbUrl);
			try {
				const rows = await verify.query<{ token: string }>(
					'SELECT token FROM api_keys ORDER BY token',
				);
				expect(rows.map((row) => row.token)).toEqual(['vlt_dup_token_1', 'vlt_dup_token_2']);
			} finally {
				await verify.close();
			}
		});
	});

	it('delivers webhooks for affected descendants (not siblings) and serves ETag/304 over Postgres', async () => {
		await withDisposableDatabase(async (dbUrl) => {
			await runNeonMigrations(dbUrl);
			const app = createApp();
			const deliveredUrls: string[] = [];
			const env = {
				ENVIRONMENT: 'production',
				VIOLET_NEON_DATABASE_URL: dbUrl,
				API_KEY_BOOTSTRAP: [
					{
						token: 'pg-test-key',
						data: {
							id: 'pg-test-key',
							name: 'Postgres Test Key',
							createdAt: new Date().toISOString(),
							scopes: ['*'],
						},
					},
				],
				WEBHOOK_LOOKUP: async () => [{ address: '93.184.216.34', family: 4 }],
				WEBHOOK_FETCH: async (input: RequestInfo | URL) => {
					deliveredUrls.push(String(input));
					return new Response(null, { status: 200 });
				},
			};

			const call = (
				method: string,
				path: string,
				body?: unknown,
				extraHeaders: Record<string, string> = {},
			) =>
				app.request(
					path,
					{
						method,
						headers: {
							'X-API-Key': 'pg-test-key',
							...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
							...extraHeaders,
						},
						body: body === undefined ? undefined : JSON.stringify(body),
					},
					env,
				);

			try {
				for (const node of [
					{ name: 'pg-base', type: 'root' },
					{ name: 'pg-alpha', type: 'product', parentId: 'pg-base' },
					{ name: 'aurora-leaf', type: 'theme', parentId: 'pg-alpha' },
					{ name: 'pg-beta', type: 'product', parentId: 'pg-base' },
				]) {
					expect((await call('POST', '/api/v1/nodes', node)).status).toBe(201);
				}

				expect(
					(
						await call('POST', '/api/v1/nodes/pg-base/tokens', {
							token: 'color.brand',
							value: '#111111',
						})
					).status,
				).toBe(201);

				// Seed webhooks directly in Postgres tables created by migration 0001
				const client = createNeonPostgresClient(dbUrl);
				try {
					const db = createPostgresDatabase(client);
					const now = new Date().toISOString();
					await db.createWebhook({
						id: 'wh_pg_descendant',
						url: 'https://descendant.example.com/hook',
						secret: 'pg-secret-1',
						events: ['token.updated'],
						nodeFilter: 'aurora-leaf',
						active: true,
						createdAt: now,
						updatedAt: now,
					});
					await db.createWebhook({
						id: 'wh_pg_sibling',
						url: 'https://sibling.example.com/hook',
						secret: 'pg-secret-2',
						events: ['token.updated'],
						nodeFilter: 'pg-beta',
						active: true,
						createdAt: now,
						updatedAt: now,
					});
				} finally {
					await client.close();
				}

				// C2: ETag -> 304 on unchanged node
				const firstGet = await call('GET', '/api/v1/nodes/aurora-leaf/tokens');
				expect(firstGet.status).toBe(200);
				const etag1 = firstGet.headers.get('ETag') as string;
				expect(etag1).toMatch(/^W\/"[0-9a-f]{64}"$/);
				expect(firstGet.headers.get('Cache-Control')).toBe('private, no-cache');

				const cachedGet = await call('GET', '/api/v1/nodes/aurora-leaf/tokens', undefined, {
					'If-None-Match': etag1,
				});
				expect(cachedGet.status).toBe(304);

				// C1b: Override on pg-alpha notifies descendant aurora-leaf, not sibling pg-beta
				const writeRes = await call('PUT', '/api/v1/nodes/pg-alpha/tokens/color.brand', {
					value: '#224466',
				});
				expect(writeRes.status).toBe(200);
				expect(deliveredUrls).toEqual(['https://descendant.example.com/hook']);

				// C2: After write, old ETag gets 200 with updated value and new ETag
				const afterWrite = await call('GET', '/api/v1/nodes/aurora-leaf/tokens', undefined, {
					'If-None-Match': etag1,
				});
				expect(afterWrite.status).toBe(200);
				const etag2 = afterWrite.headers.get('ETag') as string;
				expect(etag2).not.toBe(etag1);
				const body = (await afterWrite.json()) as {
					data: { tokens: Array<{ id: string; value: string }> };
				};
				expect(body.data.tokens.find((t) => t.id === 'color.brand')?.value).toBe('#224466');

				// Confirm webhook_deliveries rows in Postgres
				const verify = createNeonPostgresClient(dbUrl);
				try {
					const rows = await verify.query<{ webhook_id: string; status: number; attempts: number }>(
						'SELECT webhook_id, status, attempts FROM webhook_deliveries',
					);
					expect(rows).toEqual([{ webhook_id: 'wh_pg_descendant', status: 200, attempts: 1 }]);
				} finally {
					await verify.close();
				}

				// #3816: a write by command delivers the same way. token.remove runs in a store
				// transaction, which the journal keeps only once Postgres commits it.
				deliveredUrls.length = 0;
				const removed = await call('POST', '/api/v1/command', {
					command: 'token.remove',
					input: { nodeId: 'pg-alpha', tokenId: 'color.brand' },
				});
				expect(removed.status).toBe(200);
				expect(deliveredUrls).toEqual(['https://descendant.example.com/hook']);
				const recheck = createNeonPostgresClient(dbUrl);
				try {
					const rows = await recheck.query<{ webhook_id: string; event_type: string }>(
						'SELECT webhook_id, event_type FROM webhook_deliveries ORDER BY created_at',
					);
					expect(rows).toEqual([
						{ webhook_id: 'wh_pg_descendant', event_type: 'token.updated' },
						{ webhook_id: 'wh_pg_descendant', event_type: 'token.updated' },
					]);
				} finally {
					await recheck.close();
				}
			} finally {
				await resetDatabase();
			}
		});
		// A disposable database, migrations and two write paths: past the default under a full gate run
	}, 20_000);
});
