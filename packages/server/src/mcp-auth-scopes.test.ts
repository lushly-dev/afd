/**
 * @fileoverview MCP authorization scopes (`spec/authorization.md`, M6): the `staticScopes` and
 * `batches` cases, the 403 before dispatch on every route that carries a body, `INSUFFICIENT_SCOPE`
 * after routing and at execution, a host resolver's two phases, filtered listings, and hidden
 * commands answered byte for byte as a twin server answers a name it does not have.
 */

import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { success } from '@lushly-dev/afd-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
	startTestAuthorizationServer,
	type TestAuthorizationServer,
} from '../test-support/authorization-server.js';
import { JwtVerifier, jwksKeySource } from './mcp-auth-jwt.js';
import type { Credentials } from './mcp-auth-rules.js';
import {
	requestDecision,
	ScopeChallenge,
	type ScopeDecision,
	type ScopeResolver,
	staticDecision,
} from './mcp-auth-scopes.js';
import { defineCommand } from './schema.js';
import { createMcpHandler } from './server.js';
import type { McpHandlerOptions } from './server-types.js';
import { SkillCatalog } from './skills.js';

const RESOURCE = 'https://mcp.test.example/mcp';
const METADATA = 'https://mcp.test.example/.well-known/oauth-protected-resource/mcp';

let as: TestAuthorizationServer;
beforeAll(async () => {
	as = await startTestAuthorizationServer({ resource: RESOURCE });
});
afterAll(() => as.close());
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

// ─── The shared cases ────────────────────────────────────────────────────────────────────────

interface Cases {
	staticScopes: {
		description: string;
		requiredScopes: string[];
		scopes: string[];
		held: string[];
		expected: 'allowed' | { missing: string[] };
	}[];
	batches: {
		description: string;
		steps: ('allowed' | 'defer' | { missing: string[] })[];
		expected: 'proceed' | { forbidden: string };
	}[];
}

const cases = JSON.parse(
	readFileSync(new URL('../../../spec/vectors/authorization.json', import.meta.url), 'utf8')
) as Cases;

describe('P3-E9: spec/vectors/authorization.json: staticScopes (M6)', () => {
	it.each(cases.staticScopes)('$description', ({ requiredScopes, scopes, held, expected }) => {
		expect(staticDecision(requiredScopes, scopes, held)).toEqual(expected);
	});
});

describe('P3-E9: spec/vectors/authorization.json: batches (M6)', () => {
	it.each(cases.batches)('$description', ({ steps, expected }) => {
		const decision = requestDecision(steps as ScopeDecision[], () => {});
		expect(
			decision === 'proceed' ? 'proceed' : { forbidden: decision.forbidden.join(' ') }
		).toEqual(expected);
	});

	it('refuses a missing step that names no valid scope, naming none, and warns', () => {
		const warnings: string[] = [];
		expect(requestDecision([{ missing: ['not a token'] }], (m) => warnings.push(m))).toEqual({
			forbidden: [],
		});
		expect(requestDecision([{ missing: [] }], (m) => warnings.push(m))).toEqual({ forbidden: [] });
		expect(warnings).toHaveLength(2);
	});
});

describe('P3-E9: M6, a host scheme challenge', () => {
	it('names the scheme and parameters, then the error and scopes', () => {
		const challenge = new ScopeChallenge('Gateway', { realm: 'todo' });
		expect(challenge.headerValue(['todo:write', 'todo:admin'])).toBe(
			'Gateway realm="todo", error="insufficient_scope", scope="todo:write todo:admin"'
		);
		expect(challenge.headerValue(['not a token'])).toBe(
			'Gateway realm="todo", error="insufficient_scope"'
		);
		expect(new ScopeChallenge('X').headerValue([])).toBe('X error="insufficient_scope"');
	});

	it('is always one valid header value', () => {
		for (const scheme of ['', 'Bearer', 'bearer', 'a b', 'a"b', 'é']) {
			expect(() => new ScopeChallenge(scheme), scheme).toThrow();
		}
		for (const params of [
			{ error: 'x' },
			{ Scope: 'x' },
			{ 'a b': 'x' },
			{ realm: 'a"b' },
			{ realm: 'a\\b' },
			{ realm: 'a\nb' },
			{ realm: 'é' },
			{ realm: 'a', REALM: 'b' },
		]) {
			expect(
				() => new ScopeChallenge('Gw', params as unknown as Record<string, string>),
				JSON.stringify(params)
			).toThrow();
		}
	});
});

// ─── A server ────────────────────────────────────────────────────────────────────────────────

const ran: string[] = [];
const todo = (name: string, scopes: string[], extra: Record<string, unknown> = {}) =>
	defineCommand({
		name,
		description: `The ${name} command`,
		expose: { mcp: true },
		scopes,
		input: z.object({ list: z.string().default('inbox'), title: z.string().optional() }),
		handler: async (input) => {
			ran.push(name);
			return success({ name, list: input.list });
		},
		...extra,
	});

function commands(options: { hidden?: boolean } = {}) {
	return [
		todo('todo-list', ['todo:read']),
		todo('todo-create', ['todo:write'], { mutation: true }),
		// The twin never had `todo-purge`, so nothing it has requires it.
		todo('todo-export', ['todo:export'], {
			requires: options.hidden === false ? ['todo-list'] : ['todo-list', 'todo-purge'],
		}),
		...(options.hidden === false
			? []
			: [
					todo('todo-purge', ['todo:admin'], {
						confirmPrompt: 'Purge every todo?',
						mutation: true,
					}),
				]),
		// The archive list by default: only the validated input names it.
		defineCommand({
			name: 'todo-archive',
			description: 'The archive',
			expose: { mcp: true },
			scopes: ['todo:read'],
			input: z.object({ list: z.string().default('archive') }),
			handler: async (input) => {
				ran.push('todo-archive');
				return success({ list: input.list });
			},
		}),
		// Picks a list name, for a later pipeline step to draw on.
		defineCommand({
			name: 'list-pick',
			description: 'Pick a list',
			expose: { mcp: true },
			input: z.object({}),
			handler: async () => success({ list: 'archive' }),
		}),
	];
}

