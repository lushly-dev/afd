/**
 * @fileoverview A host's own layer (`spec/authorization.md`, M6, "A host's own layer"):
 * `handler.admit`, the host vouching for a caller, and `handler.preDispatchCheck`, the bearer
 * layer's own decision before dispatch, compared byte for byte with the bearer layer's answers and
 * with `spec/vectors/authorization.json`'s 403.
 */

import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type CommandContext, success } from '@lushly-dev/afd-core';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
	startTestAuthorizationServer,
	type TestAuthorizationServer,
} from '../test-support/authorization-server.js';
import * as credentialsEntry from './credentials.js';
import * as direct from './direct.js';
import * as root from './index.js';
import type { PreDispatch, PreDispatchCheckOptions } from './mcp-auth.js';
import { JwtVerifier, jwksKeySource } from './mcp-auth-jwt.js';
import type { ProtectedResource } from './mcp-auth-resource.js';
import type { Credentials } from './mcp-auth-rules.js';
import { ScopeChallenge } from './mcp-auth-scopes.js';
import { createScopeAuthority } from './mcp-auth-view.js';
import { defineCommand } from './schema.js';
import { createMcpHandler } from './server.js';
import type { McpHandlerOptions } from './server-types.js';
import { isVerifiedCredentials } from './verified-credentials.js';

/** The resource of `spec/vectors/authorization.json`'s challenge cases. */
const RESOURCE = 'https://todo.example.com/mcp';
const METADATA = 'https://todo.example.com/.well-known/oauth-protected-resource/mcp';

let as: TestAuthorizationServer;
beforeAll(async () => {
	as = await startTestAuthorizationServer({ resource: RESOURCE });
});
afterAll(() => as.close());
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

const seen: CommandContext[] = [];
const commands = [
	defineCommand({
		name: 'todo-list',
		description: 'List',
		expose: { mcp: true },
		scopes: ['todo:read'],
		input: z.object({ list: z.string().default('inbox') }),
		handler: async (input, context) => {
			if (context) seen.push(context);
			return success({
				list: input.list,
				verified: isVerifiedCredentials(context?.credentials),
				frozen: Object.isFrozen(context?.credentials),
			});
		},
	}),
	defineCommand({
		name: 'todo-purge',
		description: 'Purge',
		expose: { mcp: true },
		scopes: ['todo:write', 'todo:admin'],
		input: z.object({}),
		handler: async () => success({}),
	}),
];

function credentials(extra: Partial<Record<keyof Credentials, unknown>> = {}): Credentials {
	const now = Math.floor(Date.now() / 1000);
	return {
		issuer: as.issuer,
		subject: 'user-1',
		clientId: 'gateway-client',
		scopes: ['todo:read'],
		resource: RESOURCE,
		issuedAt: now - 10,
		expiresAt: now + 600,
		...extra,
	} as Credentials;
}

function handlerOptions(auth: Record<string, unknown> = {}): McpHandlerOptions {
	return {
		name: 'host-test',
		version: '1',
		host: '127.0.0.1',
		commands,
		toolStrategy: 'individual',
		auth: {
			resource: RESOURCE,
			authorizationServers: [as.issuer],
			verifier: new JwtVerifier({
				rules: { resource: RESOURCE },
				issuers: [{ issuer: as.issuer, algorithms: ['RS256'], keys: jwksKeySource(as.jwks()) }],
			}),
			onRefusal: () => {},
			...auth,
		} as never,
	};
}

