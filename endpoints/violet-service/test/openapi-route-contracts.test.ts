/**
 * The 13 hosted routes #5184 added to the OpenAPI document behave as the document says (#5323).
 *
 * `openapi-routes.test.ts` checks that the document and the Hono app list the same routes, and
 * `foundations/violet/packages/core/src/openapi/index.test.ts` checks the document's text. This
 * file checks the routes themselves, outside development mode, against what the document says
 * about each one: the public routes answer without a key and are never rate limited; the
 * protected routes answer 401 without a key and 403 `INSUFFICIENT_SCOPE` without the scope their
 * 403 response names, accept a key with exactly that scope and answer 429 `RATE_LIMITED` with the
 * documented headers once the key's limit is spent; the deprecated compare route still answers,
 * flagging the deprecation in its body. It also covers the two existing-route
 * fixes #5199 documented: `reason` on `POST /api/v1/nodes/{id}/tokens` and the export query
 * parameters. Every fixture is in memory and made here; nothing reaches a live service.
 * `endpoints/violet-service/docs/route-contracts.md` maps the coverage and the known deviations.
 */

import { buildOpenApiSpec } from '@lushly-dev/violet-core/worker';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { resetDatabase } from '../src/middleware/context.js';
import type { ApiKeyData } from '../src/types.js';

type Operation = {
	deprecated?: boolean;
	security?: unknown[];
	responses: Record<string, { $ref?: string; description?: string }>;
};

type RouteCase = {
	method: 'GET' | 'PUT' | 'POST' | 'DELETE';
	/** The path template as the document writes it. */
	template: string;
	/** A request to it that succeeds against the fixtures below. */
	path: string;
	body?: unknown;
};

/** The 13 routes from lushly-dev/violet#132 that #5184 documented, in its order. */
const PUBLIC_ROUTES: RouteCase[] = [
	{ method: 'GET', template: '/api/v1/health/commands', path: '/api/v1/health/commands' },
	{ method: 'GET', template: '/api/v1/openapi', path: '/api/v1/openapi' },
	{ method: 'GET', template: '/api/v1/openapi/spec.json', path: '/api/v1/openapi/spec.json' },
	{ method: 'GET', template: '/api/v1/openapi/spec.yaml', path: '/api/v1/openapi/spec.yaml' },
];

const PROTECTED_ROUTES: RouteCase[] = [
	{
		method: 'PUT',
		template: '/api/v1/nodes/{id}/tokens/{token}',
		path: '/api/v1/nodes/rc-child/tokens/color.primary',
		body: { value: '#222222', reason: 'contract check' },
	},
	{
		method: 'DELETE',
		template: '/api/v1/nodes/{id}/tokens/{token}',
		path: '/api/v1/nodes/rc-child/tokens/color.primary?reason=contract%20check',
	},
	{
		method: 'GET',
		template: '/api/v1/tokens/{token}/lineage',
		path: '/api/v1/tokens/color.primary/lineage?node=rc-child',
	},
	{
		method: 'POST',
		template: '/api/v1/tokens/copy',
		path: '/api/v1/tokens/copy',
		body: { nodeId: 'rc-sibling', token: 'color.primary', fromNodeId: 'rc-root' },
	},
	{
		method: 'POST',
		template: '/api/v1/tokens/reset',
		path: '/api/v1/tokens/reset',
		body: { nodeId: 'rc-child', token: 'color.primary' },
	},
	{
		method: 'GET',
		template: '/api/v1/analyze/{nodeId}/compliance',
		path: '/api/v1/analyze/rc-child/compliance?format=detailed',
	},
	{
		method: 'GET',
		template: '/api/v1/analyze/{nodeId}/deviations',
		path: '/api/v1/analyze/rc-child/deviations?from=rc-root',
	},
	{
		method: 'GET',
		template: '/api/v1/analyze/compare/{nodeA}/{nodeB}',
		path: '/api/v1/analyze/compare/rc-child/rc-sibling',
	},
	{
		method: 'GET',
		template: '/api/v1/analyze/{nodeId}/constraints',
		path: '/api/v1/analyze/rc-child/constraints?includeInherited=false',
	},
];