async function serve(
	options: Partial<McpHandlerOptions> = {},
	auth: Record<string, unknown> | null = {}
) {
	ran.length = 0;
	const handler = createMcpHandler({
		name: 'scopes-test',
		version: '1',
		host: '127.0.0.1',
		commands: commands(),
		...options,
		auth:
			auth === null
				? undefined
				: ({
						resource: RESOURCE,
						authorizationServers: [as.issuer],
						scopesSupported: ['todo:read'],
						verifier: new JwtVerifier({
							rules: { resource: RESOURCE },
							issuers: [
								{ issuer: as.issuer, algorithms: ['RS256'], keys: jwksKeySource(as.jwks()) },
							],
						}),
						onRefusal: () => {},
						...auth,
					} as never),
	});
	const server = createServer((req, res) => handler(req, res));
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	cleanups.push(async () => {
		handler.dispose();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const token = (scope: string) => as.issue({ claims: { scope } });

interface Sent {
	status: number;
	headers: Headers;
	text: string;
}

async function post(
	url: string,
	body: unknown,
	bearer: string,
	headers: Record<string, string> = {}
) {
	const response = await fetch(url, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Accept: 'application/json, text/event-stream',
			Authorization: `Bearer ${bearer}`,
			...headers,
		},
		body: typeof body === 'string' ? body : JSON.stringify(body),
	});
	return { status: response.status, headers: response.headers, text: await response.text() };
}

const META = {
	'io.modelcontextprotocol/protocolVersion': '2026-07-28',
	'io.modelcontextprotocol/clientCapabilities': {},
	'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0' },
};

/** A 2026-07-28 `tools/call` on `/mcp`. */
function call(base: string, bearer: string, name: string, args: unknown = {}) {
	return post(
		`${base}/mcp`,
		{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: META } },
		bearer,
		{ 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': name }
	);
}

/** The JSON of a `/mcp` answer, plain or one SSE event. */
function json(sent: Sent): Record<string, unknown> {
	try {
		return JSON.parse(sent.text);
	} catch {
		return JSON.parse(/^data: (.*)$/m.exec(sent.text)?.[1] ?? '{}');
	}
}

/** The CommandResult a `tools/call` returned. */
function toolResult(sent: Sent): Record<string, unknown> {
	const result = json(sent).result as { content: { text: string }[] };
	return JSON.parse(result.content[0]?.text ?? '{}');
}

function expectForbidden(sent: Sent, missing: string) {
	expect(sent.status).toBe(403);
	expect(sent.headers.get('www-authenticate')).toBe(
		missing
			? `Bearer error="insufficient_scope", scope="${missing}", resource_metadata="${METADATA}"`
			: `Bearer error="insufficient_scope", resource_metadata="${METADATA}"`
	);
	expect(sent.headers.get('content-type')).toBe('application/json');
	expect(JSON.parse(sent.text)).toEqual({
		error: 'INSUFFICIENT_SCOPE',
		suggestion: missing
			? `Obtain a token for ${RESOURCE} that also grants ${missing}, then retry.`
			: `Obtain a token for ${RESOURCE} that grants the scopes this call needs, then retry.`,
	});
}

