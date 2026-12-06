/**
 * `[mcp] client_origins` (phase 6 specification, 3.6; #4182), proved against the real host on the development profile in
 * this process, over TLS, with a real token from the provider it mounts: a listed browser MCP client's origin gets the
 * CORS preflight, `<base>mcp` and the well-known documents with its origin echoed and never cookie credentials; an
 * unlisted origin is refused as before. `mcp.test.ts` proves a deployment that lists none serves no CORS.
 */

import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedTestPeople, TEST_RATE_LIMIT } from '@lushly-dev/loam-identity/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { restrictAcls } from './acl.js';
import { runBootstrap, withBootstrapProvider } from './bootstrap.js';
import { type DevProfile, runDev } from './dev.js';
import { INERT_POLICY } from './headers.js';
import { clientAnswer } from './host.js';
import { deploymentFile, fixtureDist, raw } from './test-support.js';
import { agentToken, type HostSend, registerTestClients } from './testing/oauth.js';

const BASE = '/loam/';
const PASSWORD = 'correct horse battery staple';
const REDIRECT = 'http://127.0.0.1:43123/callback';
const PROVIDER = `[workspace]\nid = "acme"\n\n[identity]\nmode = "provider"\norganization = "acme"\nmethods = ["passkey", "password"]\n\n[site]\nbase_path = "${BASE}"\n\n`;
const CLIENT = 'https://client.example.net';
const LOCAL_CLIENT = 'http://localhost:6274';

let profile: DevProfile;
let clientId: string;
let suiteRoot: string;

const call = (
	path: string,
	options: { method?: string; headers?: Record<string, string>; json?: unknown } = {}
) => {
	const url = new URL(profile.origin);
	return raw(Number(url.port), path, {
		tls: true,
		host: url.host,
		method: options.method ?? (options.json === undefined ? 'GET' : 'POST'),
		...(options.headers ? { headers: options.headers } : {}),
		...(options.json === undefined ? {} : { json: options.json }),
	});
};

const send: HostSend = async (path, options) => {
	const url = new URL(profile.origin);
	return (await raw(Number(url.port), path, {
		tls: true,
		host: url.host,
		method: options.method,
		headers: {
			...options.headers,
			...(options.body !== undefined
				? { 'content-length': String(Buffer.byteLength(options.body)) }
				: {}),
		},
		...(options.body !== undefined ? { body: options.body } : {}),
	})) as never;
};

const METADATA = () => [
	`/.well-known/oauth-protected-resource${BASE}mcp`,
	'/.well-known/oauth-protected-resource',
	`/.well-known/oauth-authorization-server${BASE}api/auth`,
];

beforeAll(async () => {
	suiteRoot = await realpath(await mkdtemp(join(tmpdir(), 'loam-host-clients-')));
	if (process.platform === 'win32') restrictAcls([suiteRoot]);
	const deployment = await deploymentFile(suiteRoot, PROVIDER);
	const dist = await fixtureDist(suiteRoot);
	const report = await runBootstrap({
		form: 'dev',
		deployment,
		slug: 'acme',
		name: 'Acme',
		ownerEmail: 'first@acme.example',
	});
	await withBootstrapProvider({ form: 'dev', deployment }, async ({ provider }) => {
		await seedTestPeople(provider.auth, report.organization.id, [
			{ email: 'olu@acme.example', name: 'Olu', role: 'owner', password: PASSWORD },
		]);
		const ids = await registerTestClients(
			provider.auth,
			{ email: 'olu@acme.example', password: PASSWORD },
			[{ name: 'p6-browser-client', redirect: REDIRECT }]
		);
		clientId = ids['p6-browser-client'] as string;
	});
	profile = await runDev({
		deployment,
		dist,
		rateLimit: TEST_RATE_LIMIT,
		mcp: { client_origins: [CLIENT, LOCAL_CLIENT] },
	});
}, 120_000);
afterAll(async () => {
	await profile?.host.close();
	if (suiteRoot) await rm(suiteRoot, { recursive: true, force: true });
});