/** `/api/v1/health` is public too: with the four above, the five routes `isPublicApiPath` passes. */
const HEALTH: RouteCase = { method: 'GET', template: '/api/v1/health', path: '/api/v1/health' };

const RATE_LIMIT_HEADERS = ['X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset'];

const spec = buildOpenApiSpec() as unknown as {
	paths: Record<string, Record<string, Operation>>;
	components: { responses: Record<string, { headers?: Record<string, unknown> }> };
};

function operation(route: RouteCase): Operation {
	const op = spec.paths[route.template]?.[route.method.toLowerCase()];
	if (!op) throw new Error(`The document has no ${route.method} ${route.template}`);
	return op;
}

/** The one scope the operation's 403 response names, such as `tokens:write`. */
function documentedScope(route: RouteCase): string {
	const description = operation(route).responses['403']?.description ?? '';
	const scopes = description.match(/\b[a-z]+:(?:read|write)\b/g) ?? [];
	expect(scopes, `${route.method} ${route.template} 403`).toHaveLength(1);
	return scopes[0] as string;
}

/** Keys made per test, each with its own id so no two tests share a rate limit window. */
let keySerial = 0;
const keys = new Map<string, ApiKeyData>();

function makeKey(scopes: string[], rateLimit?: number): string {
	keySerial += 1;
	const token = `rc-key-${keySerial}-${Date.now()}`;
	keys.set(token, {
		id: token,
		name: `Route contract key ${keySerial}`,
		createdAt: new Date().toISOString(),
		scopes,
		...(rateLimit === undefined ? {} : { rateLimit }),
	});
	return token;
}

const PROD_ENV = {
	ENVIRONMENT: 'production',
	USE_MEMORY_DATABASE: true,
	API_KEYS: { getByToken: async (token: string) => keys.get(token) ?? null },
};

const app = createApp();

function send(route: Pick<RouteCase, 'method' | 'path' | 'body'>, key?: string) {
	const headers: Record<string, string> = { 'Content-Type': 'application/json' };
	if (key) headers['X-API-Key'] = key;
	return app.request(
		route.path,
		{
			method: route.method,
			headers,
			body: route.body === undefined ? undefined : JSON.stringify(route.body),
		},
		PROD_ENV,
	);
}

let adminKey = '';

/** A fresh tree: a root and two children, a token on the root that one child overrides. */
async function seed() {
	await resetDatabase();
	for (const node of [
		{ name: 'rc-root', type: 'root' },
		{ name: 'rc-child', type: 'product', parentId: 'rc-root' },
		{ name: 'rc-sibling', type: 'platform', parentId: 'rc-root' },
	]) {
		const res = await send({ method: 'POST', path: '/api/v1/nodes', body: node }, adminKey);
		expect(res.status, JSON.stringify(node)).toBe(201);
	}
	const added = await send(
		{
			method: 'POST',
			path: '/api/v1/nodes/rc-root/tokens',
			body: { token: 'color.primary', value: '#111111' },
		},
		adminKey,
	);
	expect(added.status).toBe(201);
	const overridden = await send(
		{
			method: 'PUT',
			path: '/api/v1/nodes/rc-child/tokens/color.primary',
			body: { value: '#333333' },
		},
		adminKey,
	);
	expect(overridden.status).toBe(200);
}

beforeAll(() => {
	// The default limit is enough: each seed's resetDatabase() also clears every rate limit window
	adminKey = makeKey(['*']);
});