describe('P3-E9: M6, the 403 before dispatch', () => {
	it('refuses a command tool, grouped actions, afd-call, afd-batch and afd-pipe, naming every missing scope once in step order', async () => {
		const base = await serve({ toolStrategy: 'individual' }, { requiredScopes: ['todo:read'] });
		const reader = await token('todo:read');
		expectForbidden(await call(base, reader, 'todo-create'), 'todo:write');
		expectForbidden(
			await call(base, reader, 'afd-call', { command: 'todo-create', input: {} }),
			'todo:write'
		);
		expectForbidden(
			await call(base, reader, 'afd-batch', {
				commands: [
					{ command: 'todo-list' },
					{ command: 'todo-create' },
					{ command: 'todo-export' },
					{ command: 'todo-create' },
				],
			}),
			'todo:write todo:export'
		);
		expectForbidden(
			await call(base, reader, 'afd-pipe', {
				steps: [{ command: 'todo-export' }, { command: 'todo-create' }],
			}),
			'todo:export todo:write'
		);
		// The required scope comes first, then the command's.
		expectForbidden(await call(base, await token(''), 'todo-create'), 'todo:read todo:write');
		expect(ran).toEqual([]);
		const allowed = await call(base, reader, 'todo-list');
		expect(allowed.status).toBe(200);
		expect(ran).toEqual(['todo-list']);
	});

	it.each(['grouped', undefined] as const)(
		'resolves a grouped call as the router does (%s)',
		async (toolStrategy) => {
			// Under the default (individual) a group name is still routed, so its scopes still apply (#2632).
			const base = await serve(toolStrategy ? { toolStrategy } : {}, {
				requiredScopes: ['todo:read'],
			});
			const reader = await token('todo:read');
			expectForbidden(
				await call(base, reader, 'todo', { action: 'create', params: {} }),
				'todo:write'
			);
			// An action no member has runs nothing: the required scopes alone.
			const unknown = await call(base, reader, 'todo', { action: 'nothing' });
			expect(unknown.status).toBe(200);
			expect(toolResult(unknown)).toMatchObject({ error: { code: 'COMMAND_NOT_FOUND' } });
			const missingAction = await call(base, reader, 'todo', {});
			expect(toolResult(missingAction)).toMatchObject({ error: { code: 'INVALID_GROUPED_CALL' } });
		}
	);

	it('decides /rpc as afd-call, /batch as afd-batch and /stream as the command', async () => {
		const base = await serve();
		const reader = await token('todo:read');
		expectForbidden(
			await post(
				`${base}/rpc`,
				{ jsonrpc: '2.0', id: 1, method: 'todo-create', params: {} },
				reader
			),
			'todo:write'
		);
		expectForbidden(
			await post(
				`${base}/batch`,
				{
					commands: [
						{ command: 'todo-export', input: {} },
						{ command: 'todo-create', input: {} },
					],
				},
				reader
			),
			'todo:export todo:write'
		);
		expectForbidden(await post(`${base}/stream/todo-create`, {}, reader), 'todo:write');
		expect(ran).toEqual([]);
	});

	it('needs the required scopes for every other method, and refuses a JSON-RPC batch first', async () => {
		const base = await serve({}, { requiredScopes: ['todo:read'] });
		const none = await token('');
		expectForbidden(
			await post(
				`${base}/mcp`,
				{ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: META } },
				none,
				{ 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/list' }
			),
			'todo:read'
		);
		expectForbidden(
			await post(`${base}/message`, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, none),
			'todo:read'
		);
		for (const path of ['/mcp', '/message', '/rpc']) {
			const batch = await post(`${base}${path}`, [{ jsonrpc: '2.0', id: 1, method: 'ping' }], none);
			expect(batch.status, path).toBe(400);
			expect(JSON.parse(batch.text), path).toEqual({
				jsonrpc: '2.0',
				id: null,
				error: {
					code: -32600,
					message: 'JSON-RPC batches are not supported: send one message per request',
				},
			});
		}
	});

	it('passes on a body it cannot parse, answered by the route exactly as without authorization', async () => {
		const base = await serve();
		const sent = await post(`${base}/mcp`, '{not json', await token('todo:read'));
		expect(sent.status).toBe(400);
		const rpc = await post(`${base}/rpc`, '{not json', await token('todo:read'));
		expect(rpc.status).toBe(400);
		expect(JSON.parse(rpc.text)).toMatchObject({ error: { code: -32700 } });
	});
});

describe('P3-E9: M6, INSUFFICIENT_SCOPE after routing', () => {
	it('fails a call decided after routing (GET /stream) with INSUFFICIENT_SCOPE, never a handler call', async () => {
		const base = await serve();
		const response = await fetch(`${base}/stream/todo-export?input=${encodeURIComponent('{}')}`, {
			headers: { Authorization: `Bearer ${await token('todo:read')}` },
		});
		const text = await response.text();
		const chunk = JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? '{}');
		expect(chunk).toMatchObject({
			type: 'error',
			error: {
				code: 'INSUFFICIENT_SCOPE',
				retryable: false,
				details: { scopes: ['todo:export'] },
				suggestion: `Obtain a token for ${RESOURCE} that also grants todo:export, then retry.`,
			},
		});
		expect(ran).toEqual([]);
	});
});

/** A resolver deciding from a table of scopes, and from the `list` argument. */
function resolver(
	options: { hide?: string[]; defer?: string[]; asked?: string[] } = {}
): ScopeResolver {
	const needs: Record<string, string> = {
		'todo-list': 'todo:read',
		'todo-create': 'todo:write',
		'todo-export': 'todo:export',
		'todo-purge': 'todo:admin',
	};
	return {
		resolve(command, input, credentials) {
			options.asked?.push(command);
			if (options.defer?.includes(command)) return 'defer';
			const list = (input as { list?: unknown } | undefined)?.list;
			// The archive list needs more, whether it was sent or a default supplied it.
			const need = list === 'archive' ? 'todo:archive' : needs[command];
			return need && !credentials.scopes.includes(need) ? { missing: [need] } : 'allowed';
		},
		visible: (command) => !options.hide?.includes(command),
	};
}

describe('P3-E9: M6, a host resolver', () => {
	it('decides instead of the static rule, defers to the registry, and refuses an empty missing', async () => {
		const base = await serve(
			{ toolStrategy: 'individual' },
			{ resolver: { ...resolver({ defer: ['todo-export'] }), resolve: undefined } }
		).catch((error: Error) => error);
		expect(base).toBeInstanceOf(Error);
		const served = await serve(
			{ toolStrategy: 'individual' },
			{ resolver: resolver({ defer: ['todo-export'] }) }
		);
		const reader = await token('todo:read');
		expectForbidden(await call(served, reader, 'todo-create'), 'todo:write');
		// Defer lets the registry answer.
		expect((await call(served, reader, 'todo-export')).status).toBe(200);
		expect(ran).toEqual(['todo-export']);
		const empty = await serve(
			{ toolStrategy: 'individual' },
			{
				resolver: {
					resolve: (): ScopeDecision => ({ missing: [] }),
					visible: () => true,
				},
			}
		);
		expectForbidden(await call(empty, reader, 'todo-list'), '');
	});

	it('decides again at execution on the validated input: a default and a pipeline reference', async () => {
		const base = await serve({ toolStrategy: 'individual' }, { resolver: resolver() });
		const reader = await token('todo:read');
		// Sent, the archive list is refused before dispatch.
		expectForbidden(await call(base, reader, 'todo-list', { list: 'archive' }), 'todo:archive');
		// Supplied by a default, it passes before dispatch and is refused at execution.
		const defaulted = await call(base, reader, 'todo-archive', {});
		expect(defaulted.status).toBe(200);
		expect(toolResult(defaulted)).toMatchObject({
			success: false,
			error: {
				code: 'INSUFFICIENT_SCOPE',
				retryable: false,
				details: { scopes: ['todo:archive'] },
			},
		});
		// Drawn from an earlier step, the same.
		const piped = await call(base, reader, 'afd-pipe', {
			steps: [{ command: 'list-pick' }, { command: 'todo-list', input: { list: '$prev.list' } }],
		});
		expect(piped.status).toBe(200);
		expect(JSON.stringify(toolResult(piped))).toContain('INSUFFICIENT_SCOPE');
		expect(ran).toEqual([]);
		// With the scope, both run.
		const archivist = await token('todo:read todo:archive');
		expect(toolResult(await call(base, archivist, 'todo-archive', {}))).toMatchObject({
			success: true,
		});
		expect(ran).toEqual(['todo-archive']);
	});

	it('is never asked about a name that does not exist or a hidden command', async () => {
		const asked: string[] = [];
		const base = await serve(
			{ toolStrategy: 'individual' },
			{ resolver: resolver({ hide: ['todo-purge'], asked }), filterToolsByScope: true }
		);
		const admin = await token('todo:read todo:admin');
		await call(base, admin, 'todo-purge');
		await call(base, admin, 'no-such-command');
		await call(base, admin, 'afd-call', { command: 'todo-purge' });
		await call(base, admin, 'afd-batch', { commands: [{ command: 'todo-purge' }] });
		expect(asked.filter((name) => name === 'todo-purge' || name === 'no-such-command')).toEqual([]);
	});
});

