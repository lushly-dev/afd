/**
 * VIOLET_API_KEYS_JSON seeding (#70): one bad entry is skipped and reported on
 * health instead of breaking every key, and invalid JSON never crashes the
 * handler. The Neon path runs against a fake Postgres client that enforces
 * the api_keys constraints.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeRow {
	key_id: string;
	token_hash: string;
	name: string;
	scopes: string[];
	node_id: string | null;
	origins: string[];
	rate_limit: number | null;
	created_at: string;
	expires_at: string | null;
	last_used_at: string | null;
	revoked_at: string | null;
}

/** Postgres-shaped errors: a SQLSTATE `code` and, for constraints, its name. */
function pgError(code: string, constraint?: string): Error {
	return Object.assign(new Error('rejected'), { code, constraint });
}

const fakeDb = vi.hoisted(() => ({
	rows: new Map<string, FakeRow>(),
	/** Applied migration filenames; undefined defaults to all files in migrations/. */
	appliedMigrations: undefined as string[] | undefined,
	/** When set, every query fails like a dropped connection. */
	offline: false,
	inserts: 0,
}));

/** The api_keys upsert, with its NOT NULL and unique token_hash constraints. */
function fakeInsert(params: unknown[]): never[] {
	fakeDb.inserts++;
	const [
		keyId,
		tokenHash,
		name,
		scopes,
		rateLimit,
		createdAt,
		,
		,
		nodeId = null,
		origins = '[]',
		expiresAt = null,
	] = params as [
		string | null,
		string,
		string | null,
		string,
		number | null,
		string | null,
		string | null,
		string | null,
		string | null,
		string,
		string | null,
	];
	if (keyId == null || name == null || createdAt == null) throw pgError('23502');
	const owner = [...fakeDb.rows.values()].find((row) => row.token_hash === tokenHash);
	if (owner && owner.key_id !== keyId) throw pgError('23505', 'api_keys_token_hash_key');

	const existing = fakeDb.rows.get(keyId);
	fakeDb.rows.set(keyId, {
		key_id: keyId,
		token_hash: tokenHash,
		name,
		scopes: JSON.parse(scopes),
		node_id: nodeId,
		origins: JSON.parse(origins),
		rate_limit: rateLimit,
		created_at: existing?.created_at ?? createdAt,
		expires_at: expiresAt ?? null,
		last_used_at: existing?.last_used_at ?? null,
		revoked_at: existing?.revoked_at ?? null,
	});
	return [];
}

vi.mock('@lushly-dev/violet-core/neon', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@lushly-dev/violet-core/neon')>();
	const { listMigrationFiles } = await import('../src/storage/migrations.js');
	return {
		...actual,
		createNeonPostgresClient: () => ({
			async query(sql: string, params: unknown[] = []) {
				if (fakeDb.offline) {
					throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
				}
				if (sql.includes("to_regclass('public.schema_migrations')")) {
					return [{ name: 'schema_migrations' }];
				}
				if (sql.includes('FROM schema_migrations')) {
					const files = fakeDb.appliedMigrations ?? (await listMigrationFiles());
					return files.map((filename) => ({ filename }));
				}
				if (sql.includes('INSERT INTO api_keys')) return fakeInsert(params);
				if (sql.includes('scopes @>')) {
					const now = Date.now();
					return [...fakeDb.rows.values()]
						.filter(
							(row) =>
								row.scopes.includes('*') &&
								row.node_id == null &&
								!row.revoked_at &&
								(!row.expires_at || Date.parse(row.expires_at) > now),
						)
						.sort((a, b) => a.key_id.localeCompare(b.key_id))
						.map((row) => ({ key_id: row.key_id }));
				}
				if (sql.includes('FROM api_keys')) {
					return [...fakeDb.rows.values()].filter((row) => row.token_hash === params[0]);
				}
				return [];
			},
			async transaction() {
				throw new Error('seeding must not use one transaction for every key');
			},
			async close() {},
		}),
	};
});

const { createApp } = await import('../src/app.js');
const { resolveRuntimeConfig } = await import('../src/config.js');
const { initializeApiCore } = await import('../src/core.js');
const { getProcessEnvBindings, resolveApiKeySeeds } = await import('../src/env.js');
const { runSmokeChecks } = await import('../src/smoke.js');
const { createNeonApiKeyStore, getApiKeySeedFailures, resetNeonDatabases } = await import(
	'../src/storage/neon.js'
);
type Bindings = import('../src/types.js').Bindings;