describe('public routes answer without a key and are never rate limited', () => {
	beforeAll(seed);

	for (const route of [HEALTH, ...PUBLIC_ROUTES]) {
		it(`${route.method} ${route.template}`, async () => {
			const documented = Object.keys(operation(route).responses);
			const unthrottled = (res: Response) => {
				for (const header of ['Retry-After', ...RATE_LIMIT_HEADERS]) {
					expect(res.headers.get(header), header).toBeNull();
				}
			};

			const anonymous = await send(route);
			expect(documented, `status ${anonymous.status}`).toContain(String(anonymous.status));
			expect(anonymous.headers.get('Content-Type')).toContain('application/json');
			unthrottled(anonymous);

			// Requests here never count against a key: a fresh key with a limit of 1 still has it
			const fresh = makeKey(['nodes:read'], 1);
			for (let i = 0; i < 3; i += 1) {
				const res = await send(route, fresh);
				expect(res.status).toBe(anonymous.status);
				unthrottled(res);
			}
			const counted = await send({ method: 'GET', path: '/api/v1/nodes' }, fresh);
			expect(counted.status).toBe(200);
			expect(counted.headers.get('X-RateLimit-Remaining')).toBe('0');

			// Nor is a key whose limit is spent refused here: the route never reads it
			const spent = makeKey(['nodes:read'], 1);
			expect((await send({ method: 'GET', path: '/api/v1/nodes' }, spent)).status).toBe(200);
			expect((await send({ method: 'GET', path: '/api/v1/nodes' }, spent)).status).toBe(429);
			for (let i = 0; i < 3; i += 1) {
				const res = await send(route, spent);
				expect(res.status).toBe(anonymous.status);
				unthrottled(res);
			}
			// And an unknown key is not refused or counted either
			const unknown = await send(route, 'not-a-key');
			expect(unknown.status).toBe(anonymous.status);
			unthrottled(unknown);
		});
	}

	it('answers spec.yaml with the documented 501 NOT_IMPLEMENTED envelope', async () => {
		const res = await send(PUBLIC_ROUTES[3] as RouteCase);
		expect(res.status).toBe(501);
		expect(res.headers.get('Content-Type')).toContain('application/json');
		const json = await res.json();
		expect(json).toMatchObject({
			success: false,
			error: { code: 'NOT_IMPLEMENTED', suggestion: expect.stringContaining('spec.json') },
			meta: { requestId: expect.any(String) },
		});
	});

	it('serves the same document from /openapi and /openapi/spec.json', async () => {
		const wrapped = await (await send(PUBLIC_ROUTES[1] as RouteCase)).json();
		const raw = await (await send(PUBLIC_ROUTES[2] as RouteCase)).json();
		expect(wrapped).toMatchObject({ success: true, meta: { requestId: expect.any(String) } });
		expect(wrapped.data).toEqual(raw);
	});
});

describe('protected routes enforce the key, scope and limit the document gives them', () => {
	for (const route of PROTECTED_ROUTES) {
		describe(`${route.method} ${route.template}`, () => {
			// The write routes change the tree, so each test starts from a fresh one
			beforeEach(seed);

			it('answers 401 without a key or with an unknown one', async () => {
				for (const key of [undefined, 'not-a-key']) {
					const res = await send(route, key);
					expect(res.status).toBe(401);
					const json = await res.json();
					expect(json).toMatchObject({
						success: false,
						error: { code: 'UNAUTHORIZED', suggestion: expect.any(String) },
					});
				}
			});

			it('answers 403 INSUFFICIENT_SCOPE naming the documented scope', async () => {
				const scope = documentedScope(route);
				// A scope on another resource, so neither the scope nor a broader one covers the route
				const other = scope.startsWith('analyze:') ? 'tokens:write' : 'analyze:read';
				const res = await send(route, makeKey([other]));
				expect(res.status).toBe(403);
				const json = await res.json();
				expect(json.error).toMatchObject({
					code: 'INSUFFICIENT_SCOPE',
					details: { scopes: expect.arrayContaining([scope]) },
					suggestion: expect.any(String),
				});
			});

			it('accepts a key with only the documented scope, answering a documented status', async () => {
				const res = await send(route, makeKey([documentedScope(route)]));
				const documented = Object.keys(operation(route).responses);
				const body = await res.text();
				expect(res.status, body).toBeLessThan(300);
				expect(documented, `status ${res.status}`).toContain(String(res.status));
				expect(JSON.parse(body)).toMatchObject({ success: true });
				expect(res.headers.get('X-RateLimit-Limit')).not.toBeNull();
			});

			it('answers 429 RATE_LIMITED with the documented headers once the limit is spent', async () => {
				const key = makeKey([documentedScope(route)], 1);
				const first = await send(route, key);
				expect(first.status, await first.clone().text()).toBeLessThan(300);
				expect(first.headers.get('X-RateLimit-Remaining')).toBe('0');

				const limited = await send(route, key);
				expect(limited.status).toBe(429);
				const documentedHeaders = Object.keys(spec.components.responses.RateLimited?.headers ?? {});
				expect(documentedHeaders).toEqual(
					expect.arrayContaining(['Retry-After', ...RATE_LIMIT_HEADERS]),
				);
				for (const header of documentedHeaders) {
					expect(limited.headers.get(header), header).not.toBeNull();
				}
				expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
				const json = await limited.json();
				expect(json).toMatchObject({ success: false, error: { code: 'RATE_LIMITED' } });
			});
		});
	}
});