describe('P3-E9: M6, listing', () => {
	async function listed(base: string, bearer: string) {
		const sent = await post(
			`${base}/mcp`,
			{ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: META } },
			bearer,
			{ 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/list' }
		);
		return json(sent).result as { tools: { name: string; _meta?: Record<string, unknown> }[] };
	}

	it('recomputes private host lists for concurrent callers, including legacy HTTP', async () => {
		let upgraded = false;
		const base = await serve(
			{
				toolStrategy: 'individual',
				toolsListTtlMs: 1234,
				createContext: async (req) => ({
					premium: upgraded || req.headers.authorization === 'Bearer premium',
				}),
				isCommandListed: (cmd, ctx) => {
					if (cmd.name === 'todo-create') throw new Error('unavailable');
					return cmd.name !== 'todo-purge' || ctx.premium === true;
				},
			},
			null
		);
		const [basic, premium] = await Promise.all([listed(base, 'basic'), listed(base, 'premium')]);
		expect(basic).toMatchObject({ cacheScope: 'private', ttlMs: 0 });
		expect(JSON.stringify(basic)).not.toMatch(/todo-purge|todo-create/);
		expect(premium.tools.map((t) => t.name)).toContain('todo-purge');
		expect(premium.tools.map((t) => t.name)).not.toContain('todo-create');
		const legacy = (plan: string) =>
			post(`${base}/message`, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, plan);
		expect((await legacy('basic')).text).not.toContain('todo-purge');
		expect((await legacy('premium')).text).toContain('todo-purge');
		upgraded = true;
		expect((await listed(base, 'basic')).tools.map((t) => t.name)).toContain('todo-purge');
	});

	it('computes discovery pages, tags, detail and suggestions as if the omitted command were absent', async () => {
		const base = await serve(
			{
				commands: [
					todo('todo-list', []),
					todo('todo-purge', [], { tags: ['admin'] }),
					todo('todo-export', [], { requires: ['todo-list', 'todo-purge'] }),
				],
				isCommandListed: (cmd) => cmd.name !== 'todo-purge',
			},
			null
		);
		const twin = await serve(
			{ commands: [todo('todo-list', []), todo('todo-export', [], { requires: ['todo-list'] })] },
			null
		);
		const page = toolResult(await call(base, 'basic', 'afd-discover', { limit: 1, offset: 1 }));
		expect(page.data).toMatchObject({
			total: 2,
			filtered: 2,
			hasMore: false,
			availableTags: [],
			commands: [{ name: 'todo-export' }],
		});
		for (const command of ['todo-purge', ['todo-export', 'todo-purge', 'todo-purg']]) {
			const detail = async (url: string) =>
				toolResult(await call(url, 'basic', 'afd-detail', { command })).data;
			expect(await detail(base)).toEqual(await detail(twin));
		}
		for (const [name, args] of [
			['afd-call', { command: 'todo-purg' }],
			['todo-purg', {}],
		] as const) {
			expect((await call(base, 'basic', name, args)).text).not.toContain('todo-purge');
		}
	});

	it('uses the server actor consistently across listings unless the request supplies one', async () => {
		const base = await serve(
			{
				actor: { kind: 'agent', id: 'default' },
				bootstrap: true,
				createContext: (req) =>
					req.headers.authorization === 'Bearer other'
						? { actor: { kind: 'agent', id: 'other' } }
						: {},
				isCommandListed: (cmd, ctx) => cmd.name !== 'todo-list' || ctx.actor?.id === 'default',
			},
			null
		);
		for (const plan of ['basic', 'other']) {
			const visible = plan === 'basic';
			expect((await listed(base, plan)).tools.some((t) => t.name === 'todo-list')).toBe(visible);
			for (const tool of ['afd-discover', 'afd-help']) {
				const data = toolResult(await call(base, plan, tool)).data as {
					commands: { name: string }[];
				};
				expect(data.commands.some((c) => c.name === 'todo-list')).toBe(visible);
			}
			expect(
				toolResult(await call(base, plan, 'afd-detail', { command: 'todo-list' })).data
			).toMatchObject([{ found: visible }]);
		}
	});

	it('omits grouped actions from lists and suggestions but still routes them', async () => {
		const base = await serve(
			{ toolStrategy: 'grouped', isCommandListed: (cmd) => cmd.name !== 'todo-purge' },
			null
		);
		expect(JSON.stringify(await listed(base, 'basic'))).not.toContain('purge');
		const failure = toolResult(await call(base, 'basic', 'todo'));
		expect(failure.error).toMatchObject({
			code: 'INVALID_GROUPED_CALL',
			suggestion: expect.stringContaining('list'),
		});
		expect(JSON.stringify(failure)).not.toContain('purge');
		await call(base, 'basic', 'todo', { action: 'purge', params: {} });
		expect(ran).toEqual(['todo-purge']);
	});

	it('omits first-class commands from both the hybrid list and help', async () => {
		const base = await serve(
			{
				bootstrap: true,
				toolStrategy: 'hybrid',
				firstClassTools: ['todo-list', 'todo-purge'],
				isCommandListed: (cmd) => cmd.name !== 'todo-purge',
			},
			null
		);
		expect((await listed(base, 'basic')).tools.map((t) => t.name)).not.toContain('todo-purge');
		const help = toolResult(await call(base, 'basic', 'afd-help'));
		expect(help.data).toMatchObject({ firstClassTools: ['todo-list'] });
		expect(JSON.stringify(help.data)).not.toContain('todo-purge');
	});

	it('intersects host and scope listings while direct, batch and pipe calls keep their access checks', async () => {
		const base = await serve(
			{ toolStrategy: 'individual', isCommandListed: (cmd) => cmd.name !== 'todo-create' },
			{ filterToolsByScope: true }
		);
		const writer = await token('todo:read todo:write');
		const reader = await token('todo:read');
		const names = (await listed(base, writer)).tools.map((t) => t.name);
		expect(names).toContain('todo-list');
		expect(names).not.toContain('todo-create');
		expect(names).not.toContain('todo-purge');
		const step = { command: 'todo-create', input: {} };
		for (const [name, args] of [
			['todo-create', {}],
			['afd-call', step],
			['afd-batch', { commands: [step] }],
			['afd-pipe', { steps: [step] }],
		] as const) {
			expectForbidden(await call(base, reader, name, args), 'todo:write');
			await call(base, writer, name, args);
		}
		expect(ran).toEqual(Array(4).fill('todo-create'));
	});

	it('lists only what the token can use, privately, with filterToolsByScope', async () => {
		const base = await serve({ toolStrategy: 'individual' }, { filterToolsByScope: true });
		const result = await listed(base, await token('todo:read todo:export'));
		const names = result.tools.map((tool) => tool.name);
		expect(names).toContain('todo-list');
		expect(names).toContain('todo-export');
		expect(names).not.toContain('todo-create');
		expect(names).not.toContain('todo-purge');
		expect(result).toMatchObject({ cacheScope: 'private' });
		const exportTool = result.tools.find((tool) => tool.name === 'todo-export');
		expect(exportTool?._meta).toMatchObject({ scopes: ['todo:export'] });
		// No suggestion names a command the caller is not shown.
		const typo = toolResult(
			await call(base, await token('todo:read todo:export'), 'afd-call', { command: 'todo-creat' })
		);
		expect(JSON.stringify(typo)).not.toContain('todo-create');
	});

	it('lists everything, publicly, without filterToolsByScope', async () => {
		const base = await serve({ toolStrategy: 'individual' });
		const result = await listed(base, await token('todo:read'));
		expect(result.tools.map((tool) => tool.name)).toContain('todo-purge');
		expect(result).toMatchObject({ cacheScope: 'public' });
	});
});

