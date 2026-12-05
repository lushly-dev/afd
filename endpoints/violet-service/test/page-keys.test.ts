/**
 * Phase B3 of Hosted Violet (#3631): a page's key, `theme:read` alone, bound to a node, with the
 * origins it may be used from. What scenario `06-a-key-for-a-page` cannot show, because it is a
 * property of the HTTP request: the origin check, CORS for a page, the one route the key reaches
 * among all the service has, and the limit of a key every visitor shares.
 *
 * One leg runs on the in-memory database and key store; the last runs on a disposable Postgres
 * database (`VIOLET_TEST_NEON_DATABASE_URL`, or `VIOLET_NEON_LOCAL_PROXY=1` with
 * `VIOLET_TEST_POSTGRES_URL`), where the key is in `api_keys` and the counts in `api_rate_limits`.
 */

import {
	createMemoryKeyStore,
	generateKeyToken,
	hashKeyToken,
	registry,
} from '@lushly-dev/violet-afd/worker';
import { createNeonPostgresClient } from '@lushly-dev/violet-core/neon';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { initializeApiCore } from '../src/core.js';
import { resetDatabase } from '../src/middleware/context.js';
import { runNeonMigrations } from '../src/storage/migrations.js';
import type { ApiKeySeed, Bindings } from '../src/types.js';

const baseTestNeonUrl = process.env.VIOLET_TEST_NEON_DATABASE_URL;

const PAGE = 'https://app.example';
const OTHER = 'https://other.example';

beforeAll(() => {
	initializeApiCore();
});

afterEach(async () => {
	await resetDatabase();
});

interface Sent {
	status: number;
	headers: Headers;
	text: string;
	/** The parsed JSON body, or an empty object when there is none. */
	body: Record<string, unknown>;
}

function client(env: Bindings) {
	const app = createApp();
	const send = async (
		method: string,
		path: string,
		headers: Record<string, string>,
		body?: unknown,
	): Promise<Sent> => {
		const res = await app.request(
			path,
			{
				method,
				headers: {
					...headers,
					...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
				},
				body: body === undefined ? undefined : JSON.stringify(body),
			},
			env,
		);
		const text = await res.text();
		let parsed: Record<string, unknown> = {};
		try {
			parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
		} catch {
			parsed = {};
		}
		return { status: res.status, headers: res.headers, text, body: parsed };
	};
	const command = (token: string, name: string, input: Record<string, unknown>) =>
		send('POST', '/api/v1/command', { 'X-API-Key': token }, { command: name, input });
	return { app, send, command };
}

type Client = ReturnType<typeof client>;

/** base -> client-a -> client-a-dark, and base -> client-b, each with a value of its own. */
async function seedTree(c: Client, root: string): Promise<void> {
	for (const [id, parentId] of [
		['base', null],
		['client-a', 'base'],
		['client-a-dark', 'client-a'],
		['client-b', 'base'],
	] as const) {
		const made = await c.command(root, 'violet-node-create', { id, name: `${id} name`, parentId });
		expect(made.status, id).toBe(200);
	}
	for (const [nodeId, tokenId, value, command] of [
		['base', 'color.brand.primary', '#3355ff', 'violet-token-add'],
		['client-a-dark', 'color.brand.primary', '#99aaff', 'violet-token-override'],
		['client-b', 'color.b.secret', '#dead00', 'violet-token-add'],
	] as const) {
		const set = await c.command(root, command, {
			nodeId,
			tokenId,
			value,
			reason: 'internal reason canary',
			...(command === 'violet-token-add' ? { metadata: { owner: 'owner-canary' } } : {}),
		});
		expect(set.status, `${nodeId} ${tokenId}`).toBe(200);
	}
}

async function makePageKey(
	c: Client,
	root: string,
	id: string,
	extra: Record<string, unknown> = {},
): Promise<string> {
	const made = await c.command(root, 'violet-key-create', {
		id,
		name: 'Client A site',
		node: 'client-a',
		scopes: ['theme:read'],
		origins: [PAGE],
		...extra,
	});
	expect(made.status, JSON.stringify(made.body)).toBe(200);
	return (made.body.data as { token: string }).token;
}

