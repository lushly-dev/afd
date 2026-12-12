/**
 * Hosted SQL migration contract tests against a disposable Postgres database
 * (via VIOLET_TEST_NEON_DATABASE_URL / VIOLET_NEON_LOCAL_PROXY=1).
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyToken } from '@lushly-dev/violet-afd/worker';
import { createPostgresDatabase } from '@lushly-dev/violet-core';
import { createNeonPostgresClient } from '@lushly-dev/violet-core/neon';
import { describe, expect, it } from 'vitest';
import { hashApiKey } from '../src/api-keys.js';
import { createApp } from '../src/app.js';
import { resetDatabase } from '../src/middleware/context.js';
import { listMigrationFiles, runNeonMigrations } from '../src/storage/migrations.js';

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
				WEBHOOK_TRANSPORT: async (req: { url: URL }) => {
					deliveredUrls.push(req.url.toString());
					return { status: 200, redirected: false };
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
					command: 'violet-token-remove',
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

	it('reports 503 PENDING_MIGRATIONS on /api/v1/health before 0006/0007 and enforces key expiry once migrated (#3785)', async () => {
		await withDisposableDatabase(async (dbUrl) => {
			const migrationsDir = path.resolve(
				path.dirname(fileURLToPath(import.meta.url)),
				'../migrations',
			);
			const allFiles = await listMigrationFiles();
			const partial = allFiles.filter(
				(f) => f !== '0006_api_key_node_and_origins.sql' && f !== '0007_api_key_expires_at.sql',
			);
			const setup = createNeonPostgresClient(dbUrl);
			try {
				await setup.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
          filename TEXT PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`);
				for (const filename of partial) {
					const sql = await readFile(path.join(migrationsDir, filename), 'utf8');
					await setup.transaction(async (tx) => {
						await tx.query(sql);
						await tx.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [filename]);
					});
				}
			} finally {
				await setup.close();
			}

			const app = createApp();
			const env = {
				ENVIRONMENT: 'production',
				VERCEL_ENV: 'production',
				VIOLET_NEON_DATABASE_URL: dbUrl,
			};

			try {
				const before = await app.request('/api/v1/health', {}, env);
				expect(before.status).toBe(503);
				const beforeBody = await before.json();
				expect(beforeBody.data.status).toBe('misconfigured');
				expect(beforeBody.data.migrations.pending).toEqual([
					'0006_api_key_node_and_origins.sql',
					'0007_api_key_expires_at.sql',
				]);

				// Apply remaining migrations and re-check health without restarting
				await runNeonMigrations(dbUrl);

				const after = await app.request('/api/v1/health', {}, env);
				expect(after.status).toBe(200);
				const afterBody = await after.json();
				expect(afterBody.data.status).toBe('healthy');
				expect(afterBody.data.migrations.pending).toEqual([]);

				// Verify key expiry enforcement in Postgres api_keys (0007)
				const rootToken = generateKeyToken();
				const authedEnv = {
					...env,
					API_KEY_BOOTSTRAP: [
						{
							token: rootToken,
							data: {
								id: 'root',
								name: 'Root',
								createdAt: new Date().toISOString(),
								scopes: ['*'],
							},
						},
					],
				};
				const createRes = await app.request(
					'/api/v1/command',
					{
						method: 'POST',
						headers: { 'X-API-Key': rootToken, 'Content-Type': 'application/json' },
						body: JSON.stringify({
							command: 'violet-key-create',
							input: {
								id: 'pg-expiring',
								name: 'Expiring key',
								scopes: ['read'],
								expiresAt: '2099-01-01T00:00:00.000Z',
							},
						}),
					},
					authedEnv,
				);
				expect(createRes.status).toBe(200);
				const created = await createRes.json();
				const expiringToken = created.data.token as string;
				expect(created.data.expiresAt).toBe('2099-01-01T00:00:00.000Z');

				// Works before expiry
				expect(
					(
						await app.request(
							'/api/v1/nodes',
							{ headers: { 'X-API-Key': expiringToken } },
							authedEnv,
						)
					).status,
				).toBe(200);

				// Move expires_at into the past and verify next request is refused with 401
				const sqlClient = createNeonPostgresClient(dbUrl);
				try {
					await sqlClient.query(
						`UPDATE api_keys SET expires_at = '2020-01-01T00:00:00Z' WHERE key_id = $1`,
						['pg-expiring'],
					);
				} finally {
					await sqlClient.close();
				}

				expect(
					(
						await app.request(
							'/api/v1/nodes',
							{ headers: { 'X-API-Key': expiringToken } },
							authedEnv,
						)
					).status,
				).toBe(401);
			} finally {
				await resetDatabase();
			}
		});
	});

	it('fails closed on pre-existing duplicate active root keys in Postgres and recovers after revoking one (#3785)', async () => {
		await withDisposableDatabase(async (dbUrl) => {
			await runNeonMigrations(dbUrl);
			const rootTokenA = generateKeyToken();
			const rootTokenB = generateKeyToken();
			const setup = createNeonPostgresClient(dbUrl);
			try {
				const now = new Date().toISOString();
				await setup.query(
					`INSERT INTO api_keys (key_id, token_hash, name, scopes, created_at, updated_at)
           VALUES ($1, $2, 'Root A', '["*"]'::jsonb, $3, NOW()),
                  ($4, $5, 'Root B', '["*"]'::jsonb, $3, NOW())`,
					['root-a', hashApiKey(rootTokenA), now, 'root-b', hashApiKey(rootTokenB)],
				);
			} finally {
				await setup.close();
			}

			const app = createApp();
			const env = {
				ENVIRONMENT: 'production',
				VERCEL_ENV: 'production',
				VIOLET_NEON_DATABASE_URL: dbUrl,
			};

			try {
				const degradedHealth = await app.request('/api/v1/health', {}, env);
				expect(degradedHealth.status).toBe(503);
				const degradedBody = await degradedHealth.json();
				expect(degradedBody.data.status).toBe('misconfigured');
				expect(degradedBody.data.issues).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							severity: 'error',
							code: 'MULTIPLE_ROOT_KEYS',
						}),
					]),
				);

				// Key creation refuses while >1 active unbound root key exists in Postgres
				const blockedCreate = await app.request(
					'/api/v1/command',
					{
						method: 'POST',
						headers: { 'X-API-Key': rootTokenA, 'Content-Type': 'application/json' },
						body: JSON.stringify({
							command: 'violet-key-create',
							input: { id: 'child-blocked', name: 'Blocked', scopes: ['read'] },
						}),
					},
					env,
				);
				expect(blockedCreate.status).toBe(409);
				const blockedBody = await blockedCreate.json();
				expect(blockedBody.error.code).toBe('CONFLICT');

				// Revoking the extra root key still works so operators can recover
				const revokeRes = await app.request(
					'/api/v1/command',
					{
						method: 'POST',
						headers: { 'X-API-Key': rootTokenA, 'Content-Type': 'application/json' },
						body: JSON.stringify({
							command: 'violet-key-revoke',
							input: { id: 'root-b', reason: 'Remove duplicate root key' },
						}),
					},
					env,
				);
				expect(revokeRes.status).toBe(200);

				const recoveredHealth = await app.request('/api/v1/health', {}, env);
				expect(recoveredHealth.status).toBe(200);
				expect((await recoveredHealth.json()).data.status).toBe('healthy');

				const unblockedCreate = await app.request(
					'/api/v1/command',
					{
						method: 'POST',
						headers: { 'X-API-Key': rootTokenA, 'Content-Type': 'application/json' },
						body: JSON.stringify({
							command: 'violet-key-create',
							input: { id: 'child-ok', name: 'Allowed', scopes: ['read'] },
						}),
					},
					env,
				);
				expect(unblockedCreate.status).toBe(200);
			} finally {
				await resetDatabase();
			}
		});
	});

	it('rolls back Postgres api_keys mutations when audit_events insertion fails (#3819)', async () => {
		await withDisposableDatabase(async (dbUrl) => {
			await runNeonMigrations(dbUrl);
			const rootToken = generateKeyToken();
			const app = createApp();
			const env = {
				ENVIRONMENT: 'production',
				VERCEL_ENV: 'production',
				VIOLET_NEON_DATABASE_URL: dbUrl,
				API_KEY_BOOTSTRAP: [
					{
						token: rootToken,
						data: {
							id: 'root',
							name: 'Root',
							createdAt: new Date().toISOString(),
							scopes: ['*'],
						},
					},
				],
			};

			const admin = createNeonPostgresClient(dbUrl);
			try {
				// First create one key cleanly while audit writes succeed
				const createdRes = await app.request(
					'/api/v1/command',
					{
						method: 'POST',
						headers: { 'X-API-Key': rootToken, 'Content-Type': 'application/json' },
						body: JSON.stringify({
							command: 'violet-key-create',
							input: { id: 'existing-key', name: 'Existing', scopes: ['read'] },
						}),
					},
					env,
				);
				expect(createdRes.status).toBe(200);

				// Install a trigger that rejects all audit_events inserts
				await admin.query(`
					CREATE OR REPLACE FUNCTION fail_audit_insert() RETURNS trigger AS $$
					BEGIN
						RAISE EXCEPTION 'forced audit failure';
					END;
					$$ LANGUAGE plpgsql;
					CREATE TRIGGER trg_fail_audit_insert
						BEFORE INSERT ON audit_events
						FOR EACH ROW EXECUTE FUNCTION fail_audit_insert();
				`);

				// 1. violet-key-create must fail and NOT commit the api_keys row
				const failedCreate = await app.request(
					'/api/v1/command',
					{
						method: 'POST',
						headers: { 'X-API-Key': rootToken, 'Content-Type': 'application/json' },
						body: JSON.stringify({
							command: 'violet-key-create',
							input: { id: 'rolled-back-key', name: 'Rolled back', scopes: ['read'] },
						}),
					},
					env,
				);
				expect(failedCreate.status).toBe(500);
				const afterCreateRows = await admin.query<{ key_id: string }>(
					`SELECT key_id FROM api_keys WHERE key_id = 'rolled-back-key'`,
				);
				expect(afterCreateRows).toEqual([]);

				// 2. violet-key-revoke must fail and NOT commit revoked_at
				const failedRevoke = await app.request(
					'/api/v1/command',
					{
						method: 'POST',
						headers: { 'X-API-Key': rootToken, 'Content-Type': 'application/json' },
						body: JSON.stringify({
							command: 'violet-key-revoke',
							input: { id: 'existing-key', reason: 'must roll back' },
						}),
					},
					env,
				);
				expect(failedRevoke.status).toBe(500);
				const afterRevokeRows = await admin.query<{ revoked_at: string | null }>(
					`SELECT revoked_at FROM api_keys WHERE key_id = 'existing-key'`,
				);
				expect(afterRevokeRows).toEqual([{ revoked_at: null }]);
			} finally {
				await admin.close();
				await resetDatabase();
			}
		});
	});

	it('provisions migration 0008 (protected nodes & proposals) and serializes concurrent proposal apply on Postgres (#3633)', async () => {
		await withDisposableDatabase(async (dbUrl) => {
			await runNeonMigrations(dbUrl);
			await resetDatabase();
			const rootToken = generateKeyToken();
			const env = {
				ENVIRONMENT: 'production',
				VIOLET_NEON_DATABASE_URL: dbUrl,
				API_KEY_BOOTSTRAP: [
					{
						token: rootToken,
						data: {
							id: 'root-e2',
							name: 'Root E2',
							createdAt: '2026-12-12T00:00:00.000Z',
							scopes: ['*'],
							rateLimit: 10_000,
						},
					},
				],
			};
			const app = createApp();
			const call = async (command: string, input: Record<string, unknown>, token: string) => {
				const res = await app.request(
					'/api/v1/command',
					{
						method: 'POST',
						headers: { 'X-API-Key': token, 'Content-Type': 'application/json' },
						body: JSON.stringify({ command, input }),
					},
					env,
				);
				return { status: res.status, body: (await res.json()) as Record<string, unknown> };
			};

			try {
				await call('violet-node-create', { id: 'base', name: 'Base', type: 'shared' }, rootToken);
				await call(
					'violet-node-create',
					{ id: 'client-a', name: 'Client A', parentId: 'base', type: 'custom' },
					rootToken,
				);
				await call(
					'violet-token-add',
					{ nodeId: 'base', tokenId: 'color.brand', value: '#3355ff' },
					rootToken,
				);

				const authorKey = await call(
					'violet-key-create',
					{ id: 'author-e2', name: 'Author', scopes: ['read', 'write'] },
					rootToken,
				);
				const approverKey = await call(
					'violet-key-create',
					{ id: 'approver-e2', name: 'Approver', scopes: ['read', 'changes:approve'] },
					rootToken,
				);
				const authorToken = (authorKey.body.data as { token: string }).token;
				const approverToken = (approverKey.body.data as { token: string }).token;

				// Protect base with approver key
				const prot = await call(
					'violet-node-update',
					{ id: 'base', updates: { protected: true } },
					approverToken,
				);
				expect(prot.status).toBe(200);
				expect((prot.body.data as { node: { protected?: boolean } }).node.protected).toBe(true);

				// Direct write refused
				const direct = await call(
					'violet-token-override',
					{ nodeId: 'base', tokenId: 'color.brand', value: '#2244ee' },
					authorToken,
				);
				expect(direct.status).toBe(400);
				expect((direct.body.error as { code: string }).code).toBe('OPERATION_NOT_ALLOWED');

				// Propose change
				const created = await call(
					'violet-proposal-create',
					{
						node: 'base',
						reason: 'Postgres E2 proof',
						changes: [{ type: 'override', tokenId: 'color.brand', value: '#2244ee' }],
					},
					authorToken,
				);
				expect(created.status).toBe(200);
				const proposalId = (created.body.data as { id: string }).id;

				// Two concurrent applies race: Postgres FOR UPDATE guarantees exactly one succeeds (200) and one conflicts (409)
				const [r1, r2] = await Promise.all([
					call('violet-proposal-apply', { id: proposalId }, approverToken),
					call('violet-proposal-apply', { id: proposalId }, approverToken),
				]);
				const statuses = [r1.status, r2.status].sort((a, b) => a - b);
				expect(statuses).toEqual([200, 409]);

				// Verify applied value and revert flow
				const resolved = await call(
					'violet-token-lineage',
					{ nodeId: 'client-a', tokenId: 'color.brand' },
					authorToken,
				);
				expect((resolved.body.data as { currentValue: string }).currentValue).toBe('#2244ee');

				const reverted = await call(
					'violet-proposal-revert',
					{ id: proposalId, reason: 'Rollback test' },
					authorToken,
				);
				expect(reverted.status).toBe(200);
				const revertId = (reverted.body.data as { id: string }).id;
				const appliedRevert = await call('violet-proposal-apply', { id: revertId }, approverToken);
				expect(appliedRevert.status).toBe(200);

				const afterRevert = await call(
					'violet-token-lineage',
					{ nodeId: 'client-a', tokenId: 'color.brand' },
					authorToken,
				);
				expect((afterRevert.body.data as { currentValue: string }).currentValue).toBe('#3355ff');

				// Two DIFFERENT proposals overlapping on the same token race under Postgres advisory lock:
				// exactly one applies (200) and the second sees the committed write and turns stale (409).
				const pOverlap1 = await call(
					'violet-proposal-create',
					{
						node: 'base',
						reason: 'Overlap A',
						changes: [{ type: 'override', tokenId: 'color.brand', value: '#aa1111' }],
					},
					authorToken,
				);
				const pOverlap2 = await call(
					'violet-proposal-create',
					{
						node: 'base',
						reason: 'Overlap B',
						changes: [{ type: 'override', tokenId: 'color.brand', value: '#11aa11' }],
					},
					authorToken,
				);
				expect(pOverlap1.status).toBe(200);
				expect(pOverlap2.status).toBe(200);
				const [o1, o2] = await Promise.all([
					call(
						'violet-proposal-apply',
						{ id: (pOverlap1.body.data as { id: string }).id },
						approverToken,
					),
					call(
						'violet-proposal-apply',
						{ id: (pOverlap2.body.data as { id: string }).id },
						approverToken,
					),
				]);
				expect([o1.status, o2.status].sort((a, b) => a - b)).toEqual([200, 409]);

				// Structured composite token value survives Postgres JSONB key reordering without false staleness
				const addComp = await call(
					'violet-proposal-create',
					{
						node: 'base',
						reason: 'Add composite token',
						changes: [
							{
								type: 'add',
								tokenId: 'typography.heading',
								value: { fontFamily: 'Inter', fontSize: '24px', lineHeight: 1.2 },
							},
						],
					},
					authorToken,
				);
				expect(addComp.status).toBe(200);
				const applyComp = await call(
					'violet-proposal-apply',
					{ id: (addComp.body.data as { id: string }).id },
					approverToken,
				);
				expect(applyComp.status).toBe(200);
			} finally {
				await resetDatabase();
			}
		});
	}, 30_000);
});