describe('P3-E9: M6, hidden commands answer as names that do not exist', () => {
	/** The same request to a server hiding `todo-purge` and to a twin that does not have it. */
	async function twins(
		strategy: McpHandlerOptions['toolStrategy'],
		extra: Partial<McpHandlerOptions> = {}
	) {
		const auth = { resolver: resolver({ hide: ['todo-purge'] }), filterToolsByScope: true };
		const options = { toolStrategy: strategy, confirmations: 'enforce' as const, ...extra };
		const hiding = await serve(options, auth);
		const twin = await serve({ ...options, commands: commands({ hidden: false }) }, auth);
		const bearer = await token('todo:read todo:admin todo:export');
		/** A response with its timings normalized. */
		const same = async (send: (base: string) => Promise<Sent>) => {
			const normalize = async (base: string) => {
				const sent = await send(base);
				return {
					status: sent.status,
					type: sent.headers.get('content-type'),
					challenge: sent.headers.get('www-authenticate'),
					// Timings, timestamps and trace ids differ between any two runs.
					body: sent.text
						.replace(/(executionTimeMs|durationMs|totalMs|averageMs)\\?":[0-9.]+/g, '$1":0')
						.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'T')
						.replace(/(traceId\\?":\\?")[0-9a-f]{32}/g, '$1trace-id')
						// UUIDs first: one whose first group is all digits also matches the rule below.
						.replace(/(batch|rpc|stream)-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, '$1-id')
						.replace(/(batch|pipeline|afd-call|trace)-\d+-[a-z0-9]+/g, '$1-id'),
				};
			};
			const [hidden, missing] = [await normalize(hiding), await normalize(twin)];

			expect(hidden).toEqual(missing);
			return hidden;
		};
		return { bearer, same };
	}

	it('on its own tool, afd-call, afd-batch, afd-pipe and afd-detail', async () => {
		const { bearer, same } = await twins('individual');
		const own = await same((base) => call(base, bearer, 'todo-purge', {}));
		expect(own.body).toContain('COMMAND_NOT_FOUND');
		await same((base) => call(base, bearer, 'afd-call', { command: 'todo-purge' }));
		await same((base) =>
			call(base, bearer, 'afd-batch', {
				commands: [{ command: 'todo-list', input: {} }, { command: 'todo-purge' }],
			})
		);
		await same((base) => call(base, bearer, 'afd-pipe', { steps: [{ command: 'todo-purge' }] }));
		const detail = await same((base) =>
			call(base, bearer, 'afd-detail', { command: 'todo-purge' })
		);
		expect(detail.body).toContain('found\\":false');
		// Its `requires` names only the commands that exist for the caller.
		const exported = await same((base) =>
			call(base, bearer, 'afd-detail', { command: 'todo-export' })
		);
		expect(exported.body).toContain('requires\\":[\\"todo-list\\"]');
		expect(exported.body).not.toContain('todo-purge');
		await same((base) =>
			post(`${base}/rpc`, { jsonrpc: '2.0', id: 1, method: 'todo-purge', params: {} }, bearer)
		);
		expect(ran).toEqual(['todo-list', 'todo-list']);
	});

	it('as a grouped action, and its `requires` names it nowhere', async () => {
		const { bearer, same } = await twins('grouped');
		await same((base) => call(base, bearer, 'todo', { action: 'purge' }));
		await same((base) => call(base, bearer, 'todo', {}));
		const list = await same((base) =>
			post(
				`${base}/mcp`,
				{ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: META } },
				bearer,
				{ 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/list' }
			)
		);
		expect(list.body).not.toContain('todo-purge');
		expect(list.body).toContain('todo-export');
	});
	it('in the lazy and hybrid strategies, on /batch, and in the bootstrap tools', async () => {
		const listTools = (base: string, bearer: string) =>
			post(
				`${base}/mcp`,
				{ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: META } },
				bearer,
				{ 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/list' }
			);
		const lazy = await twins('lazy', { bootstrap: true });
		for (const [tool, args] of [
			['afd-call', { command: 'todo-purge' }],
			['afd-detail', { command: 'todo-purge' }],
			['afd-discover', {}],
			['afd-discover', { search: 'purge' }],
			['afd-help', {}],
			['afd-docs', {}],
			['afd-docs', { command: 'todo-purge' }],
			['afd-schema', {}],
			['afd-schema', { command: 'todo-purge' }],
		] as const) {
			await lazy.same((base) => call(base, lazy.bearer, tool, args));
		}
		const lazyList = await lazy.same((base) => listTools(base, lazy.bearer));
		expect(lazyList.body).not.toContain('todo-purge');
		await lazy.same((base) =>
			post(
				`${base}/batch`,
				{ commands: [{ command: 'todo-list', input: {} }, { command: 'todo-purge' }] },
				lazy.bearer
			)
		);

		const hybrid = await twins('hybrid', {
			bootstrap: true,
			firstClassTools: ['todo-list', 'todo-export'],
		});
		await hybrid.same((base) => call(base, hybrid.bearer, 'todo-purge', {}));
		await hybrid.same((base) => call(base, hybrid.bearer, 'afd-call', { command: 'todo-purge' }));
		await hybrid.same((base) => call(base, hybrid.bearer, 'afd-help', {}));
		const hybridList = await hybrid.same((base) => listTools(base, hybrid.bearer));
		expect(hybridList.body).not.toContain('todo-purge');
		expect(ran).not.toContain('todo-purge');
	});
});