describe('the deprecated compare route', () => {
	beforeAll(seed);

	it('still answers, flagging the deprecation in its body but not in a Deprecation header', async () => {
		const res = await send(
			{ method: 'GET', path: '/api/v1/analyze/compare/rc-child/rc-sibling' },
			adminKey,
		);
		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.warnings).toEqual(
			expect.arrayContaining([expect.objectContaining({ code: 'DEPRECATED_COMMAND' })]),
		);
		expect(json.metadata).toMatchObject({ deprecated: true, replacement: expect.any(String) });
		// A known deviation (route-contracts.md): the command route sends one for a deprecated command
		expect(res.headers.get('Deprecation')).toBeNull();
	});
});

describe('existing-route parameters #5199 documented', () => {
	beforeEach(seed);

	const exported = async (format: string, query = '') => {
		const res = await send(
			{ method: 'GET', path: `/api/v1/export/rc-root/${format}?${query}` },
			adminKey,
		);
		return { status: res.status, json: await res.json() };
	};
	const content = async (format: string, query = '') => {
		const { status, json } = await exported(format, query);
		expect(status, `${format}?${query}`).toBe(200);
		return json.data.content as string;
	};

	it('records the documented reason on POST /api/v1/nodes/{id}/tokens', async () => {
		const res = await send(
			{
				method: 'POST',
				path: '/api/v1/nodes/rc-sibling/tokens',
				body: { token: 'size.pad', value: '4px', reason: 'contract reason' },
			},
			adminKey,
		);
		expect(res.status).toBe(201);

		// On the node's operation log and its audit event alike
		const node = await (
			await send({ method: 'GET', path: '/api/v1/nodes/rc-sibling?ops=true' }, adminKey)
		).json();
		expect(node.data.operations).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ tokenId: 'size.pad', reason: 'contract reason' }),
			]),
		);
		const audit = await (
			await send({ method: 'GET', path: '/api/v1/audit?node=rc-sibling' }, adminKey)
		).json();
		expect(audit.data.events).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					eventType: 'token_created',
					targetNode: 'rc-sibling',
					targetToken: 'size.pad',
					metadata: { reason: 'contract reason' },
				}),
			]),
		);
	});

	it('wraps the export in the documented selector', async () => {
		const scoped = await content('css', 'selector=.rc-theme');
		expect(scoped).toContain('.rc-theme {');
		expect(scoped).not.toContain(':root');
		const plain = await content('css');
		expect(plain).toContain(':root {');
		expect(plain).not.toContain('.rc-theme');
	});

	it('exports under a selector list with quoted punctuation', async () => {
		const selector = '.rc-theme, [data-note="};{&"]';
		const css = await content('css', `selector=${encodeURIComponent(selector)}`);
		expect(css).toContain(`\n${selector} {\n`);
	});

	it.each(['', '.rc-theme } .b'])(
		'refuses the selector %j with 400 and no CSS',
		async (selector) => {
			const refused = await exported('css', `selector=${encodeURIComponent(selector)}`);
			expect(refused.status).toBe(400);
			expect(refused.json).toMatchObject({
				success: false,
				error: {
					code: 'VALIDATION_ERROR',
					message: expect.stringMatching(/^selector /),
					suggestion: expect.stringContaining(':root'),
				},
			});
			expect(refused.json).not.toHaveProperty('data');
		},
	);

	it('groups by category only when groupByCategory is true', async () => {
		const added = await send(
			{
				method: 'POST',
				path: '/api/v1/nodes/rc-root/tokens',
				body: { token: 'space.gap', value: '4px' },
			},
			adminKey,
		);
		expect(added.status).toBe(201);
		const plain = await content('scss');
		const grouped = await content('scss', 'groupByCategory=true');
		expect(grouped).toContain('// Color');
		expect(grouped).toContain('// Space');
		expect(plain).not.toContain('// Color');
		// Any other value is off, as `false` is
		expect(await content('scss', 'groupByCategory=false')).toEqual(plain);
		expect(await content('scss', 'groupByCategory=1')).toEqual(plain);
	});

	it('takes the documented exportStyle values, nested by default, and refuses others', async () => {
		const nested = await content('typescript', 'exportStyle=nested');
		expect(nested).toContain('export const tokens = {');
		expect(await content('typescript')).toEqual(nested);
		expect(await content('typescript', 'exportStyle=')).toEqual(nested);
		const flat = await content('typescript', 'exportStyle=flat');
		expect(flat).toContain('export const colorPrimary');
		expect(flat).not.toContain('export const tokens = {');

		const refused = await exported('typescript', 'exportStyle=bogus');
		expect(refused.status).toBe(400);
		expect(refused.json).toMatchObject({
			success: false,
			error: { code: 'VALIDATION_ERROR', suggestion: expect.any(String) },
		});
		expect(refused.json.error.message).toContain('exportStyle');
	});
});

