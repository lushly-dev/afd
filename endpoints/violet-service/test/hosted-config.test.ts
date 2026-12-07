/**
 * Hosted configuration: CORS allowlist, required storage, health reporting,
 * migration status helpers, and the post-deploy smoke checks.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { apiKeysCreateCommand } from '@lushly-dev/violet-afd';
import { createMemoryDatabase } from '@lushly-dev/violet-core';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import {
	DEFAULT_DEV_CORS_ORIGINS,
	parseCorsOrigins,
	resolveCorsOrigins,
	resolveRuntimeConfig,
} from '../src/config.js';
import { initializeApiCore } from '../src/core.js';
import { getProcessEnvBindings } from '../src/env.js';
import { resetDatabase } from '../src/middleware/context.js';
import { runSmokeChecks } from '../src/smoke.js';
import {
	compareMigrations,
	describeConnectionTarget,
	listMigrationFiles,
} from '../src/storage/migrations.js';
import type { ApiKeyData, ApiKeyStore, Bindings } from '../src/types.js';

beforeAll(() => {
	initializeApiCore();
});

const NEON_URL =
	'postgres://violet_user:s3cret-password@ep-test-123.us-east-2.aws.neon.tech/violet';

function keyStore(keys: Record<string, Partial<ApiKeyData>>): ApiKeyStore {
	return {
		async getByToken(token: string) {
			const data = keys[token];
			if (!data) return null;
			return {
				id: token,
				name: token,
				createdAt: new Date().toISOString(),
				scopes: [],
				...data,
			};
		},
	};
}

const WILDCARD_KEYS = keyStore({ 'wild-key': { scopes: ['*'] } });

describe('CORS allowlist', () => {
	const app = createApp();
	const DEV_ENV: Bindings = { ENVIRONMENT: 'development' };
	const PROD_ENV: Bindings = {
		ENVIRONMENT: 'production',
		VERCEL_ENV: 'production',
		USE_MEMORY_DATABASE: true,
		API_KEYS: WILDCARD_KEYS,
		VIOLET_CORS_ORIGINS: 'https://app.example.com, https://admin.example.com',
	};

	const fromOrigin = (origin: string | undefined, env: Bindings, path = '/api/v1/health') =>
		app.request(path, { headers: origin ? { Origin: origin } : {} }, env);

	const preflight = (origin: string, env: Bindings, path = '/api/v1/nodes') =>
		app.request(
			path,
			{
				method: 'OPTIONS',
				headers: {
					Origin: origin,
					'Access-Control-Request-Method': 'POST',
					'Access-Control-Request-Headers': 'content-type, x-api-key',
				},
			},
			env,
		);

	it('allows the local web dev servers by default in development', async () => {
		for (const origin of DEFAULT_DEV_CORS_ORIGINS) {
			const res = await fromOrigin(origin, DEV_ENV);
			expect(res.headers.get('Access-Control-Allow-Origin')).toBe(origin);
			expect(res.headers.get('Access-Control-Allow-Credentials')).toBeNull();
			expect(res.headers.get('Vary')).toContain('Origin');
		}
	});

	it('allows no browser origins by default in preview, production, or an unset environment', async () => {
		for (const env of [
			{ ENVIRONMENT: 'production' },
			{ ENVIRONMENT: 'preview' },
			{ VERCEL_ENV: 'preview' },
			{},
		]) {
			const res = await fromOrigin('http://localhost:5173', env);
			expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
		}
	});

	it('allows configured origins by exact match only', async () => {
		const allowed = await fromOrigin('https://app.example.com', PROD_ENV);
		expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe('https://app.example.com');
		expect(allowed.headers.get('Access-Control-Allow-Credentials')).toBeNull();

		for (const origin of [
			'https://app.example.com.evil.test',
			'https://evil.app.example.com',
			'http://app.example.com',
			'https://app.example.com:8443',
			'https://APP.example.com.evil.test',
			'null',
			'*',
		]) {
			const res = await fromOrigin(origin, PROD_ENV);
			expect(res.headers.get('Access-Control-Allow-Origin'), origin).toBeNull();
		}
	});

	it('never reflects an unapproved origin or answers with a wildcard', async () => {
		const res = await fromOrigin('https://attacker.test', PROD_ENV, '/api/v1/nodes');
		expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
		expect([...res.headers.values()].join(' ')).not.toContain('attacker.test');
	});

	it('answers preflight for allowed origins with the API key header and no credentials', async () => {
		const res = await preflight('https://admin.example.com', PROD_ENV);
		expect(res.status).toBe(204);
		expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://admin.example.com');
		expect(res.headers.get('Access-Control-Allow-Headers')).toContain('X-API-Key');
		expect(res.headers.get('Access-Control-Allow-Methods')).toContain('POST');
		expect(res.headers.get('Access-Control-Allow-Credentials')).toBeNull();
	});

	it('does not grant preflight to disallowed origins', async () => {
		const res = await preflight('https://attacker.test', PROD_ENV);
		expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
	});

	it('serves requests without an Origin header (server-side consumers) unchanged', async () => {
		const res = await fromOrigin(undefined, PROD_ENV, '/api/v1/nodes');
		expect(res.status).toBe(401);
		expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();

		const authed = await app.request(
			'/api/v1/nodes',
			{ headers: { 'X-API-Key': 'wild-key' } },
			PROD_ENV,
		);
		expect(authed.status).toBe(200);
		expect(authed.headers.get('Access-Control-Allow-Origin')).toBeNull();
	});

	it('does not treat CORS as authentication', async () => {
		const res = await fromOrigin('https://app.example.com', PROD_ENV, '/api/v1/nodes');
		expect(res.status).toBe(401);
		expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://app.example.com');
	});

	it('lets an explicit VIOLET_CORS_ORIGINS replace the development defaults', async () => {
		const env = { ...DEV_ENV, VIOLET_CORS_ORIGINS: 'http://localhost:4000' };
		expect(
			(await fromOrigin('http://localhost:4000', env)).headers.get('Access-Control-Allow-Origin'),
		).toBe('http://localhost:4000');
		expect(
			(await fromOrigin('http://localhost:5173', env)).headers.get('Access-Control-Allow-Origin'),
		).toBeNull();
	});
});

describe('CORS origin parsing', () => {
	it('normalizes valid origins and drops duplicates', () => {
		const { origins, warnings } = parseCorsOrigins(
			'https://App.Example.com/ https://app.example.com\nhttp://localhost:5173',
			'production',
		);
		expect(origins).toEqual(['https://app.example.com', 'http://localhost:5173']);
		expect(warnings).toEqual([]);
	});

	it.each([
		['*', 'wildcards'],
		['https://*.example.com', 'wildcards'],
		['https://app.example.com/path', 'bare origin'],
		['https://user:pass@app.example.com', 'bare origin'],
		['https://app.example.com?x=1', 'bare origin'],
		['ftp://app.example.com', 'http and https'],
		['app.example.com', 'scheme://host'],
		['http://app.example.com', 'plain http'],
	])('rejects %s in production', (entry, reason) => {
		const { origins, warnings } = parseCorsOrigins(entry, 'production');
		expect(origins).toEqual([]);
		expect(warnings).toHaveLength(1);
		expect(warnings[0].variable).toBe('VIOLET_CORS_ORIGINS');
		expect(warnings[0].message).toContain(reason);
		expect(warnings[0].message).not.toContain(entry);
	});

	it('accepts plain http for non-local hosts only in development and test', () => {
		expect(parseCorsOrigins('http://devbox.lan:5173', 'development').origins).toEqual([
			'http://devbox.lan:5173',
		]);
		expect(parseCorsOrigins('http://devbox.lan:5173', 'preview').origins).toEqual([]);
	});

	it('keeps valid entries when others are invalid', () => {
		const { origins, warnings } = resolveCorsOrigins({
			ENVIRONMENT: 'preview',
			VIOLET_CORS_ORIGINS: '*, https://ok.example.com',
		});
		expect(origins).toEqual(['https://ok.example.com']);
		expect(warnings[0].message).toContain('Entry 1');
	});
});

describe('Hosted configuration validation', () => {
	const app = createApp();

	beforeAll(async () => await resetDatabase());

	it.each([
		['production', { ENVIRONMENT: 'production', VERCEL_ENV: 'production' }],
		['preview', { ENVIRONMENT: 'preview', VERCEL_ENV: 'preview' }],
		['VERCEL_ENV-only preview', { VERCEL_ENV: 'preview' }],
	])('reports %s without a Neon URL as misconfigured', async (_label, env) => {
		const res = await app.request('/api/v1/health', undefined, env);
		expect(res.status).toBe(503);
		const body = await res.json();
		expect(body.data.status).toBe('misconfigured');
		expect(body.data.storage).toBe('unavailable');
		expect(body.data.issues).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ severity: 'error', variable: 'VIOLET_NEON_DATABASE_URL' }),
			]),
		);
	});

	it('rejects persistence requests in preview and production without a Neon URL', async () => {
		for (const environment of ['preview', 'production']) {
			const env = { ENVIRONMENT: environment, VERCEL_ENV: environment, API_KEYS: WILDCARD_KEYS };
			const write = await app.request(
				'/api/v1/nodes',
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json', 'X-API-Key': 'wild-key' },
					body: JSON.stringify({ name: `no-neon-${environment}`, type: 'root' }),
				},
				env,
			);
			expect(write.status).toBe(503);
			const body = await write.json();
			expect(body.error.code).toBe('SERVICE_UNAVAILABLE');
			expect(body.error.message).toContain('VIOLET_NEON_DATABASE_URL');

			const read = await app.request(
				'/api/v1/nodes',
				{ headers: { 'X-API-Key': 'wild-key' } },
				env,
			);
			expect(read.status).toBe(503);
		}
	});

	it('still authenticates before reporting missing storage', async () => {
		const res = await app.request('/api/v1/nodes', undefined, { ENVIRONMENT: 'production' });
		expect(res.status).toBe(401);
	});

	it('rejects storage for unset or unknown environments', async () => {
		for (const env of [{}, { ENVIRONMENT: 'staging' }]) {
			const config = resolveRuntimeConfig(env);
			expect(config.storage).toBe('unavailable');
			expect(config.errors.map((issue) => issue.variable)).toEqual(
				expect.arrayContaining(['ENVIRONMENT', 'VIOLET_NEON_DATABASE_URL']),
			);
		}
		expect((await app.request('/api/v1/health')).status).toBe(503);
	});

	it('keeps deliberate memory storage for development and test', async () => {
		for (const env of [
			{ ENVIRONMENT: 'development' },
			{ ENVIRONMENT: 'test' },
			{ VERCEL_ENV: 'development' },
		]) {
			const res = await app.request('/api/v1/health', undefined, env);
			expect(res.status).toBe(200);
			const body = await res.json();
			expect(body.data.status).toBe('healthy');
			expect(body.data.storage).toBe('memory');
		}
	});

	it('does not let a hosted VERCEL_ENV run on memory storage', () => {
		const config = resolveRuntimeConfig({ ENVIRONMENT: 'test', VERCEL_ENV: 'production' });
		expect(config.storage).toBe('unavailable');
		expect(config.errors.map((issue) => issue.variable)).toContain('ENVIRONMENT');
	});

	it('accepts a hosted environment with a Neon URL and reports no secrets', () => {
		const config = resolveRuntimeConfig({
			ENVIRONMENT: 'production',
			VERCEL_ENV: 'production',
			VIOLET_NEON_DATABASE_URL: NEON_URL,
		});
		expect(config.storage).toBe('neon');
		expect(config.errors).toEqual([]);
		expect(JSON.stringify(config)).not.toContain('s3cret');
		expect(resolveRuntimeConfig({ ENVIRONMENT: 'preview', DATABASE_URL: NEON_URL }).storage).toBe(
			'neon',
		);
	});

	it('warns when ENVIRONMENT and VERCEL_ENV disagree', () => {
		const config = resolveRuntimeConfig({
			ENVIRONMENT: 'production',
			VERCEL_ENV: 'preview',
			VIOLET_NEON_DATABASE_URL: NEON_URL,
		});
		expect(config.errors).toEqual([]);
		expect(config.warnings.map((issue) => issue.variable)).toContain('ENVIRONMENT');
	});

	it('reports ignored CORS entries as degraded, not misconfigured', async () => {
		const res = await app.request('/api/v1/health', undefined, {
			ENVIRONMENT: 'development',
			VIOLET_CORS_ORIGINS: '*',
		});
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.data.status).toBe('degraded');
		expect(body.data.issues[0]).toMatchObject({
			severity: 'warning',
			variable: 'VIOLET_CORS_ORIGINS',
		});
	});
});

describe('Process env adapter', () => {
	const saved = { ...process.env };

	afterEach(() => {
		process.env = { ...saved };
	});

	it('passes VIOLET_CORS_ORIGINS through and never opts into memory storage', () => {
		process.env.VIOLET_CORS_ORIGINS = 'https://app.example.com';
		process.env.USE_MEMORY_DATABASE = 'true';
		const bindings = getProcessEnvBindings();
		expect(bindings.VIOLET_CORS_ORIGINS).toBe('https://app.example.com');
		expect(bindings.USE_MEMORY_DATABASE).toBeUndefined();
	});
});

describe('Keys from apikeys.create', () => {
	const saved = { ...process.env };
	const app = createApp();

	afterEach(() => {
		process.env = { ...saved };
	});

	it('authenticate through VIOLET_API_KEYS_JSON with exactly the scopes asked for', async () => {
		const created = await apiKeysCreateCommand.handler(
			{ id: 'consumer-preview', name: 'Consumer', scopes: ['tokens:read', 'export:read'] },
			{ db: createMemoryDatabase() },
		);
		const token = created.data?.token ?? '';
		delete process.env.VIOLET_NEON_DATABASE_URL;
		delete process.env.DATABASE_URL;
		process.env.ENVIRONMENT = 'preview';
		process.env.VIOLET_API_KEYS_JSON = JSON.stringify([created.data?.seed]);
		const env = { ...getProcessEnvBindings(), USE_MEMORY_DATABASE: true };
		const get = (path: string, key: string) =>
			app.request(path, { headers: { 'X-API-Key': key } }, env);

		expect((await get('/api/v1/tokens/catalog', token)).status).toBe(200);
		expect((await get('/api/v1/nodes', token)).status).toBe(403);
		expect((await get('/api/v1/tokens/catalog', `${token}x`)).status).toBe(401);
	});
});

describe('Migration status helpers', () => {
	it('lists migration files in apply order', async () => {
		const files = await listMigrationFiles();
		expect(files[0]).toBe('0001_core_schema.sql');
		expect([...files].sort()).toEqual(files);
	});

	it('compares files with applied migrations', () => {
		expect(compareMigrations(['0001.sql', '0002.sql'], ['0001.sql', '0009.sql'])).toEqual({
			applied: ['0001.sql'],
			pending: ['0002.sql'],
			unknown: ['0009.sql'],
		});
	});

	it('describes a migration target without credentials', () => {
		const target = describeConnectionTarget(NEON_URL);
		expect(target).toBe('ep-test-123.us-east-2.aws.neon.tech/violet');
		expect(target).not.toContain('s3cret');
		expect(target).not.toContain('violet_user');
		expect(describeConnectionTarget('not a url')).toBe('(unparseable connection string)');
	});
});

describe('Post-deploy smoke checks', () => {
	const app = createApp();
	const smokeKeys = keyStore({
		'smoke-key': {
			scopes: [
				'nodes:read',
				'nodes:write',
				'tokens:read',
				'tokens:write',
				'export:read',
				'analyze:read',
			],
		},
		'smoke-limited-key': { scopes: ['nodes:read'], rateLimit: 4 },
	});

	beforeAll(async () => await resetDatabase());

	const fetchFor =
		(env: Bindings) =>
		(input: string, init?: RequestInit): Promise<Response> =>
			Promise.resolve(app.request(input, init, env));

	const run = (env: Bindings, overrides: Partial<Parameters<typeof runSmokeChecks>[0]> = {}) =>
		runSmokeChecks({
			baseUrl: 'https://violet-preview.test/',
			apiKey: 'smoke-key',
			limitedKey: 'smoke-limited-key',
			expectStorage: 'memory',
			fetch: fetchFor(env),
			...overrides,
		});

	it('passes every check against a correctly configured deployment and cleans up', async () => {
		const env: Bindings = {
			ENVIRONMENT: 'preview',
			VERCEL_ENV: 'preview',
			USE_MEMORY_DATABASE: true,
			API_KEYS: smokeKeys,
		};
		const report = await run(env, { runId: 'pass' });

		expect(report.checks.filter((check) => !check.ok)).toEqual([]);
		expect(report.ok).toBe(true);
		expect(report.environment).toBe('preview');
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

		const after = await app.request(
			`/api/v1/nodes/${report.nodeId}`,
			{ headers: { 'X-API-Key': 'smoke-key' } },
			env,
		);
		expect(after.status).toBe(404);
	});

	it('refuses the dev key', async () => {
		const report = await run({ ENVIRONMENT: 'preview' }, { apiKey: 'violet-dev-key' });
		expect(report.ok).toBe(false);
		expect(report.checks).toHaveLength(1);
		expect(report.checks[0].name).toBe('smoke keys');
	});

	it('stops at health when the deployment is misconfigured', async () => {
		const report = await run({ ENVIRONMENT: 'production', API_KEYS: smokeKeys });
		expect(report.ok).toBe(false);
		expect(report.checks.map((check) => check.name)).toEqual(['health']);
		expect(report.checks[0].detail).toContain('VIOLET_NEON_DATABASE_URL');
	});

	it('requires --allow-production before writing to production', async () => {
		const env: Bindings = {
			ENVIRONMENT: 'production',
			USE_MEMORY_DATABASE: true,
			API_KEYS: smokeKeys,
		};
		const guarded = await run(env, { runId: 'guarded' });
		expect(guarded.ok).toBe(false);
		expect(guarded.checks.at(-1)?.name).toBe('production guard');
	});

	it('refuses to treat a development target as a hosted deployment', async () => {
		const report = await run({ ENVIRONMENT: 'development', API_KEYS: smokeKeys });
		expect(report.ok).toBe(false);
		expect(report.checks.at(-1)?.name).toBe('hosted target');
	});

	it('fails the rate-limit check when the limited key allows too many requests', async () => {
		const env: Bindings = {
			ENVIRONMENT: 'preview',
			USE_MEMORY_DATABASE: true,
			API_KEYS: keyStore({
				'smoke-key': { scopes: ['*'] },
				'smoke-limited-key': { scopes: ['nodes:read'], rateLimit: 1000 },
			}),
		};
		const report = await run(env, { runId: 'loose-limit', maxRateLimitRequests: 5 });
		const rate = report.checks.find((check) => check.name === 'rate limit is enforced');
		expect(rate?.ok).toBe(false);
		expect(rate?.detail).toContain('rateLimit <= 5');
		expect(report.checks.at(-2)?.name).toBe('cleanup: soft-delete smoke node');
	});

	const previewEnv = (): Bindings => ({
		ENVIRONMENT: 'preview',
		USE_MEMORY_DATABASE: true,
		API_KEYS: smokeKeys,
	});

	/** Forward to the app, but throw a network error for requests that match `fails`. */
	const flakyFetch = (env: Bindings, fails: (input: string, init?: RequestInit) => boolean) => {
		const calls: string[] = [];
		const doFetch = (input: string, init?: RequestInit): Promise<Response> => {
			calls.push(`${init?.method ?? 'GET'} ${new URL(input).pathname}`);
			if (fails(input, init)) {
				return Promise.reject(new TypeError('fetch failed: ECONNRESET'));
			}
			return Promise.resolve(app.request(input, init, env));
		};
		return { calls, doFetch };
	};

	it('records a network error after the health check and still cleans up', async () => {
		const env = previewEnv();
		const { calls, doFetch } = flakyFetch(env, (input) => input.endsWith('/json'));
		const report = await run(env, { runId: 'network-drop', fetch: doFetch });

		expect(report.ok).toBe(false);
		const failed = report.checks.find((check) => check.name === 'export: json');
		expect(failed).toMatchObject({ ok: false, detail: 'request failed: fetch failed: ECONNRESET' });
		// The run stops after the failed request, then cleans up and skips the rest
		expect(report.checks.map((check) => check.name).slice(-2)).toEqual([
			'export: json',
			'cleanup: soft-delete smoke node',
		]);
		expect(report.checks.at(-1)?.ok).toBe(true);
		expect(calls.at(-1)).toBe(`DELETE /api/v1/nodes/${report.nodeId}`);

		const after = await app.request(
			`/api/v1/nodes/${report.nodeId}`,
			{ headers: { 'X-API-Key': 'smoke-key' } },
			env,
		);
		expect(after.status).toBe(404);
	});

	it('reports a failed cleanup with the node id to remove instead of throwing', async () => {
		const env = previewEnv();
		const { doFetch } = flakyFetch(
			env,
			(input, init) => input.endsWith('/json') || init?.method === 'DELETE',
		);
		const report = await run(env, { runId: 'cleanup-drop', fetch: doFetch });

		expect(report.ok).toBe(false);
		const cleanup = report.checks.at(-1);
		expect(cleanup?.name).toBe('cleanup: soft-delete smoke node');
		expect(cleanup?.ok).toBe(false);
		expect(cleanup?.detail).toContain('request failed: fetch failed: ECONNRESET');
		expect(cleanup?.detail).toContain(`remove ${report.nodeId} by hand`);
		expect(cleanup?.detail).toContain('endpoints/violet-service/README.md');
	});

	it('attempts cleanup when the create request itself fails', async () => {
		const env = previewEnv();
		const { calls, doFetch } = flakyFetch(
			env,
			(input, init) => init?.method === 'POST' && input.endsWith('/api/v1/nodes'),
		);
		const report = await run(env, { runId: 'create-drop', fetch: doFetch });

		expect(report.ok).toBe(false);
		expect(report.checks.map((check) => check.name).slice(-2)).toEqual([
			'write: create smoke node',
			'cleanup: soft-delete smoke node',
		]);
		// The node was never created, so the 404 from cleanup is not a second failure
		expect(report.checks.at(-1)).toMatchObject({ ok: true, status: 404 });
		expect(calls.at(-1)).toBe(`DELETE /api/v1/nodes/${report.nodeId}`);
	});

	it('stops cleanly when the network drops before the smoke node exists', async () => {
		const env = previewEnv();
		let healthChecked = false;
		const { calls, doFetch } = flakyFetch(env, (input) => {
			if (input.endsWith('/health')) {
				healthChecked = true;
				return false;
			}
			return healthChecked;
		});
		const report = await run(env, { runId: 'early-drop', fetch: doFetch });

		expect(report.ok).toBe(false);
		expect(report.checks.map((check) => check.name)).toEqual(['health', 'missing key is rejected']);
		expect(calls.some((call) => call.startsWith('DELETE'))).toBe(false);
	});

	it('never throws when the injected fetch throws synchronously', async () => {
		const report = await run(previewEnv(), {
			runId: 'sync-throw',
			fetch: () => {
				throw new Error('boom');
			},
		});
		expect(report.ok).toBe(false);
		expect(report.checks).toEqual([
			expect.objectContaining({ name: 'health', ok: false, detail: 'request failed: boom' }),
		]);
	});

	it('points migrate, smoke, and cleanup hints at @lushly-dev/violet-api in AFD', () => {
		const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
		const migrateSrc = readFileSync(resolve(pkgRoot, 'scripts/migrate.ts'), 'utf8');
		const smokeScriptSrc = readFileSync(resolve(pkgRoot, 'scripts/smoke.ts'), 'utf8');
		const smokeLibSrc = readFileSync(resolve(pkgRoot, 'src/smoke.ts'), 'utf8');
		expect(migrateSrc).toContain('pnpm -F @lushly-dev/violet-api migrate');
		expect(migrateSrc).not.toContain('packages/api');
		expect(smokeScriptSrc).toContain('pnpm -F @lushly-dev/violet-api smoke');
		expect(smokeScriptSrc).not.toContain('packages/api');
		expect(smokeLibSrc).toContain('endpoints/violet-service/README.md');
		expect(smokeLibSrc).not.toContain('SETUP.md');
	});
});