describe('P3-E9: M6, a hidden mutation on /stream', () => {
	it('answers GET and POST as a server without it, never with 405', async () => {
		const auth = { resolver: resolver({ hide: ['todo-purge'] }), filterToolsByScope: true };
		const options = { toolStrategy: 'individual' as const, confirmations: 'enforce' as const };
		const hiding = await serve(options, auth);
		const twin = await serve({ ...options, commands: commands({ hidden: false }) }, auth);
		const bearer = await token('todo:read todo:admin todo:export');
		const get = async (url: string) => {
			const response = await fetch(url, { headers: { Authorization: `Bearer ${bearer}` } });
			return {
				status: response.status,
				allow: response.headers.get('allow'),
				type: response.headers.get('content-type'),
				body: (await response.text()).replace(/(executionTimeMs|durationMs)\\?":[0-9.]+/g, '$1":0'),
			};
		};
		const hidden = await get(`${hiding}/stream/todo-purge`);
		expect(hidden).toEqual(await get(`${twin}/stream/todo-purge`));
		expect(hidden.status).not.toBe(405);
		expect(hidden.allow).toBeNull();
		expect(hidden.body).toContain('COMMAND_NOT_FOUND');
		// A shown mutation still refuses GET.
		expect((await get(`${hiding}/stream/todo-create`)).status).toBe(405);
		const posted = async (base: string) => {
			const sent = await post(`${base}/stream/todo-purge`, {}, bearer);
			return {
				status: sent.status,
				body: sent.text.replace(/(executionTimeMs|durationMs)\\?":[0-9.]+/g, '$1":0'),
			};
		};
		expect(await posted(hiding)).toEqual(await posted(twin));
		expect(ran).not.toContain('todo-purge');
	});
});

describe('P3-E9: M6, a hidden context tool is never named (spec/recovery.md, rule 2)', () => {
	/** A 2026-07-28 `tools/call` on `/mcp`, in `context`. */
	function callIn(base: string, bearer: string, name: string, args: unknown, context: string) {
		return post(
			`${base}/mcp`,
			{
				jsonrpc: '2.0',
				id: 1,
				method: 'tools/call',
				params: { name, arguments: args, _meta: { ...META, 'dev.afd/context': context } },
			},
			bearer,
			{ 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': name }
		);
	}

	async function served(hide: string[]) {
		return serve(
			{
				toolStrategy: 'individual',
				commands: [...commands(), todo('todo-review', ['todo:read'], { contexts: ['review'] })],
				contexts: [{ name: 'review' }, { name: 'planning' }],
			},
			{ resolver: resolver({ hide }), filterToolsByScope: true }
		);
	}

	it('names afd-context-list only when the caller is shown it', async () => {
		const bearer = await token('todo:read');
		const shown = toolResult(await callIn(await served([]), bearer, 'todo-review', {}, 'planning'));
		expect(shown.error).toMatchObject({
			code: 'COMMAND_NOT_IN_CONTEXT',
			recovery: { kind: 'call', command: 'afd-context-list' },
		});
		const hidden = toolResult(
			await callIn(await served(['afd-context-list']), bearer, 'todo-review', {}, 'planning')
		);
		expect(hidden.error).toEqual({
			code: 'COMMAND_NOT_IN_CONTEXT',
			message: "Command 'todo-review' is not available in context 'planning'",
			suggestion:
				"Switch to a context this command belongs to ('review'), or call it with no active context.",
		});
		const unknown = toolResult(
			await callIn(
				await served(['afd-context-list']),
				bearer,
				'afd-context-enter',
				{ context: 'nope' },
				'planning'
			)
		);
		expect(unknown.error).toEqual({
			code: 'CONTEXT_NOT_FOUND',
			message: "Context 'nope' is not configured",
			suggestion: 'Available contexts: review, planning.',
		});
	});

	// The engine refuses a batch step, not the router, so this checks the scope view reaches it.
	it('names afd-context-list in an afd-batch step only when the caller is shown it', async () => {
		const bearer = await token('todo:read');
		const batch = async (hide: string[]) => {
			const sent = await callIn(
				await served(hide),
				bearer,
				'afd-batch',
				{ commands: [{ command: 'todo-review', input: {} }] },
				'planning'
			);
			const batched = toolResult(sent) as {
				results?: { result?: { error?: Record<string, unknown> } }[];
			};
			return batched.results?.[0]?.result?.error;
		};
		expect(await batch([])).toMatchObject({
			code: 'COMMAND_NOT_IN_CONTEXT',
			recovery: { kind: 'call', command: 'afd-context-list' },
		});
		expect(await batch(['afd-context-list'])).toEqual({
			code: 'COMMAND_NOT_IN_CONTEXT',
			message: "Command 'todo-review' is not available in context 'planning'",
			suggestion:
				"Switch to a context this command belongs to ('review'), or call it with no active context.",
		});
		expect(ran).not.toContain('todo-review');
	});
});

describe('P3-E9: M6, a hidden afd-help is never named on /rpc (spec/recovery.md, "Engine errors")', () => {
	/** The error `/rpc` answers for a name the server does not have. */
	async function unknownOnRpc(hide: string[]) {
		const base = await serve(
			{ toolStrategy: 'individual', bootstrap: true },
			{ resolver: resolver({ hide }), filterToolsByScope: true }
		);
		const sent = await post(
			`${base}/rpc`,
			{ jsonrpc: '2.0', id: 1, method: 'zzzz-qqqq', params: {} },
			await token('todo:read')
		);
		expect(sent.status).toBe(200);
		return JSON.parse(sent.text);
	}

	it('points an unknown command to afd-help only when the caller is shown it', async () => {
		const error = (sent: { result?: { success?: boolean; error?: unknown } }) => {
			expect(sent.result?.success).toBe(false);
			return sent.result?.error;
		};
		expect(error(await unknownOnRpc([]))).toEqual({
			code: 'COMMAND_NOT_FOUND',
			message: "Command 'zzzz-qqqq' not found",
			suggestion: 'Use afd-help to list all commands.',
			recovery: { kind: 'call', command: 'afd-help' },
		});
		expect(error(await unknownOnRpc(['afd-help']))).toEqual({
			code: 'COMMAND_NOT_FOUND',
			message: "Command 'zzzz-qqqq' not found",
			suggestion: 'Check the command name against the available commands.',
		});
	});
});

describe('P3-E9: M6, credentials the resolver sees', () => {
	it('are the verified credentials, never the token', async () => {
		const seen: Credentials[] = [];
		const base = await serve(
			{ toolStrategy: 'individual' },
			{
				resolver: {
					resolve: (_command: string, _input: unknown, credentials: Credentials) => {
						seen.push(credentials);
						return 'allowed';
					},
					visible: () => true,
				},
			}
		);
		const bearer = await token('todo:read');
		await call(base, bearer, 'todo-list');
		expect(seen.length).toBeGreaterThan(0);
		expect(JSON.stringify(seen)).not.toContain(bearer);
		expect(seen[0]).toMatchObject({ subject: 'user-1', scopes: ['todo:read'] });
	});
});

describe('P3-E9: M6, requiredScopes on GET /sse and post-routing resources/skills (#1702)', () => {
	it('refuses GET /sse with 403 for bearer tokens, host-admitted callers, and preDispatchCheck when requiredScopes are missing', async () => {
		const base = await serve({}, { requiredScopes: ['todo:read'] });
		const none = await token('');
		const denied = await fetch(`${base}/sse`, { headers: { Authorization: `Bearer ${none}` } });
		expect(denied.status).toBe(403);
		expect(denied.headers.get('www-authenticate')).toContain('error="insufficient_scope"');
		expect(denied.headers.get('www-authenticate')).toContain('scope="todo:read"');

		// Host-admitted caller skipping preDispatchCheck() must also be refused on GET /sse.
		const handler = createMcpHandler({
			name: 'todo',
			version: '1.0.0',
			commands: commands({ hidden: false }),
			auth: {
				resource: RESOURCE,
				authorizationServers: [as.issuer],
				verifier: new JwtVerifier({
					rules: { resource: RESOURCE },
					issuers: [{ issuer: as.issuer, algorithms: ['RS256'], keys: jwksKeySource(as.jwks()) }],
				}),
				requiredScopes: ['todo:read'],
			},
		});
		const check = handler.preDispatchCheck({
			challenge: new ScopeChallenge('Gateway', { realm: 'todo' }),
		});
		let preDecision: ReturnType<typeof check.decide> | undefined;
		const server = createServer(async (req, res) => {
			handler.admit(req, {
				issuer: as.issuer,
				subject: 'user-1',
				clientId: 'gateway',
				scopes: [],
				resource: RESOURCE,
				expiresAt: Math.floor(Date.now() / 1000) + 300,
				issuedAt: Math.floor(Date.now() / 1000),
			});
			preDecision = check.decide(req, '');
			// Intentionally omit sending preDecision to verify handler() itself enforces GET /sse.
			await handler(req, res);
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		cleanups.push(async () => {
			handler.dispose();
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		});
		const hostBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const hostDenied = await fetch(`${hostBase}/sse`);
		expect(hostDenied.status).toBe(403);
		expect(hostDenied.headers.get('www-authenticate')).toContain('error="insufficient_scope"');
		expect(preDecision).toMatchObject({
			proceed: false,
			status: 403,
			headers: {
				'WWW-Authenticate': 'Gateway realm="todo", error="insufficient_scope", scope="todo:read"',
			},
		});
	});

	it('refuses resources/* and skills/* post-routing when admitted without requiredScopes', async () => {
		const skills = new SkillCatalog(
			[
				{
					path: 'triage',
					files: {
						'SKILL.md': '---\nname: triage\ndescription: Triage guide\n---\n# Triage\n',
					},
				},
			],
			{ directoryRead: true }
		);
		const handler = createMcpHandler({
			name: 'todo',
			version: '1.0.0',
			commands: commands({ hidden: false }),
			auth: {
				resource: RESOURCE,
				authorizationServers: [as.issuer],
				verifier: new JwtVerifier({
					rules: { resource: RESOURCE },
					issuers: [{ issuer: as.issuer, algorithms: ['RS256'], keys: jwksKeySource(as.jwks()) }],
				}),
				requiredScopes: ['todo:read'],
			},
			resources: [
				{
					uri: 'file:///secret.txt',
					name: 'secret',
					mimeType: 'text/plain',
					content: 'top-secret',
				},
			],
			skills,
		});
		const server = createServer(async (req, res) => {
			// Host-admitted caller with empty scopes, skipping preDispatchCheck (post-routing M6 guarantee).
			handler.admit(req, {
				issuer: as.issuer,
				subject: 'user-1',
				clientId: 'gateway',
				scopes: [],
				resource: RESOURCE,
				expiresAt: Math.floor(Date.now() / 1000) + 300,
				issuedAt: Math.floor(Date.now() / 1000),
			});
			await handler(req, res);
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		cleanups.push(async () => {
			handler.dispose();
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		});
		const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		for (const [method, params, mcpName] of [
			['resources/list', { _meta: META }, undefined],
			['resources/templates/list', { _meta: META }, undefined],
			['resources/read', { uri: 'file:///secret.txt', _meta: META }, 'file:///secret.txt'],
			['skills/list', { _meta: META }, undefined],
			['skills/get', { uri: 'skill://triage/', _meta: META }, undefined],
			['resources/directory/read', { uri: 'skill://triage/', _meta: META }, undefined],
		] as const) {
			const res = await fetch(`${base}/mcp`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Accept: 'application/json, text/event-stream',
					'MCP-Protocol-Version': '2026-07-28',
					'Mcp-Method': method,
					...(mcpName ? { 'Mcp-Name': mcpName } : {}),
				},
				body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
			});
			const body = (await res.json()) as { error?: { code?: number; data?: { code?: string } } };
			expect(body.error?.data?.code, method).toBe('INSUFFICIENT_SCOPE');
		}
	});
});

describe('#2632: a group name under individual decides from what the caller knows', () => {
	const auth = (hide: string[]) => ({ resolver: resolver({ hide }), filterToolsByScope: true });
	const listOnly = () => [todo('todo-list', ['todo:read'])];

	it('answers a group whose members are all hidden as a name that does not exist', async () => {
		const reader = await token('todo:read');
		const hidden = await serve(
			{ toolStrategy: 'individual', commands: listOnly() },
			auth(['todo-list'])
		);
		const absent = await serve(
			{ toolStrategy: 'individual', commands: [todo('note-list', ['todo:read'])] },
			auth([])
		);
		const args = { action: 'list', params: {} };
		const fromHidden = toolResult(await call(hidden, reader, 'todo', args));
		const fromAbsent = toolResult(await call(absent, reader, 'todo', args));
		expect(fromHidden).toEqual(fromAbsent);
	});

	it('lets no hidden command named like the group stop the group from routing', async () => {
		const reader = await token('todo:read');
		const shadowed = await serve(
			{
				toolStrategy: 'individual',
				commands: [...listOnly(), todo('todo', ['todo:read'], { category: 'todo' })],
			},
			auth(['todo'])
		);
		const plain = await serve({ toolStrategy: 'individual', commands: listOnly() }, auth([]));
		const args = { action: 'list', params: {} };
		const withHidden = toolResult(await call(shadowed, reader, 'todo', args));
		expect(withHidden).toMatchObject({ success: true });
		expect(withHidden.data).toEqual(toolResult(await call(plain, reader, 'todo', args)).data);
	});
});