async function listen(serve: (req: IncomingMessage, res: ServerResponse) => Promise<void>) {
	const server = createServer((req, res) => {
		serve(req, res).catch((error: Error) => {
			res.writeHead(599);
			res.end(error.message);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	cleanups.push(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function readAll(req: IncomingMessage): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks);
}

/**
 * A gateway: it vouches for every caller with `vouch()`'s credentials (none when it returns
 * `undefined`), runs the decision before dispatch, and passes the request on with its body.
 */
async function gateway(
	vouch: (req: IncomingMessage) => Credentials | undefined,
	options: { check?: PreDispatchCheckOptions | false; auth?: Record<string, unknown> } = {}
) {
	seen.length = 0;
	const handler = createMcpHandler(handlerOptions(options.auth));
	cleanups.push(async () => handler.dispose());
	const check = options.check === false ? undefined : handler.preDispatchCheck(options.check);
	const errors: Error[] = [];
	const base = await listen(async (req, res) => {
		const body = await readAll(req);
		const vouched = vouch(req);
		if (vouched) {
			try {
				handler.admit(req, vouched);
			} catch (error) {
				errors.push(error as Error);
			}
		}
		const decided: PreDispatch = check ? check.decide(req, body) : { proceed: true };
		if (!decided.proceed) {
			res.writeHead(decided.status, decided.headers);
			res.end(decided.body);
			return;
		}
		await handler(req, res, body);
	});
	return { base, errors, handler };
}

/** The bearer layer, for the same requests. */
async function bearerServer(auth: Record<string, unknown> = {}) {
	const handler = createMcpHandler(handlerOptions(auth));
	cleanups.push(async () => handler.dispose());
	return listen((req, res) => handler(req, res));
}

interface Sent {
	status: number;
	headers: Headers;
	text: string;
}

async function post(
	url: string,
	body: unknown,
	headers: Record<string, string> = {}
): Promise<Sent> {
	const response = await fetch(url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...headers },
		body: typeof body === 'string' ? body : JSON.stringify(body),
	});
	return { status: response.status, headers: response.headers, text: await response.text() };
}

const rpc = (method: string, params: unknown = {}) => ({ jsonrpc: '2.0', id: 1, method, params });

const shape = (sent: Sent) => ({
	status: sent.status,
	type: sent.headers.get('content-type'),
	challenge: sent.headers.get('www-authenticate'),
	// A call's trace id and timing differ between any two runs.
	body: sent.text
		.replace(/"(executionTimeMs|durationMs)":[0-9.]+/g, '"$1":0')
		.replace(/"traceId":"[^"]*"/g, '"traceId":"t"'),
});

describe('P3-E9: M6, a host admits the callers it vouches for', () => {
	it('is a method of the handler alone, never an export of any entry', async () => {
		for (const entry of [root, direct, credentialsEntry] as Record<string, unknown>[]) {
			expect(entry.admit).toBeUndefined();
			expect(Object.keys(entry).filter((name) => /admit|brand/i.test(name))).toEqual([]);
		}
		const plain = createMcpHandler({ name: 'plain', version: '1', commands });
		expect(() => plain.admit({} as IncomingMessage, credentials())).toThrow(
			/needs the auth option/
		);
		expect(() => plain.preDispatchCheck()).toThrow(/needs the auth option/);
	});

	it('gives the command frozen, branded credentials for the request alone', async () => {
		const { base, errors } = await gateway(() => credentials());
		const sent = await post(`${base}/rpc`, rpc('todo-list'));
		expect(errors).toEqual([]);
		expect(JSON.parse(sent.text).result).toMatchObject({
			success: true,
			data: { verified: true, frozen: true },
		});
		const context = seen[0] as CommandContext;
		expect(context.credentials).toEqual(
			credentials({
				expiresAt: (context.credentials as Credentials).expiresAt,
				issuedAt: (context.credentials as Credentials).issuedAt,
			})
		);
		expect(context.actor).toEqual({ kind: 'agent', id: 'gateway-client', onBehalfOf: 'user-1' });
		await vi.waitFor(() => expect(isVerifiedCredentials(context.credentials)).toBe(false));
	});

	it('refuses a request that already carries a bearer token, in the header or the query, encoded or not', async () => {
		const { base, errors } = await gateway(() => credentials(), { check: false });
		const header = await post(`${base}/rpc`, rpc('todo-list'), { Authorization: 'Bearer abc' });
		const query = await post(`${base}/rpc?access_token=abc`, rpc('todo-list'));
		// The name decoded as the bearer layer decodes it (M2): `%61` is `a`.
		const encoded = await post(`${base}/rpc?x=1&%61ccess%5Ftoken=abc`, rpc('todo-list'));
		expect(errors.map((error) => error.message)).toEqual([
			expect.stringMatching(/carries a bearer token/),
			expect.stringMatching(/carries a bearer token/),
			expect.stringMatching(/carries a bearer token/),
		]);
		// Not admitted, so the bearer layer answers: a bad token, and a token in the query.
		expect(header.status).toBe(401);
		expect(query.status).toBe(401);
		expect(encoded.status).toBe(401);
		expect(seen).toEqual([]);
	});

	it('refuses credentials that fail the checks a verifier’s do', async () => {
		const now = Math.floor(Date.now() / 1000);
		const refused: [
			Partial<Record<keyof Credentials, unknown>>,
			Record<string, unknown>,
			RegExp,
		][] = [
			[{ subject: '' }, {}, /rule claims/],
			[{ resource: 'https://elsewhere.example/mcp' }, {}, /rule claims/],
			[{ expiresAt: 'soon' }, {}, /rule claims/],
			[{ expiresAt: now }, {}, /rule expired/],
			[{ scopes: ['not a token'] }, {}, /rule claims/],
			[{}, { requireBoundTokens: true, verifier: undefined }, /rule binding/],
			[{ cnf: { 'x5t#S256': 'thumb' } }, {}, /rule binding/],
		];
		for (const [extra, auth, message] of refused) {
			const handler = createMcpHandler(
				handlerOptions({
					...auth,
					...(auth.requireBoundTokens
						? {
								verifier: new JwtVerifier({
									rules: { resource: RESOURCE, requireBoundTokens: true },
									issuers: [
										{ issuer: as.issuer, algorithms: ['RS256'], keys: jwksKeySource(as.jwks()) },
									],
								}),
							}
						: {}),
				})
			);
			const req = {
				headers: {},
				rawHeaders: [],
				url: '/rpc',
				socket: {},
			} as unknown as IncomingMessage;
			expect(() => handler.admit(req, credentials(extra)), JSON.stringify(extra)).toThrow(message);
			handler.dispose();
		}
	});

	it('refuses to admit a request twice: one request has one source of credentials', async () => {
		const handler = createMcpHandler(handlerOptions());
		cleanups.push(async () => handler.dispose());
		const req = {
			headers: {},
			rawHeaders: [],
			url: '/rpc',
			socket: {},
		} as unknown as IncomingMessage;
		handler.admit(req, credentials());
		expect(() => handler.admit(req, credentials())).toThrow(/admitted before/);
	});

	it('answers a request with neither admitted credentials nor a token with M5’s 401', async () => {
		const { base } = await gateway(() => undefined);
		const sent = await post(`${base}/rpc`, rpc('todo-list'));
		expect(sent.status).toBe(401);
		expect(sent.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${METADATA}"`);
		expect(seen).toEqual([]);
	});

	it('decides after routing when the host runs no decision before dispatch', async () => {
		const { base } = await gateway(() => credentials({ scopes: [] }), { check: false });
		const sent = await post(`${base}/rpc`, rpc('todo-list'));
		expect(sent.status).toBe(200);
		expect(JSON.parse(sent.text).result).toMatchObject({
			success: false,
			error: { code: 'INSUFFICIENT_SCOPE', details: { scopes: ['todo:read'] } },
		});
		expect(seen).toEqual([]);
	});

	it('sends the same scopes hint from tools/list on either lane after routing (#2778)', async () => {
		const { base } = await gateway(() => credentials({ scopes: [] }), {
			check: false,
			auth: { requiredScopes: ['todo:read'] },
		});
		const legacy = JSON.parse((await post(`${base}/message`, rpc('tools/list'))).text);
		const modern = JSON.parse(
			(
				await post(
					`${base}/mcp`,
					rpc('tools/list', {
						_meta: {
							'io.modelcontextprotocol/protocolVersion': '2026-07-28',
							'io.modelcontextprotocol/clientInfo': { name: 'host-test', version: '1' },
							'io.modelcontextprotocol/clientCapabilities': {},
						},
					}),
					{ 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/list' }
				)
			).text
		);
		const hint = {
			code: 'INSUFFICIENT_SCOPE',
			scopes: ['todo:read'],
			suggestion: expect.any(String),
		};
		expect(modern.error).toMatchObject({ code: -32600, data: hint });
		expect(Object.keys(modern.error.data).sort()).toEqual(Object.keys(hint).sort());
		// The whole error, its code and message too, is the modern lane's.
		expect(legacy.error).toEqual(modern.error);
	});
});

interface ChallengeCase {
	description: string;
	status: number;
	resource: string;
	missing?: string[];
	scopeQualifier?: string;
	header: string;
	body: unknown;
}

/** The scope qualifier of `spec/vectors/authorization.json`'s qualified cases. */
const QUALIFIER = 'https://todo.example.com/mcp/';

const challengeCases = (
	JSON.parse(
		readFileSync(new URL('../../../spec/vectors/authorization.json', import.meta.url), 'utf8')
	) as { challenges: ChallengeCase[] }
).challenges.filter((entry) => entry.status === 403);

/** The `auth` option for a case's `scopeQualifier`: the verifier strips what the metadata publishes. */
function qualifiedAuth(scopeQualifier: string | undefined): Record<string, unknown> {
	if (scopeQualifier === undefined) return {};
	return {
		scopeQualifier,
		verifier: new JwtVerifier({
			rules: { resource: RESOURCE, scopeQualifier },
			issuers: [{ issuer: as.issuer, algorithms: ['RS256'], keys: jwksKeySource(as.jwks()) }],
		}),
	};
}

describe('P3-E9: M6, the decision before dispatch of a host’s own layer', () => {
	it('loads every 403 challenge case, the qualified one included', () => {
		expect(challengeCases.map((entry) => entry.scopeQualifier !== undefined)).toContain(true);
	});

	it.each(challengeCases)(
		'gives spec/vectors/authorization.json’s 403 when $missing are missing',
		async (entry) => {
			expect(entry.resource).toBe(RESOURCE);
			const { base } = await gateway(() => credentials({ scopes: [] }), {
				auth: qualifiedAuth(entry.scopeQualifier),
			});
			const sent = await post(`${base}/rpc`, rpc('todo-purge'));
			expect(sent.status).toBe(403);
			expect(sent.headers.get('www-authenticate')).toBe(entry.header);
			expect(JSON.parse(sent.text)).toEqual(entry.body);
		}
	);

	it('answers every request as the bearer layer does after admitting the same credentials', async () => {
		const host = (await gateway(() => credentials({ scopes: ['todo:read'] }))).base;
		const bearer = await bearerServer();
		const token = await as.issue({ claims: { scope: 'todo:read' } });
		const requests: [string, unknown][] = [
			['/rpc', rpc('todo-purge')],
			['/rpc', rpc('todo-list')],
			['/batch', { commands: [{ command: 'todo-purge', input: {} }] }],
			['/stream/todo-purge', {}],
			['/message', [rpc('ping')]],
			['/rpc', '{not json'],
		];
		for (const [path, body] of requests) {
			const fromHost = shape(await post(`${host}${path}`, body));
			const fromBearer = shape(
				await post(`${bearer}${path}`, body, { Authorization: `Bearer ${token}` })
			);
			expect(fromHost, path).toEqual(fromBearer);
		}
	});

	it('answers a body over the cap with the bearer layer’s 413', async () => {
		const handler = createMcpHandler({ ...handlerOptions(), maxBodyBytes: 64 });
		cleanups.push(async () => handler.dispose());
		const check = handler.preDispatchCheck();
		expect(check.maxBodyBytes).toBe(64);
		const req = {
			method: 'POST',
			url: '/rpc',
			headers: { 'content-type': 'application/json' },
			rawHeaders: [],
			socket: {},
		} as unknown as IncomingMessage;
		const decided = check.decide(req, 'x'.repeat(65));
		expect(decided).toMatchObject({ proceed: false, status: 413 });
		const bearer = await listen((r, s) => handler(r, s));
		const sent = await post(`${bearer}/rpc`, `{"pad":"${'x'.repeat(80)}"}`, {
			Authorization: `Bearer ${await as.issue()}`,
		});
		expect(decided.proceed === false && decided.body).toBe(sent.text);
		expect(sent.status).toBe(413);
	});

	it('spells a 403 in the host’s own scheme and names what its callers obtain', async () => {
		const { base } = await gateway(() => credentials({ scopes: [] }), {
			check: {
				challenge: new ScopeChallenge('Gateway', { realm: 'todo' }),
				scopeSource: 'a new assertion from the gateway',
			},
		});
		const sent = await post(`${base}/rpc`, rpc('todo-purge'));
		expect(sent.status).toBe(403);
		expect(sent.headers.get('www-authenticate')).toBe(
			'Gateway realm="todo", error="insufficient_scope", scope="todo:write todo:admin"'
		);
		expect(JSON.parse(sent.text)).toEqual({
			error: 'INSUFFICIENT_SCOPE',
			suggestion:
				'Obtain a new assertion from the gateway that also grants todo:write todo:admin, then retry.',
		});
	});

	it('qualifies the missing scopes in the host’s own scheme too (#3623)', async () => {
		const { base } = await gateway(() => credentials({ scopes: [] }), {
			auth: qualifiedAuth(QUALIFIER),
			check: { challenge: new ScopeChallenge('Gateway', { realm: 'todo' }) },
		});
		const sent = await post(`${base}/rpc`, rpc('todo-purge'));
		expect(sent.status).toBe(403);
		expect(sent.headers.get('www-authenticate')).toBe(
			`Gateway realm="todo", error="insufficient_scope", scope="${QUALIFIER}todo:write ${QUALIFIER}todo:admin"`
		);
	});

	it('proceeds for a method other than POST, and for a request it admitted nothing for', async () => {
		const handler = createMcpHandler(handlerOptions());
		cleanups.push(async () => handler.dispose());
		const check = handler.preDispatchCheck();
		const get = {
			method: 'GET',
			url: '/rpc',
			headers: {},
			rawHeaders: [],
			socket: {},
		} as unknown as IncomingMessage;
		expect(check.decide(get, '')).toEqual({ proceed: true });
		const post = {
			method: 'POST',
			url: '/rpc',
			headers: { 'content-type': 'application/json' },
			rawHeaders: [],
			socket: {},
		} as unknown as IncomingMessage;
		expect(check.decide(post, JSON.stringify(rpc('todo-purge')))).toEqual({ proceed: true });
	});

	it('does not throw ERR_INVALID_URL on protocol-relative req.url (#1703)', () => {
		const handler = createMcpHandler(handlerOptions());
		cleanups.push(async () => handler.dispose());
		const check = handler.preDispatchCheck();
		for (const badUrl of ['//[/mcp', '//:bad/mcp', '//evil.com/mcp']) {
			const req = {
				method: 'POST',
				url: badUrl,
				headers: { 'content-type': 'application/json' },
				rawHeaders: [],
				socket: {},
			} as unknown as IncomingMessage;
			expect(() => handler.admit(req, credentials())).not.toThrow();
			expect(check.decide(req, JSON.stringify(rpc('todo-purge')))).toEqual({ proceed: true });
		}
		const withToken = {
			method: 'POST',
			url: '//[/mcp?access_token=secret',
			headers: { 'content-type': 'application/json' },
			rawHeaders: [],
			socket: {},
		} as unknown as IncomingMessage;
		expect(() => handler.admit(withToken, credentials())).toThrow(/carries a bearer token/);

		// Oversized bodies still return 413 even when req.url is protocol-relative.
		const capped = createMcpHandler({ ...handlerOptions(), maxBodyBytes: 16 });
		cleanups.push(async () => capped.dispose());
		const cappedCheck = capped.preDispatchCheck();
		const oversized = {
			method: 'POST',
			url: '//[/mcp',
			headers: { 'content-type': 'application/json' },
			rawHeaders: [],
			socket: {},
		} as unknown as IncomingMessage;
		expect(cappedCheck.decide(oversized, 'x'.repeat(32))).toMatchObject({
			proceed: false,
			status: 413,
		});

		// A custom verifier with invalid clockSkewS (e.g. NaN) is refused at construction (#1701).
		expect(() =>
			createMcpHandler({
				...handlerOptions({
					verifier: {
						rules: {
							resource: RESOURCE,
							clockSkewS: Number.NaN,
							maxTokenLifetimeS: 3600,
							scopePrefix: undefined,
							scopeLimit: 64,
							requireBoundTokens: false,
						},
						verify: async () => ({ ok: false, rule: 'signature' }),
					},
				}),
			})
		).toThrow(/clockSkewS/);
	});
});

describe('#2779: M6, a request’s scope view is decided once, when first asked', () => {
	function countingResolver() {
		const asked: string[] = [];
		const resolver = {
			resolve: () => 'allowed' as const,
			visible: (command: string) => {
				asked.push(command);
				return true;
			},
		};
		return { asked, resolver };
	}

	it('asks once, on settle() or the first question, and never again', () => {
		const { asked, resolver } = countingResolver();
		const view = createScopeAuthority({
			requiredScopes: [],
			resolver,
			filterToolsByScope: true,
			commands,
			toolStrategy: 'individual',
			groupByFn: undefined,
			resource: {} as ProtectedResource,
		}).view(credentials());
		expect(view.decideRequest()).toBe('proceed');
		expect(asked).toEqual([]);
		view.settle();
		const once = asked.length;
		expect(once).toBe(commands.length * 2);
		view.settle();
		expect([view.known('todo-list'), view.shown('todo-purge')]).toEqual([true, true]);
		expect(asked).toHaveLength(once);
	});

	it('never asks the resolver about commands on a request that names none', async () => {
		const { asked, resolver } = countingResolver();
		const { base } = await gateway(() => credentials(), {
			auth: { resolver, filterToolsByScope: true },
		});
		const sent = await fetch(`${base}/health`);
		expect(sent.status).toBe(200);
		expect(asked).toEqual([]);
	});

	it('reuses the view the host’s decision before dispatch made once the handler takes it', async () => {
		const { asked, resolver } = countingResolver();
		const { base, errors } = await gateway(() => credentials(), {
			auth: { resolver, filterToolsByScope: true },
		});
		const sent = await post(
			`${base}/message`,
			rpc('tools/call', { name: 'todo-list', arguments: {} })
		);
		expect(errors).toEqual([]);
		expect(sent.status).toBe(200);
		expect(sent.text).toContain('inbox');
		// `known` falls back to `visible`, so each command is asked twice, by one view alone.
		expect(asked.filter((name) => name === 'todo-list')).toHaveLength(2);
	});
});

describe('#3623: M3.3 and M5 to M7, a claim profile and a scope qualifier on the wire', () => {
	const GUID = '66666666-7777-8888-9999-aaaaaaaaaaaa';
	const qualified = (extra: Record<string, unknown> = {}) => ({
		scopeQualifier: QUALIFIER,
		scopesSupported: ['todo:read'],
		verifier: new JwtVerifier({
			rules: { resource: RESOURCE, scopeQualifier: QUALIFIER },
			issuers: [
				{
					issuer: as.issuer,
					algorithms: ['RS256'],
					keys: jwksKeySource(as.jwks()),
					profile: {
						tokenTypes: ['JWT'],
						audience: GUID,
						tokenIdClaim: 'uti',
						clientIdClaim: 'azp',
						scopeClaims: ['scp', 'roles'],
					},
				},
			],
		}),
		...extra,
	});

	it('publishes qualified scopes and verifies an Entra-shaped token with qualified scopes as bare', async () => {
		const base = await bearerServer(qualified());
		const metadata = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
		expect(((await metadata.json()) as { scopes_supported?: unknown }).scopes_supported).toEqual([
			`${QUALIFIER}todo:read`,
		]);
		const anonymous = await post(`${base}/rpc`, rpc('todo-list'));
		expect(anonymous.status).toBe(401);
		expect(anonymous.headers.get('www-authenticate')).toBe(
			`Bearer resource_metadata="${METADATA}", scope="${QUALIFIER}todo:read"`
		);
		const token = await as.issue({
			header: { typ: 'JWT' },
			claims: {
				aud: GUID,
				jti: undefined,
				client_id: undefined,
				scope: undefined,
				uti: 'u-1',
				azp: 'entra-client',
				scp: `${QUALIFIER}todo:read`,
			},
		});
		const auth = { Authorization: `Bearer ${token}` };
		seen.length = 0;
		const listed = await post(`${base}/rpc`, rpc('todo-list'), auth);
		expect(JSON.parse(listed.text).result).toMatchObject({ success: true });
		expect(seen[0]?.credentials).toMatchObject({
			clientId: 'entra-client',
			scopes: ['todo:read'],
			resource: RESOURCE,
		});
		const purged = await post(`${base}/rpc`, rpc('todo-purge'), auth);
		expect(purged.status).toBe(403);
		expect(purged.headers.get('www-authenticate')).toBe(
			`Bearer error="insufficient_scope", scope="${QUALIFIER}todo:write ${QUALIFIER}todo:admin", resource_metadata="${METADATA}"`
		);
		expect(JSON.parse(purged.text)).toEqual({
			error: 'INSUFFICIENT_SCOPE',
			suggestion: `Obtain a token for ${RESOURCE} that also grants ${QUALIFIER}todo:write ${QUALIFIER}todo:admin, then retry.`,
		});
	});

	it('qualifies INSUFFICIENT_SCOPE’s details and suggestion after routing, and tools/list’s hint', async () => {
		const { base } = await gateway(() => credentials({ scopes: ['todo:read'] }), {
			check: false,
			auth: qualified(),
		});
		const purged = JSON.parse((await post(`${base}/rpc`, rpc('todo-purge'))).text);
		expect(purged.result).toMatchObject({
			success: false,
			error: {
				code: 'INSUFFICIENT_SCOPE',
				suggestion: `Obtain a token for ${RESOURCE} that also grants ${QUALIFIER}todo:write ${QUALIFIER}todo:admin, then retry.`,
				details: { scopes: [`${QUALIFIER}todo:write`, `${QUALIFIER}todo:admin`] },
			},
		});
		const listing = await gateway(() => credentials({ scopes: [] }), {
			check: false,
			auth: qualified({ requiredScopes: ['todo:read'] }),
		});
		const hint = {
			code: 'INSUFFICIENT_SCOPE',
			scopes: [`${QUALIFIER}todo:read`],
			suggestion: `Obtain a token for ${RESOURCE} that also grants ${QUALIFIER}todo:read, then retry.`,
		};
		const legacy = JSON.parse((await post(`${listing.base}/message`, rpc('tools/list'))).text);
		expect(legacy.error.data).toMatchObject(hint);
		const modern = JSON.parse(
			(
				await post(
					`${listing.base}/mcp`,
					rpc('tools/list', {
						_meta: {
							'io.modelcontextprotocol/protocolVersion': '2026-07-28',
							'io.modelcontextprotocol/clientInfo': { name: 'host-test', version: '1' },
							'io.modelcontextprotocol/clientCapabilities': {},
						},
					}),
					{ 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/list' }
				)
			).text
		);
		expect(modern.error.data).toMatchObject(hint);
	});

	it('names tool metadata’s scopes qualified: tools/list _meta.scopes and afd-detail (#3995)', async () => {
		const held = ['todo:read', 'todo:write', 'todo:admin'];
		const { base } = await gateway(() => credentials({ scopes: held }), {
			check: false,
			auth: qualified(),
		});
		const qualifiedScopes = [`${QUALIFIER}todo:write`, `${QUALIFIER}todo:admin`];
		const listed = JSON.parse((await post(`${base}/message`, rpc('tools/list'))).text);
		const purge = listed.result.tools.find((tool: { name: string }) => tool.name === 'todo-purge');
		expect(purge._meta.scopes).toEqual(qualifiedScopes);
		const detail = JSON.parse(
			(
				await post(
					`${base}/message`,
					rpc('tools/call', { name: 'afd-detail', arguments: { command: 'todo-purge' } })
				)
			).text
		);
		const entries = JSON.parse(detail.result.content[0].text).data;
		expect(entries[0].scopes).toEqual(qualifiedScopes);
		// The decision reads the declaration bare: the bare grant runs the call.
		const purged = JSON.parse((await post(`${base}/rpc`, rpc('todo-purge'))).text);
		expect(purged.result).toMatchObject({ success: true });
	});

	it('leaves tool metadata’s scopes bare without a qualifier', async () => {
		const { base } = await gateway(() => credentials({ scopes: ['todo:read'] }), {
			check: false,
		});
		const listed = JSON.parse((await post(`${base}/message`, rpc('tools/list'))).text);
		const purge = listed.result.tools.find((tool: { name: string }) => tool.name === 'todo-purge');
		expect(purge._meta.scopes).toEqual(['todo:write', 'todo:admin']);
	});

	it('refuses an auth.scopeQualifier it is given that M3.3 does not allow, naming it', () => {
		for (const scopeQualifier of [null, '', 'has space/', 42]) {
			expect(
				() => createMcpHandler(handlerOptions(qualified({ scopeQualifier }))),
				String(scopeQualifier)
			).toThrow(/scopeQualifier .* must be 1 to 255 OAuth scope token characters/);
		}
	});

	it('takes the verifier’s qualifier by default and refuses one that disagrees with it', async () => {
		const base = await bearerServer({ ...qualified(), scopeQualifier: undefined });
		const metadata = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
		expect(((await metadata.json()) as { scopes_supported?: unknown }).scopes_supported).toEqual([
			`${QUALIFIER}todo:read`,
		]);
		expect(() => createMcpHandler(handlerOptions({ scopeQualifier: QUALIFIER }))).toThrow(
			/scope qualifier/
		);
		expect(() =>
			createMcpHandler(handlerOptions(qualified({ scopeQualifier: 'https://other.example/' })))
		).toThrow(/scope qualifier/);
	});
});