/**
 * Statuses two existing routes answer that their operations do not document yet. Each must still
 * be answered and still be missing from the document: documenting one fails this test, and the
 * entry then comes out. Changing the document is a separate decision (route-contracts.md).
 */
const UNDOCUMENTED_STATUSES: {
	route: RouteCase;
	status: number;
	code: string;
	key: () => string | undefined;
}[] = [
	...[
		{ status: 401, code: 'UNAUTHORIZED', key: () => undefined },
		{ status: 403, code: 'INSUFFICIENT_SCOPE', key: () => makeKey(['tokens:read']) },
	].map((gap) => ({
		...gap,
		route: {
			method: 'POST' as const,
			template: '/api/v1/nodes/{id}/tokens',
			path: '/api/v1/nodes/rc-sibling/tokens',
			body: { token: 'size.gap', value: '8px' },
		},
	})),
	{
		route: {
			method: 'POST',
			template: '/api/v1/nodes/{id}/tokens',
			path: '/api/v1/nodes/rc-missing/tokens',
			body: { token: 'size.gap', value: '8px' },
		},
		status: 404,
		code: 'NODE_NOT_FOUND',
		key: () => adminKey,
	},
	{
		route: {
			method: 'GET',
			template: '/api/v1/export/{nodeId}/{format}',
			path: '/api/v1/export/rc-root/css',
		},
		status: 401,
		code: 'UNAUTHORIZED',
		key: () => undefined,
	},
	{
		route: {
			method: 'GET',
			template: '/api/v1/export/{nodeId}/{format}',
			path: '/api/v1/export/rc-root/css?exportStyle=bogus',
		},
		status: 400,
		code: 'VALIDATION_ERROR',
		key: () => adminKey,
	},
];

describe('known deviations on the documented routes', () => {
	beforeAll(seed);

	it('answers a lineage request without node with a 400 that carries no suggestion', async () => {
		const res = await send(
			{ method: 'GET', path: '/api/v1/tokens/color.primary/lineage' },
			adminKey,
		);
		expect(res.status).toBe(400);
		const json = await res.json();
		expect(json.error.code).toBe('VALIDATION_ERROR');
		// A known deviation (route-contracts.md): every other failure here carries a suggestion
		expect(json.error.suggestion).toBeUndefined();
	});
});

describe('known undocumented statuses on existing routes', () => {
	beforeAll(seed);

	for (const gap of UNDOCUMENTED_STATUSES) {
		it(`${gap.route.method} ${gap.route.template} answers ${gap.status} ${gap.code}, not yet documented`, async () => {
			const res = await send(gap.route, gap.key());
			expect(res.status).toBe(gap.status);
			expect((await res.json()).error?.code).toBe(gap.code);
			expect(Object.keys(operation(gap.route).responses)).not.toContain(String(gap.status));
		});
	}
});