async function memoryEnv(extra: Partial<Bindings> = {}) {
	const keys = createMemoryKeyStore();
	const root = generateKeyToken();
	await keys.insert(
		{
			id: 'root',
			name: 'Root',
			scopes: ['*'],
			node: null,
			origins: [],
			createdAt: new Date().toISOString(),
			rateLimit: 100_000,
		},
		await hashKeyToken(root),
	);
	const env: Bindings = {
		ENVIRONMENT: 'production',
		USE_MEMORY_DATABASE: true,
		KEY_STORE: keys,
		...extra,
	};
	return { env, root };
}

function varyOf(res: Sent): string[] {
	return (res.headers.get('Vary') ?? '')
		.split(',')
		.map((v) => v.trim().toLowerCase())
		.filter(Boolean);
}

describe("a page's key on the service (in-memory)", () => {
	it('loads and switches a theme from a listed origin, with CORS a browser accepts and no word of the ancestors', async () => {
		const { env, root } = await memoryEnv();
		const c = client(env);
		await seedTree(c, root);
		const page = await makePageKey(c, root, 'site-load');

		for (const [node, value] of [
			['client-a', '#3355ff'],
			['client-a-dark', '#99aaff'],
		]) {
			const res = await c.send('GET', `/api/v1/nodes/${node}/tokens`, {
				'X-API-Key': page,
				Origin: PAGE,
			});
			expect(res.status, node).toBe(200);
			expect(res.headers.get('Access-Control-Allow-Origin')).toBe(PAGE);
			expect(res.headers.get('Access-Control-Expose-Headers')).toContain('ETag');
			expect(varyOf(res)).toEqual(expect.arrayContaining(['origin', 'x-api-key']));
			const data = res.body.data as { tokens: Record<string, unknown>[] };
			expect(data.tokens).toEqual([
				{
					id: 'color.brand.primary',
					value,
					resolvedValue: value,
					finalValue: value,
					resolvedAt: node,
				},
			]);
			// Nothing names an ancestor, an owner, a reason or a node's name
			for (const canary of [
				'"base"',
				'base name',
				'client-a name',
				'owner-canary',
				'internal reason',
				'client-b',
				'ancestryChain',
				'sources',
			]) {
				expect(res.text, `${node}: ${canary}`).not.toContain(canary);
			}

			// Revalidation, as the runtime does it, keeps the page's CORS answer
			const again = await c.send('GET', `/api/v1/nodes/${node}/tokens`, {
				'X-API-Key': page,
				Origin: PAGE,
				'If-None-Match': res.headers.get('ETag') ?? '',
			});
			expect(again.status).toBe(304);
			expect(again.headers.get('Access-Control-Allow-Origin')).toBe(PAGE);
			expect(varyOf(again)).toEqual(expect.arrayContaining(['origin', 'x-api-key']));
		}

		// A node outside the branch is "not found", and that answer is no more cacheable than a theme
		const outside = await c.send('GET', '/api/v1/nodes/client-b/tokens', {
			'X-API-Key': page,
			Origin: PAGE,
		});
		expect(outside.status).toBe(404);
		expect(outside.headers.get('Cache-Control')).toBe('private, no-cache');
		expect(varyOf(outside)).toEqual(expect.arrayContaining(['origin', 'x-api-key']));
	});

	it('refuses any other origin, a missing one and a non-canonical spelling, the same for every node', async () => {
		const { env, root } = await memoryEnv({ VIOLET_CORS_ORIGINS: OTHER });
		const c = client(env);
		await seedTree(c, root);
		const page = await makePageKey(c, root, 'site-origin');

		const refusals = new Map<string, Set<string>>();
		for (const origin of [
			OTHER,
			undefined,
			'null',
			'https://APP.example',
			'https://app.example/',
			'https://app.example:443',
			'http://app.example',
			'https://app.example.other.example',
			`${PAGE}, ${OTHER}`,
		]) {
			for (const node of ['client-a', 'client-a-dark', 'client-b', 'base', 'missing-node']) {
				const res = await c.send('GET', `/api/v1/nodes/${node}/tokens`, {
					'X-API-Key': page,
					...(origin === undefined ? {} : { Origin: origin }),
				});
				expect({ origin, node, status: res.status }).toEqual({ origin, node, status: 403 });
				const error = res.body.error as Record<string, unknown>;
				expect(error.code).toBe('ORIGIN_NOT_ALLOWED');
				expect(error.suggestion).toBeTruthy();
				// The refusal is not readable by the page that made it, even one the deployment lists
				expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
				const key = origin === undefined ? 'none' : 'some';
				const seen = refusals.get(key) ?? new Set<string>();
				seen.add(JSON.stringify(error));
				refusals.set(key, seen);
				expect(res.text).not.toContain(node);
			}
		}
		// One refusal for a request with an Origin and one for a request without, whatever the node
		expect(refusals.get('some')?.size).toBe(1);
		expect(refusals.get('none')?.size).toBe(1);

		// The same refusal on every other route, before the route's own checks
		for (const path of ['/api/v1/nodes', '/api/v1/audit', '/api/v1/commands']) {
			const res = await c.send('GET', path, { 'X-API-Key': page, Origin: OTHER });
			expect({
				path,
				status: res.status,
				code: (res.body.error as { code?: string })?.code,
			}).toEqual({ path, status: 403, code: 'ORIGIN_NOT_ALLOWED' });
		}
	});

	it("answers the preflight alike for any origin, for a GET of a node's tokens only", async () => {
		const { env, root } = await memoryEnv();
		const c = client(env);
		await seedTree(c, root);
		await makePageKey(c, root, 'site-preflight');

		const preflight = (path: string, origin: string, method = 'GET') =>
			c.send('OPTIONS', path, {
				Origin: origin,
				'Access-Control-Request-Method': method,
				'Access-Control-Request-Headers': 'content-type,x-api-key,if-none-match',
			});

		const answers = [];
		for (const origin of [PAGE, OTHER]) {
			for (const node of ['client-a', 'client-b', 'missing-node']) {
				const res = await preflight(`/api/v1/nodes/${node}/tokens`, origin);
				expect(res.status).toBe(204);
				expect(res.headers.get('Access-Control-Allow-Origin')).toBe(origin);
				expect(res.headers.get('Access-Control-Allow-Methods')).toBe('GET');
				expect(res.headers.get('Access-Control-Allow-Headers')?.toLowerCase()).toContain(
					'x-api-key',
				);
				expect(res.headers.get('Access-Control-Allow-Headers')?.toLowerCase()).toContain(
					'if-none-match',
				);
				expect(res.headers.get('Access-Control-Allow-Credentials')).toBeNull();
				expect(varyOf(res)).toContain('origin');
				answers.push(
					JSON.stringify(
						[...res.headers.entries()]
							.filter(([name]) => name.startsWith('access-control-') || name === 'vary')
							.map(([name, value]) => [name, value.replace(origin, '<ORIGIN>')]),
					),
				);
			}
		}
		// A preflight carries no key: its answer says nothing about which origins have one
		expect(new Set(answers).size).toBe(1);

		// Any other method or route keeps the deployment's own list, which names neither origin
		for (const [path, method] of [
			['/api/v1/nodes/client-a/tokens', 'POST'],
			['/api/v1/nodes/client-a', 'GET'],
			['/api/v1/command', 'POST'],
			['/api/v1/nodes/client-a/tokens/extra', 'GET'],
		]) {
			const res = await preflight(path, PAGE, method);
			expect({ path, method, allow: res.headers.get('Access-Control-Allow-Origin') }).toEqual({
				path,
				method,
				allow: null,
			});
		}
		// A sandboxed or opaque origin is never allowed
		expect(
			(await preflight('/api/v1/nodes/client-a/tokens', 'null')).headers.get(
				'Access-Control-Allow-Origin',
			),
		).toBeNull();
	});

	it('reaches the tokens route and nothing else the service has, and writes nothing', async () => {
		const { env, root } = await memoryEnv();
		const c = client(env);
		await seedTree(c, root);
		const page = await makePageKey(c, root, 'site-walk');
		const headers = { 'X-API-Key': page, Origin: PAGE };
		const auditBefore = await c.command(root, 'violet-audit-list', { limit: 1 });

		const routes = new Map<string, { method: string; path: string }>();
		for (const route of c.app.routes) {
			if (route.method === 'ALL' || !route.path.startsWith('/api/v1/')) continue;
			routes.set(`${route.method} ${route.path}`, { method: route.method, path: route.path });
		}
		expect(routes.size).toBeGreaterThan(20);
		// Public without any key
		const PUBLIC = /^\/api\/v1\/(health|openapi)(\/|$)/;
		const reached: string[] = [];
		for (const { method, path } of routes.values()) {
			if (PUBLIC.test(path)) continue;
			for (const node of ['client-a', 'client-a-dark', 'client-b', 'base']) {
				const concrete = path
					.replace(':id', node)
					.replace(':token', 'color.brand.primary')
					.replace(/:[A-Za-z]+/g, 'x');
				const body = ['POST', 'PUT', 'PATCH'].includes(method)
					? path === '/api/v1/command'
						? { command: 'violet-token-resolve', input: { nodeId: node } }
						: {}
					: undefined;
				const res = await c.send(method, concrete, headers, body);
				const code = (res.body.error as { code?: string } | undefined)?.code;
				if (res.status < 300) {
					reached.push(`${method} ${path} ${node}`);
					continue;
				}
				if (res.status === 404) {
					// Only the tokens route looks a node up, and only for a node outside the branch
					expect({ route: `${method} ${concrete}`, code }).toEqual({
						route: `GET /api/v1/nodes/${node}/tokens`,
						code: 'NODE_NOT_FOUND',
					});
					expect(['client-b', 'base']).toContain(node);
					continue;
				}
				expect({ route: `${method} ${concrete}`, status: res.status, code }).toEqual({
					route: `${method} ${concrete}`,
					status: 403,
					code: 'INSUFFICIENT_SCOPE',
				});
			}
		}
		// The catalogue of commands is open to every key, as OpenAPI is to anyone: it names commands
		// and scopes and holds nothing from the tree
		expect(reached.sort()).toEqual([
			'GET /api/v1/commands base',
			'GET /api/v1/commands client-a',
			'GET /api/v1/commands client-a-dark',
			'GET /api/v1/commands client-b',
			'GET /api/v1/nodes/:id/tokens client-a',
			'GET /api/v1/nodes/:id/tokens client-a-dark',
		]);

		// Every command over the command route, tokens.resolve included, is refused before it runs
		for (const { name } of registry.list()) {
			const res = await c.send('POST', '/api/v1/command', headers, {
				command: name,
				input: { nodeId: 'client-a', id: 'client-a' },
			});
			expect({ name, status: res.status }).toEqual({ name, status: 403 });
			expect(['INSUFFICIENT_SCOPE', 'COMMAND_NOT_ALLOWED']).toContain(
				(res.body.error as { code: string }).code,
			);
		}

		// No write: the audit log, which every write records, has not moved
		const auditAfter = await c.command(root, 'violet-audit-list', { limit: 1 });
		expect((auditAfter.body.data as { summary: unknown }).summary).toEqual(
			(auditBefore.body.data as { summary: unknown }).summary,
		);
	});

	it('gives each visitor a budget of their own under a ceiling for the key', async () => {
		const { env, root } = await memoryEnv({ VIOLET_PAGE_KEY_CLIENT_RATE_LIMIT: '3' });
		const c = client(env);
		await seedTree(c, root);
		const page = await makePageKey(c, root, 'site-limit', { rateLimit: 5 });
		const load = (address: string) =>
			c.send('GET', '/api/v1/nodes/client-a/tokens', {
				'X-API-Key': page,
				Origin: PAGE,
				'X-Forwarded-For': `${address}, 10.0.0.1`,
			});

		// One visitor: three loads, then refused, and the refusals do not spend the key's ceiling
		for (let i = 0; i < 3; i++) expect((await load('203.0.113.1')).status).toBe(200);
		for (let i = 0; i < 5; i++) {
			const limited = await load('203.0.113.1');
			expect(limited.status).toBe(429);
			expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
			expect(limited.headers.get('X-RateLimit-Limit')).toBe('3');
			// The page's runtime must be able to read the refusal to fall back to its cache
			expect(limited.headers.get('Access-Control-Allow-Origin')).toBe(PAGE);
		}
		// Another visitor still loads, until the key's ceiling of five is spent
		expect((await load('203.0.113.2')).status).toBe(200);
		const last = await load('203.0.113.2');
		expect(last.status).toBe(200);
		expect(last.headers.get('X-RateLimit-Limit')).toBe('5');
		expect(last.headers.get('X-RateLimit-Remaining')).toBe('0');
		const ceiling = await load('203.0.113.3');
		expect(ceiling.status).toBe(429);
		expect(ceiling.headers.get('X-RateLimit-Limit')).toBe('5');
		expect((ceiling.body.error as { code: string }).code).toBe('RATE_LIMITED');
	});

	it('counts an IPv6 visitor by their /64, so rotating through it does not multiply the budget', async () => {
		const { env, root } = await memoryEnv({ VIOLET_PAGE_KEY_CLIENT_RATE_LIMIT: '2' });
		const c = client(env);
		await seedTree(c, root);
		const page = await makePageKey(c, root, 'site-v6');
		const load = (address: string) =>
			c.send('GET', '/api/v1/nodes/client-a/tokens', {
				'X-API-Key': page,
				Origin: PAGE,
				'X-Forwarded-For': address,
			});
		expect((await load('2001:db8:0:1::1')).status).toBe(200);
		expect((await load('2001:DB8:0:1:ffff:ffff:ffff:ffff')).status).toBe(200);
		expect((await load('2001:db8:0:1:abcd::3')).status).toBe(429);
		// Another /64 is another visitor, and an IPv4-mapped address is its IPv4 address
		expect((await load('2001:db8:0:2::1')).status).toBe(200);
		expect((await load('203.0.113.4')).status).toBe(200);
		expect((await load('203.0.113.4')).status).toBe(200);
		expect((await load('::ffff:203.0.113.4')).status).toBe(429);
		expect((await load('::ffff:cb00:7104')).status).toBe(429);
	});

	it('defaults the budgets for a page key that sets none, and ignores an unreadable setting', async () => {
		const { env, root } = await memoryEnv({ VIOLET_PAGE_KEY_CLIENT_RATE_LIMIT: 'lots' });
		const c = client(env);
		await seedTree(c, root);
		const page = await makePageKey(c, root, 'site-default');
		const res = await c.send('GET', '/api/v1/nodes/client-a/tokens', {
			'X-API-Key': page,
			Origin: PAGE,
			'X-Forwarded-For': '203.0.113.9',
		});
		expect(res.status).toBe(200);
		expect(res.headers.get('X-RateLimit-Limit')).toBe('6000');
	});

	it('refuses a seeded theme:read key that is unbound, lists no origins or holds another scope, from any origin', async () => {
		const keys = createMemoryKeyStore();
		const now = new Date().toISOString();
		const unbound = generateKeyToken();
		const noOrigins = generateKeyToken();
		const broader = generateKeyToken();
		await keys.insert(
			{
				id: 'broader',
				name: 'W',
				scopes: ['theme:read', 'nodes:write', 'read'],
				node: 'client-a',
				origins: [PAGE],
				createdAt: now,
			},
			await hashKeyToken(broader),
		);
		await keys.insert(
			{
				id: 'unbound',
				name: 'U',
				scopes: ['theme:read'],
				node: null,
				origins: [PAGE],
				createdAt: now,
			},
			await hashKeyToken(unbound),
		);
		await keys.insert(
			{
				id: 'no-origins',
				name: 'N',
				scopes: ['theme:read'],
				node: 'client-a',
				origins: [],
				createdAt: now,
			},
			await hashKeyToken(noOrigins),
		);
		const c = client({ ENVIRONMENT: 'production', USE_MEMORY_DATABASE: true, KEY_STORE: keys });
		for (const token of [unbound, noOrigins, broader]) {
			const res = await c.send('GET', '/api/v1/nodes/client-a/tokens', {
				'X-API-Key': token,
				Origin: PAGE,
			});
			expect(res.status).toBe(403);
			expect((res.body.error as { code: string }).code).toBe('ORIGIN_NOT_ALLOWED');
			expect((res.body.error as { message: string }).message).toContain('theme:read alone');
		}
		// Nor does the broader scope write from the page's origin
		const write = await c.send(
			'POST',
			'/api/v1/nodes',
			{ 'X-API-Key': broader, Origin: PAGE },
			{ id: 'planted', name: 'Planted', parent: 'client-a', type: 'shared' },
		);
		expect(write.status).toBe(403);
		expect((write.body.error as { code: string }).code).toBe('ORIGIN_NOT_ALLOWED');
	});

	it('refuses to make a page key that could be read beyond its branch or used from anywhere', async () => {
		const { env, root } = await memoryEnv();
		const c = client(env);
		await seedTree(c, root);
		for (const extra of [
			{ origins: [] },
			{ origins: ['https://*.example'] },
			{ origins: ['null'] },
			{ node: null },
			{ scopes: ['theme:read', 'tokens:read'] },
		]) {
			const made = await c.command(root, 'violet-key-create', {
				id: 'bad-page',
				name: 'Bad',
				node: 'client-a',
				scopes: ['theme:read'],
				origins: [PAGE],
				...extra,
			});
			expect({ extra, status: made.status }).toEqual({ extra, status: 400 });
			expect((made.body.error as { suggestion?: string }).suggestion).toBeTruthy();
		}
	});
});