describe('#4182: browser MCP clients on listed origins (3.6)', () => {
	it('answers a listed origin’s preflight, as a browser sends it, on `<base>mcp` and every metadata document', async () => {
		const asks = [
			[`${BASE}mcp`, 'POST', ['authorization', 'content-type', 'mcp-protocol-version']],
			[`${BASE}mcp`, 'GET', ['authorization', 'mcp-protocol-version']],
			...METADATA().map((path) => [path, 'GET', ['mcp-protocol-version']] as const),
		] as const;
		for (const origin of [CLIENT, LOCAL_CLIENT]) {
			for (const [path, method, headers] of asks) {
				const preflight = await call(path, {
					method: 'OPTIONS',
					headers: {
						origin,
						'access-control-request-method': method,
						'access-control-request-headers': headers.join(', '),
					},
				});
				const at = `${origin} ${method} ${path}`;
				expect(preflight.status, at).toBe(204);
				expect(preflight.headers['access-control-allow-origin'], at).toBe(origin);
				expect(String(preflight.headers.vary), at).toContain('Origin');
				expect(String(preflight.headers['access-control-allow-methods']), at).toContain(method);
				const allowed = String(preflight.headers['access-control-allow-headers'])
					.toLowerCase()
					.split(/,\s*/);
				for (const header of headers) expect(allowed, `${at} ${header}`).toContain(header);
				expect(preflight.headers['access-control-allow-credentials'], at).toBeUndefined();
				expect(preflight.headers['content-security-policy'], at).toBe(INERT_POLICY);
				expect(preflight.headers['cache-control'], at).toBe(
					path.startsWith('/.well-known') ? 'no-cache' : 'no-store'
				);
			}
			const mcp = await call(`${BASE}mcp`, {
				method: 'OPTIONS',
				headers: { origin, 'access-control-request-method': 'POST' },
			});
			expect(String(mcp.headers['access-control-expose-headers'])).toContain('WWW-Authenticate');
		}
	});

	it('serves a listed origin the metadata and `<base>mcp`, with its token, its origin echoed and no credentials', async () => {
		for (const path of METADATA()) {
			const answer = await call(path, { headers: { origin: CLIENT } });
			expect(answer.status, path).toBe(200);
			expect(answer.headers['access-control-allow-origin'], path).toBe(CLIENT);
			expect(answer.headers['access-control-allow-credentials'], path).toBeUndefined();
			expect(answer.headers['content-security-policy'], path).toBe(INERT_POLICY);
			expect(answer.headers['cache-control'], path).toBe('no-cache');
		}
		const list = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
		const headers = {
			origin: CLIENT,
			accept: 'application/json, text/event-stream',
			'mcp-protocol-version': '2025-11-25',
		};
		const challenged = await call(`${BASE}mcp`, { json: list, headers });
		expect(challenged.status).toBe(401);
		expect(challenged.headers['access-control-allow-origin']).toBe(CLIENT);
		const made = await agentToken(send, {
			origin: profile.origin,
			providerPath: `${BASE}api/auth`,
			email: 'olu@acme.example',
			password: PASSWORD,
			clientId,
			redirect: REDIRECT,
			resource: `${profile.origin}${BASE}mcp`,
		});
		expect(made.access, JSON.stringify(made.refused)).toBeTruthy();
		const listed = await call(`${BASE}mcp`, {
			json: list,
			headers: { ...headers, authorization: `Bearer ${made.access}` },
		});
		expect(listed.status, listed.body).toBe(200);
		expect(listed.headers['access-control-allow-origin']).toBe(CLIENT);
		expect(listed.headers['access-control-allow-credentials']).toBeUndefined();
		expect(listed.headers['cache-control']).toBe('no-store');
	});

	it('refuses an unlisted origin as before: 403 with no CORS, on the preflight, `<base>mcp` and the metadata', async () => {
		const http = profile.origin.replace(/^https:/, 'http:');
		for (const origin of ['https://evil.example', http, 'null', 'http://localhost:6275']) {
			for (const path of [`${BASE}mcp`, ...METADATA()]) {
				for (const method of ['OPTIONS', 'GET']) {
					const refused = await call(path, {
						method,
						headers: { origin, 'access-control-request-method': 'POST' },
					});
					expect(refused.status, `${method} ${origin} ${path}`).toBe(403);
					expect(refused.headers['access-control-allow-origin'], path).toBeUndefined();
				}
			}
		}
	});

	it('echoes the server’s own origin as AFD does, names `Vary: Origin` with no Origin too, and keeps other methods off', async () => {
		for (const path of [`${BASE}mcp`, ...METADATA()]) {
			const metadata = path.startsWith('/.well-known');
			const own = await call(path, {
				...(metadata ? {} : { json: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } }),
				headers: { origin: profile.origin, accept: 'application/json, text/event-stream' },
			});
			expect(own.status, path).toBe(metadata ? 200 : 401);
			expect(own.headers['access-control-allow-origin'], path).toBe(profile.origin);
			const none = await call(path, metadata ? {} : { json: {} });
			expect(String(none.headers.vary), path).toContain('Origin');
			expect(none.headers['access-control-allow-origin'], path).toBeUndefined();
		}
		for (const path of METADATA())
			expect((await call(path, { method: 'POST', headers: { origin: CLIENT } })).status, path).toBe(
				404
			);
		for (const method of ['PUT', 'PATCH', 'HEAD'])
			expect(
				(await call(`${BASE}mcp`, { method, headers: { origin: CLIENT } })).status,
				method
			).toBe(404);
	});

	it('answers a listed origin’s preflight and `POST` on the token endpoint and client registration, with no cookie credentials (#4357)', async () => {
		const routes = ['oauth2/token', 'oauth2/register'].map((route) => `${BASE}api/auth/${route}`);
		for (const origin of [CLIENT, LOCAL_CLIENT]) {
			for (const path of routes) {
				const at = `${origin} ${path}`;
				const preflight = await call(path, {
					method: 'OPTIONS',
					headers: {
						origin,
						'access-control-request-method': 'POST',
						'access-control-request-headers': 'authorization, content-type',
					},
				});
				expect(preflight.status, at).toBe(204);
				expect(preflight.headers['access-control-allow-origin'], at).toBe(origin);
				expect(String(preflight.headers.vary), at).toContain('Origin');
				expect(String(preflight.headers['access-control-allow-methods']), at).toContain('POST');
				const allowed = String(preflight.headers['access-control-allow-headers'])
					.toLowerCase()
					.split(/,\s*/);
				for (const header of ['authorization', 'content-type'])
					expect(allowed, `${at} ${header}`).toContain(header);
				expect(preflight.headers['access-control-allow-credentials'], at).toBeUndefined();
				expect(preflight.headers['content-security-policy'], at).toBe(INERT_POLICY);
				expect(preflight.headers['cache-control'], at).toBe('no-store');
			}
		}
		const made = await agentToken(send, {
			origin: profile.origin,
			providerPath: `${BASE}api/auth`,
			email: 'olu@acme.example',
			password: PASSWORD,
			clientId,
			redirect: REDIRECT,
			resource: `${profile.origin}${BASE}mcp`,
			scope: 'loam:read loam:write offline_access',
		});
		expect(made.refresh, JSON.stringify(made.refused)).toBeTruthy();
		const body = new URLSearchParams({
			grant_type: 'refresh_token',
			refresh_token: made.refresh as string,
			client_id: clientId,
			resource: `${profile.origin}${BASE}mcp`,
		}).toString();
		const refreshed = await send(`${BASE}api/auth/oauth2/token`, {
			method: 'POST',
			headers: { origin: CLIENT, 'content-type': 'application/x-www-form-urlencoded' },
			body,
		});
		expect(refreshed.status, refreshed.body).toBe(200);
		expect((JSON.parse(refreshed.body) as { access_token?: string }).access_token).toBeTruthy();
		expect(refreshed.headers['access-control-allow-origin']).toBe(CLIENT);
		expect(String(refreshed.headers.vary)).toContain('Origin');
		expect(refreshed.headers['access-control-allow-credentials']).toBeUndefined();
		expect(refreshed.headers['cache-control']).toBe('no-store');
		expect(refreshed.headers['set-cookie']).toBeUndefined();
		// Registration answers the client as the provider decides (refused here: dynamic registration is off), readable
		// by the page that asked.
		const registered = await send(`${BASE}api/auth/oauth2/register`, {
			method: 'POST',
			headers: { origin: LOCAL_CLIENT, 'content-type': 'application/json' },
			body: JSON.stringify({ client_name: 'browser', redirect_uris: [REDIRECT] }),
		});
		expect(registered.status).toBeGreaterThanOrEqual(400);
		expect(registered.headers['access-control-allow-origin']).toBe(LOCAL_CLIENT);
		expect(registered.headers['access-control-allow-credentials']).toBeUndefined();
	});

	it('keeps CORS off the provider’s other routes, and off the token endpoint for an unlisted origin (#4357)', async () => {
		const preflight = (path: string, origin: string) =>
			call(path, {
				method: 'OPTIONS',
				headers: { origin, 'access-control-request-method': 'POST' },
			});
		for (const route of ['sign-in/email', 'oauth2/authorize', 'oauth2/consent', 'get-session']) {
			const path = `${BASE}api/auth/${route}`;
			const answer = await preflight(path, CLIENT);
			expect(answer.status, path).toBe(404);
			expect(answer.headers['access-control-allow-origin'], path).toBeUndefined();
		}
		const http = profile.origin.replace(/^https:/, 'http:');
		for (const origin of ['https://evil.example', http, 'null', profile.origin]) {
			for (const route of ['oauth2/token', 'oauth2/register']) {
				const path = `${BASE}api/auth/${route}`;
				const answer = await preflight(path, origin);
				expect(answer.status, `${origin} ${path}`).toBe(404);
				expect(answer.headers['access-control-allow-origin'], path).toBeUndefined();
				const posted = await call(path, { json: {}, headers: { origin } });
				expect(posted.headers['access-control-allow-origin'], `${origin} ${path}`).toBeUndefined();
			}
		}
		// A listed client's preflight for another method, and its `PUT`, stay 404, with no CORS.
		const other = await call(`${BASE}api/auth/oauth2/token`, {
			method: 'OPTIONS',
			headers: { origin: CLIENT, 'access-control-request-method': 'PUT' },
		});
		expect(other.status).toBe(404);
		expect(other.headers['access-control-allow-origin']).toBeUndefined();
		// A listed client's `PUT` stays 404, with no CORS.
		const put = await call(`${BASE}api/auth/oauth2/token`, {
			method: 'PUT',
			headers: { origin: CLIENT },
		});
		expect(put.status).toBe(404);
		expect(put.headers['access-control-allow-origin']).toBeUndefined();
	});

	it('shows the provider neither a listed client’s Origin nor its cookies, and keeps its body (#4357)', async () => {
		let seen: Request | undefined;
		const provider = {
			auth: {
				handler: async (request: Request) => {
					seen = request;
					return new Response('{}', { status: 200, headers: { 'set-cookie': 'x=1' } });
				},
			},
		} as unknown as Parameters<typeof clientAnswer>[0];
		const body = 'grant_type=refresh_token&refresh_token=r';
		const answer = await clientAnswer(
			provider,
			new Request('https://loam.example/loam/api/auth/oauth2/token', {
				method: 'POST',
				headers: {
					origin: CLIENT,
					cookie: 'better-auth.session_token=s',
					'content-type': 'application/x-www-form-urlencoded',
				},
				body,
			}),
			{ headers: {} } as never,
			CLIENT
		);
		expect(seen?.headers.has('origin')).toBe(false);
		expect(seen?.headers.has('cookie')).toBe(false);
		expect(seen?.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
		expect(await seen?.text()).toBe(body);
		expect(answer.headers.get('access-control-allow-origin')).toBe(CLIENT);
		expect(answer.headers.get('access-control-allow-credentials')).toBeNull();
		expect(answer.headers.get('cache-control')).toBe('no-store');
	});
});