const TOKEN_A = 'a'.repeat(64);
const TOKEN_B = 'b'.repeat(64);
const TOKEN_C = 'c'.repeat(64);
const NEON_URL = 'postgres://fake@db.test/violet';

function seed(token: string, data: Record<string, unknown> = {}) {
	return {
		token,
		data: {
			id: `key-${token[0]}`,
			name: `Key ${token[0]}`,
			createdAt: '2026-10-26T00:00:00.000Z',
			scopes: ['tokens:read'],
			...data,
		},
	};
}

beforeAll(() => {
	initializeApiCore();
});

beforeEach(() => {
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});

const saved = { ...process.env };
afterEach(async () => {
	process.env = { ...saved };
	vi.restoreAllMocks();
	fakeDb.rows.clear();
	fakeDb.appliedMigrations = undefined;
	fakeDb.offline = false;
	fakeDb.inserts = 0;
	await resetNeonDatabases();
});

/** Bindings the Vercel entry would build from this VIOLET_API_KEYS_JSON, on memory storage. */
function envFor(raw: string): Bindings {
	process.env.ENVIRONMENT = 'preview';
	process.env.VIOLET_API_KEYS_JSON = raw;
	return { ...getProcessEnvBindings(), USE_MEMORY_DATABASE: true };
}

async function health(env: Bindings) {
	const res = await createApp().request('/api/v1/health', {}, env);
	const text = await res.text();
	return { status: res.status, text, data: JSON.parse(text).data };
}

function catalog(env: Bindings, token: string) {
	return createApp().request('/api/v1/tokens/catalog', { headers: { 'X-API-Key': token } }, env);
}

describe('VIOLET_API_KEYS_JSON with one bad entry', () => {
	it.each([
		['an entry without data.id', seed(TOKEN_B, { id: undefined }), 'MISSING_ID', undefined],
		[
			'an entry without data.createdAt',
			seed(TOKEN_B, { createdAt: undefined }),
			'INVALID_CREATED_AT',
			'key-b',
		],
		['a repeated token', seed(TOKEN_A, { id: 'key-copy' }), 'DUPLICATE_TOKEN', 'key-copy'],
	])('skips %s and keeps the other keys working', async (_label, bad, code, keyId) => {
		const env = envFor(JSON.stringify([seed(TOKEN_A), bad, seed(TOKEN_C)]));

		expect((await catalog(env, TOKEN_A)).status).toBe(200);
		expect((await catalog(env, TOKEN_C)).status).toBe(200);
		if (bad.token !== TOKEN_A) {
			expect((await catalog(env, bad.token)).status).toBe(401);
		}

		const report = await health(env);
		expect(report.status).toBe(200);
		expect(report.data.status).toBe('degraded');
		expect(report.data.apiKeySeeds).toEqual({ accepted: 2, skipped: 1 });
		expect(report.data.issues).toHaveLength(1);
		expect(report.data.issues[0]).toMatchObject({
			severity: 'warning',
			variable: 'VIOLET_API_KEYS_JSON',
			code,
			entry: 2,
		});
		expect(report.data.issues[0].keyId).toBe(keyId);
		expect(report.data.issues[0].message).toMatch(
			keyId ? `Entry 2 (key '${keyId}'): ` : /^Entry 2: /,
		);
		for (const token of [TOKEN_A, TOKEN_B, TOKEN_C]) {
			expect(report.text).not.toContain(token);
		}
	});

	it('reports a clean value as healthy with its key count', async () => {
		const report = await health(envFor(JSON.stringify([seed(TOKEN_A), seed(TOKEN_B)])));
		expect(report.data.status).toBe('healthy');
		expect(report.data.apiKeySeeds).toEqual({ accepted: 2, skipped: 0 });
		expect(report.data.issues).toEqual([]);
	});

	it('does not report seed warnings such as broad scopes on health', async () => {
		const report = await health(envFor(JSON.stringify([seed(TOKEN_A, { scopes: ['*'] })])));
		expect(report.data.status).toBe('healthy');
	});

	it('logs entry positions, codes and key ids once per value, never tokens', () => {
		const warn = vi.mocked(console.warn);
		const raw = JSON.stringify([seed(TOKEN_A), seed(TOKEN_A, { id: 'key-copy' })]);
		resolveApiKeySeeds(raw);
		resolveApiKeySeeds(raw);

		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0][0]).toBe(
			"[violet-api] VIOLET_API_KEYS_JSON entry 2 (key 'key-copy') skipped: DUPLICATE_TOKEN",
		);
		expect(JSON.stringify(warn.mock.calls)).not.toContain(TOKEN_A);
	});
});