function withDatabaseName(connectionString: string, dbName: string): string {
	const url = new URL(connectionString);
	url.pathname = `/${dbName}`;
	return url.toString();
}

describe.skipIf(!baseTestNeonUrl)("a page's key on the service (Postgres)", () => {
	it('checks the origin and counts each visitor in api_rate_limits, by a hash of the address', async () => {
		const dbName = `violet_page_key_test_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
		const admin = createNeonPostgresClient(baseTestNeonUrl as string);
		try {
			await admin.query(`CREATE DATABASE ${dbName}`);
		} finally {
			await admin.close();
		}
		const dbUrl = withDatabaseName(baseTestNeonUrl as string, dbName);

		try {
			await runNeonMigrations(dbUrl);
			// Hold the clock ten seconds into one minute, so the counted requests share a window
			const real = Date.now();
			vi.useFakeTimers({ toFake: ['Date'] });
			vi.setSystemTime(real - (real % 60_000) + 10_000);
			const root = generateKeyToken();
			const seeds: ApiKeySeed[] = [
				{
					token: root,
					data: {
						id: 'root',
						name: 'Root',
						createdAt: new Date().toISOString(),
						scopes: ['*'],
						rateLimit: 100_000,
					},
				},
			];
			const c = client({
				ENVIRONMENT: 'production',
				DATABASE_URL: dbUrl,
				API_KEY_BOOTSTRAP: seeds,
				VIOLET_PAGE_KEY_CLIENT_RATE_LIMIT: '2',
			});
			await seedTree(c, root);
			const page = await makePageKey(c, root, 'site-pg');

			const load = (origin: string) =>
				c.send('GET', '/api/v1/nodes/client-a-dark/tokens', {
					'X-API-Key': page,
					Origin: origin,
					'X-Forwarded-For': '198.51.100.7',
				});
			const ok = await load(PAGE);
			expect(ok.status).toBe(200);
			expect(ok.headers.get('Access-Control-Allow-Origin')).toBe(PAGE);
			expect((ok.body.data as { tokens: unknown[] }).tokens).toEqual([
				{
					id: 'color.brand.primary',
					value: '#99aaff',
					resolvedValue: '#99aaff',
					finalValue: '#99aaff',
					resolvedAt: 'client-a-dark',
				},
			]);
			const refused = await load(OTHER);
			expect(refused.status).toBe(403);
			expect((refused.body.error as { code: string }).code).toBe('ORIGIN_NOT_ALLOWED');
			expect((await load(PAGE)).status).toBe(200);
			expect((await load(PAGE)).status).toBe(429);

			const verify = createNeonPostgresClient(dbUrl);
			try {
				const rows = await verify.query<{ identifier: string }>(
					"SELECT identifier FROM api_rate_limits WHERE identifier LIKE 'rate:page:%'",
				);
				expect(rows).toHaveLength(1);
				expect(rows[0]?.identifier).toMatch(/^rate:page:site-pg:[0-9a-f]{32}$/);
				expect(rows[0]?.identifier).not.toContain('198.51.100.7');

				// A key every visitor sends records its use at most once a minute, not on every request
				const lastUsed = async () =>
					(
						await verify.query<{ last_used_at: Date }>(
							"SELECT last_used_at FROM api_keys WHERE key_id = 'site-pg'",
						)
					)[0]?.last_used_at;
				const recent = new Date(Date.now() - 10_000);
				await verify.query("UPDATE api_keys SET last_used_at = $1 WHERE key_id = 'site-pg'", [
					recent.toISOString(),
				]);
				await load(OTHER);
				expect((await lastUsed())?.getTime()).toBe(recent.getTime());
				await verify.query("UPDATE api_keys SET last_used_at = $1 WHERE key_id = 'site-pg'", [
					new Date(Date.now() - 120_000).toISOString(),
				]);
				await load(OTHER);
				expect((await lastUsed())?.getTime()).toBe(Date.now());
			} finally {
				await verify.close();
			}
		} finally {
			vi.useRealTimers();
			await resetDatabase();
			const cleanup = createNeonPostgresClient(baseTestNeonUrl as string);
			try {
				await cleanup.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
			} finally {
				await cleanup.close();
			}
		}
	}, 30_000);
});