describe('VIOLET_API_KEYS_JSON that is not valid JSON', () => {
	const INVALID = `[${JSON.stringify(seed(TOKEN_A))},]`;

	it('does not throw while building bindings', () => {
		process.env.VIOLET_API_KEYS_JSON = INVALID;
		const bindings = getProcessEnvBindings();
		expect(bindings.API_KEY_BOOTSTRAP).toBeUndefined();
		expect(bindings.API_KEY_SEED_ISSUES?.map((issue) => issue.code)).toEqual(['INVALID_JSON']);
	});

	it('reports misconfigured on health instead of an unhandled 500', async () => {
		const report = await health(envFor(INVALID));
		expect(report.status).toBe(503);
		expect(report.data.status).toBe('misconfigured');
		expect(report.data.issues).toEqual([
			expect.objectContaining({
				severity: 'error',
				variable: 'VIOLET_API_KEYS_JSON',
				code: 'INVALID_JSON',
			}),
		]);
		expect(report.text).not.toContain(TOKEN_A);
	});

	it('answers through the Vercel entry without crashing', async () => {
		process.env.ENVIRONMENT = 'preview';
		process.env.VIOLET_API_KEYS_JSON = INVALID;
		const { default: handler } = await import('../src/vercel.js');

		const healthRes = await handler.fetch(new Request('https://violet.test/api/v1/health'));
		expect(healthRes.status).toBe(503);
		const body = await healthRes.json();
		expect(body.data.issues.map((issue: { code?: string }) => issue.code)).toContain(
			'INVALID_JSON',
		);

		const protectedRes = await handler.fetch(
			new Request('https://violet.test/api/v1/tokens/catalog', {
				headers: { 'X-API-Key': TOKEN_A },
			}),
		);
		expect(protectedRes.headers.get('content-type')).toContain('application/json');
		expect((await protectedRes.json()).success).toBe(false);
	});
});

describe('Neon key seeding', () => {
	it('upserts entries one at a time so a database rejection skips only that entry', async () => {
		const first = await createNeonApiKeyStore(NEON_URL, [{ entry: 1, ...seed(TOKEN_A) }]);
		expect(await first.getByToken(TOKEN_A)).toMatchObject({ id: 'key-a' });

		// A new key id reusing key-a's token passes the offline check but not the
		// unique token_hash constraint. A missing createdAt reaches the database
		// when bindings are built by hand rather than from VIOLET_API_KEYS_JSON.
		const seeds = [
			{ entry: 1, ...seed(TOKEN_A, { id: 'key-a-copy' }) },
			{ entry: 2, ...seed(TOKEN_B, { createdAt: undefined }) },
			{ entry: 3, ...seed(TOKEN_C) },
		] as Bindings['API_KEY_BOOTSTRAP'];
		const store = await createNeonApiKeyStore(NEON_URL, seeds);

		expect(await store.getByToken(TOKEN_A)).toMatchObject({ id: 'key-a' });
		expect(await store.getByToken(TOKEN_B)).toBeNull();
		expect(await store.getByToken(TOKEN_C)).toMatchObject({ id: 'key-c' });
		expect(getApiKeySeedFailures(NEON_URL)).toEqual([
			{ entry: 1, keyId: 'key-a-copy', sqlState: '23505', constraint: 'api_keys_token_hash_key' },
			{ entry: 2, keyId: 'key-b', sqlState: '23502', constraint: undefined },
		]);

		const env: Bindings = {
			ENVIRONMENT: 'preview',
			VIOLET_NEON_DATABASE_URL: NEON_URL,
			API_KEY_BOOTSTRAP: seeds,
		};
		const config = resolveRuntimeConfig(env);
		expect(config.apiKeySeeds).toEqual({ accepted: 1, skipped: 2 });
		expect(config.warnings.map((issue) => [issue.code, issue.entry, issue.keyId])).toEqual([
			['SEED_REJECTED', 1, 'key-a-copy'],
			['SEED_REJECTED', 2, 'key-b'],
		]);
		const report = await health(env);
		expect(report.data.status).toBe('degraded');
		expect(report.text).not.toContain(TOKEN_A);

		// Rejections are remembered for this value, not retried on every request.
		const inserts = fakeDb.inserts;
		await createNeonApiKeyStore(NEON_URL, seeds);
		expect(fakeDb.inserts).toBe(inserts);
	});

	it('still fails, and retries later, when the database is unreachable', async () => {
		fakeDb.offline = true;
		await expect(createNeonApiKeyStore(NEON_URL, [seed(TOKEN_A)])).rejects.toThrow(
			'connection refused',
		);
		expect(getApiKeySeedFailures(NEON_URL)).toEqual([]);

		fakeDb.offline = false;
		const store = await createNeonApiKeyStore(NEON_URL, [seed(TOKEN_A)]);
		expect(await store.getByToken(TOKEN_A)).toMatchObject({ id: 'key-a' });
	});

	it('seeds the valid entries of VIOLET_API_KEYS_JSON on the first authenticated request', async () => {
		process.env.ENVIRONMENT = 'preview';
		process.env.VIOLET_NEON_DATABASE_URL = NEON_URL;
		process.env.VIOLET_API_KEYS_JSON = JSON.stringify([
			seed(TOKEN_A),
			seed(TOKEN_B, { id: undefined }),
		]);
		const env = getProcessEnvBindings();

		// Health before and after: the skipped entry is reported either way.
		expect((await health(env)).data.apiKeySeeds).toEqual({ accepted: 1, skipped: 1 });
		const res = await createApp().request(
			'/api/v1/nodes/missing',
			{ headers: { 'X-API-Key': TOKEN_B } },
			env,
		);
		expect(res.status).toBe(401);
		expect([...fakeDb.rows.keys()]).toEqual(['key-a']);
	});

	it('persists node and origins from key seeds into api_keys', async () => {
		const store = await createNeonApiKeyStore(NEON_URL, [
			seed(TOKEN_A, { node: 'client-a', origins: ['https://client-a.example'] }),
		]);
		expect(await store.getByToken(TOKEN_A)).toMatchObject({
			id: 'key-a',
			node: 'client-a',
			origins: ['https://client-a.example'],
		});
		expect(fakeDb.rows.get('key-a')).toMatchObject({
			node_id: 'client-a',
			origins: ['https://client-a.example'],
		});
	});
});

describe('pnpm api:smoke with a degraded key seed', () => {
	it('fails at health and names the skipped entry', async () => {
		const env = envFor(JSON.stringify([seed(TOKEN_A), seed(TOKEN_B, { id: undefined })]));
		const app = createApp();
		const report = await runSmokeChecks({
			baseUrl: 'https://violet-preview.test',
			apiKey: TOKEN_A,
			limitedKey: TOKEN_C,
			expectStorage: 'memory',
			fetch: (input, init) => Promise.resolve(app.request(input, init, env)),
		});

		expect(report.ok).toBe(false);
		expect(report.checks.map((check) => check.name)).toEqual(['health']);
		expect(report.checks[0].detail).toMatch(/^status=degraded: Entry 2: "data.id" is required/);
		expect(report.checks[0].detail).not.toContain(TOKEN_B);
	});
});

describe('Hosted Violet B1 follow-ups (#3785)', () => {
	it('refuses a second active root (*) key in VIOLET_API_KEYS_JSON and reports MULTIPLE_ROOT_KEYS on health', async () => {
		const env = envFor(
			JSON.stringify([
				seed(TOKEN_A, { id: 'root-one', scopes: ['*'] }),
				seed(TOKEN_B, { id: 'root-two', scopes: ['*'] }),
			]),
		);

		expect((await catalog(env, TOKEN_A)).status).toBe(200);
		expect((await catalog(env, TOKEN_B)).status).toBe(401);

		const report = await health(env);
		expect(report.status).toBe(200);
		expect(report.data.status).toBe('degraded');
		expect(report.data.apiKeySeeds).toEqual({ accepted: 1, skipped: 1 });
		expect(report.data.issues).toEqual([
			expect.objectContaining({
				severity: 'warning',
				code: 'MULTIPLE_ROOT_KEYS',
				entry: 2,
				keyId: 'root-two',
			}),
		]);
		expect(report.text).not.toContain(TOKEN_A);
		expect(report.text).not.toContain(TOKEN_B);
	});

	it('reports 503 PENDING_MIGRATIONS on /api/v1/health when migrations are pending, then 200 once applied', async () => {
		fakeDb.appliedMigrations = ['0001_core_schema.sql', '0002_api_auth_and_rate_limits.sql'];
		const env: Bindings = {
			ENVIRONMENT: 'production',
			VERCEL_ENV: 'production',
			VIOLET_NEON_DATABASE_URL: NEON_URL,
		};

		const before = await health(env);
		expect(before.status).toBe(503);
		expect(before.data.status).toBe('misconfigured');
		expect(before.data.migrations.pending).toContain('0006_api_key_node_and_origins.sql');
		expect(before.data.migrations.pending).toContain('0007_api_key_expires_at.sql');
		expect(before.data.issues).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					severity: 'error',
					variable: 'DATABASE_MIGRATIONS',
					code: 'PENDING_MIGRATIONS',
				}),
			]),
		);

		// Once migrate applies all remaining files, health flips to 200 without restarting.
		fakeDb.appliedMigrations = undefined;
		const after = await health(env);
		expect(after.status).toBe(200);
		expect(after.data.status).toBe('healthy');
		expect(after.data.migrations.pending).toEqual([]);
	});

	it('reports 503 DATABASE_UNREACHABLE on /api/v1/health when Neon is unreachable without leaking credentials', async () => {
		fakeDb.offline = true;
		const env: Bindings = {
			ENVIRONMENT: 'production',
			VERCEL_ENV: 'production',
			VIOLET_NEON_DATABASE_URL: 'postgres://user:super-secret-pw@db.test/violet',
		};

		const report = await health(env);
		expect(report.status).toBe(503);
		expect(report.data.status).toBe('misconfigured');
		expect(report.data.issues).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					severity: 'error',
					variable: 'VIOLET_NEON_DATABASE_URL',
					code: 'DATABASE_UNREACHABLE',
				}),
			]),
		);
		expect(report.text).not.toContain('super-secret-pw');
	});

	it('refuses an expired key in memory and Neon key stores', async () => {
		const expiredEnv = envFor(
			JSON.stringify([
				seed(TOKEN_A, { id: 'live-key', expiresAt: '2099-01-01T00:00:00.000Z' }),
				seed(TOKEN_B, { id: 'expired-key', expiresAt: '2020-01-01T00:00:00.000Z' }),
			]),
		);

		expect((await catalog(expiredEnv, TOKEN_A)).status).toBe(200);
		expect((await catalog(expiredEnv, TOKEN_B)).status).toBe(401);

		const store = await createNeonApiKeyStore(NEON_URL, [
			{ entry: 1, ...seed(TOKEN_A, { id: 'neon-live', expiresAt: '2099-01-01T00:00:00.000Z' }) },
			{ entry: 2, ...seed(TOKEN_B, { id: 'neon-expired', expiresAt: '2020-01-01T00:00:00.000Z' }) },
		]);
		expect(await store.getByToken(TOKEN_A)).toMatchObject({
			id: 'neon-live',
			expiresAt: '2099-01-01T00:00:00.000Z',
		});
		expect(await store.getByToken(TOKEN_B)).toBeNull();
	});

	it('rejects a node-bound root (*) seed with INVALID_ROOT_NODE on health', async () => {
		const env = envFor(
			JSON.stringify([
				seed(TOKEN_A, { id: 'bound-root', scopes: ['*'], node: 'client-a' }),
				seed(TOKEN_B, { id: 'ok-reader', scopes: ['tokens:read'] }),
			]),
		);

		expect((await catalog(env, TOKEN_A)).status).toBe(401);
		expect((await catalog(env, TOKEN_B)).status).toBe(200);

		const report = await health(env);
		expect(report.status).toBe(200);
		expect(report.data.status).toBe('degraded');
		expect(report.data.issues).toEqual([
			expect.objectContaining({
				severity: 'warning',
				code: 'INVALID_ROOT_NODE',
				entry: 1,
				keyId: 'bound-root',
			}),
		]);
	});

	it('re-checks Neon migrations live on a warm process so schema regressions and outages flip health to 503', async () => {
		const env: Bindings = {
			ENVIRONMENT: 'production',
			VERCEL_ENV: 'production',
			VIOLET_NEON_DATABASE_URL: NEON_URL,
		};

		// Warm up with a healthy response first
		const healthy = await health(env);
		expect(healthy.status).toBe(200);
		expect(healthy.data.status).toBe('healthy');

		// Restore/rollback to an older schema without restarting the process
		fakeDb.appliedMigrations = ['0001_core_schema.sql'];
		const regressed = await health(env);
		expect(regressed.status).toBe(503);
		expect(regressed.data.status).toBe('misconfigured');
		expect(regressed.data.issues).toEqual(
			expect.arrayContaining([expect.objectContaining({ code: 'PENDING_MIGRATIONS' })]),
		);

		// Restore migrations, then drop database connectivity
		fakeDb.appliedMigrations = undefined;
		expect((await health(env)).status).toBe(200);

		fakeDb.offline = true;
		const outage = await health(env);
		expect(outage.status).toBe(503);
		expect(outage.data.status).toBe('misconfigured');
		expect(outage.data.issues).toEqual(
			expect.arrayContaining([expect.objectContaining({ code: 'DATABASE_UNREACHABLE' })]),
		);
	});

	it('reports 503 MULTIPLE_ROOT_KEYS on /api/v1/health when Postgres already has two active root keys', async () => {
		fakeDb.rows.set('root-a', {
			key_id: 'root-a',
			token_hash: 'hash-a',
			name: 'Root A',
			scopes: ['*'],
			node_id: null,
			origins: [],
			rate_limit: null,
			created_at: '2026-10-26T00:00:00.000Z',
			expires_at: null,
			last_used_at: null,
			revoked_at: null,
		});
		fakeDb.rows.set('root-b', {
			key_id: 'root-b',
			token_hash: 'hash-b',
			name: 'Root B',
			scopes: ['*'],
			node_id: null,
			origins: [],
			rate_limit: null,
			created_at: '2026-10-26T00:00:00.000Z',
			expires_at: null,
			last_used_at: null,
			revoked_at: null,
		});

		const env: Bindings = {
			ENVIRONMENT: 'production',
			VERCEL_ENV: 'production',
			VIOLET_NEON_DATABASE_URL: NEON_URL,
		};

		const failed = await health(env);
		expect(failed.status).toBe(503);
		expect(failed.data.status).toBe('misconfigured');
		expect(failed.data.issues).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					severity: 'error',
					code: 'MULTIPLE_ROOT_KEYS',
				}),
			]),
		);

		// Revoking one root key clears the misconfiguration on the next health probe
		const rootB = fakeDb.rows.get('root-b');
		if (rootB) {
			rootB.revoked_at = '2026-10-27T00:00:00.000Z';
		}
		const recovered = await health(env);
		expect(recovered.status).toBe(200);
		expect(recovered.data.status).toBe('healthy');
	});

	it('rejects timezone-less expiresAt seeds and normalizes offset timestamps to canonical UTC', async () => {
		const env = envFor(
			JSON.stringify([
				seed(TOKEN_A, { id: 'offset-key', expiresAt: '2099-01-01T02:00:00+02:00' }),
				seed(TOKEN_B, { id: 'no-tz-key', expiresAt: '2099-01-01T00:00:00' }),
			]),
		);

		expect((await catalog(env, TOKEN_A)).status).toBe(200);
		expect((await catalog(env, TOKEN_B)).status).toBe(401);

		const report = await health(env);
		expect(report.data.status).toBe('degraded');
		expect(report.data.issues).toEqual([
			expect.objectContaining({
				code: 'INVALID_EXPIRES_AT',
				entry: 2,
				keyId: 'no-tz-key',
			}),
		]);

		const seeds = resolveApiKeySeeds(
			JSON.stringify([seed(TOKEN_A, { id: 'offset-key', expiresAt: '2099-01-01T02:00:00+02:00' })]),
		);
		expect(seeds.seeds[0]?.data.expiresAt).toBe('2099-01-01T00:00:00.000Z');
	});
});
