/**
 * Confirmation enforcement (`spec/confirmations.md`): elicitation through
 * MCP 2026-07-28 `input_required`, the acknowledgement fallback, and the HTTP routes.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { success } from '@lushly-dev/afd-core';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createRequestStateCodec, InMemoryTransport } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createApprovalMiddleware } from './approval.js';
import { confirmationBinding, createConfirmationGate } from './confirmation-gate.js';
import { defineCommand } from './schema.js';
import { createMcpHandler } from './server.js';
import type { McpHandlerOptions } from './server-types.js';

/**
 * `state` with one signature character changed. The last character of a base64url HMAC-SHA256
 * carries only four bits, so rewriting it can decode to the same bytes (about once in 1,024
 * runs); the character before it carries six.
 */
function tamper(state: string): string {
	const at = state.length - 2;
	return `${state.slice(0, at)}${state[at] === 'A' ? 'B' : 'A'}${state.slice(at + 1)}`;
}

const MODERN = '2026-07-28';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

function commands(calls: string[]) {
	return [
		defineCommand({
			name: 'todo-clear',
			description: 'Delete every todo',
			mutation: true,
			destructive: true,
			confirmPrompt: 'Delete every todo?',
			expose: { mcp: true },
			input: z.object({ scope: z.string().default('all') }).strict(),
			handler: async (input) => {
				calls.push(`clear:${input.scope}`);
				return success({ cleared: input.scope });
			},
		}),
		defineCommand({
			name: 'todo-list',
			description: 'List todos',
			expose: { mcp: true },
			input: z.object({}),
			handler: async () => {
				calls.push('list');
				return success([]);
			},
		}),
		defineCommand({
			name: 'todo-wipe',
			description: 'Wipe, with its own confirm field',
			mutation: true,
			confirmPrompt: 'Wipe?',
			expose: { mcp: true },
			input: z.object({ confirm: z.literal(true) }),
			handler: async () => {
				calls.push('wipe');
				return success({ wiped: true });
			},
		}),
	];
}

async function serve(options: Partial<McpHandlerOptions> = {}) {
	const calls: string[] = [];
	const handler = createMcpHandler({
		name: 'confirm-test',
		version: '1.0.0',
		commands: commands(calls),
		host: '127.0.0.1',
		toolStrategy: 'individual',
		confirmations: 'enforce',
		...options,
	});
	const server = createServer(handler);
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	cleanups.push(async () => {
		handler.dispose();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return { base, url: `${base}/mcp`, calls };
}

type Answer = 'accept' | 'decline' | 'cancel' | 'unchecked';

async function connect(url: string, answer?: Answer, prompts: string[] = []) {
	const client = new Client(
		{ name: 'confirm-client', version: '0' },
		{
			versionNegotiation: { mode: 'auto' },
			...(answer && { capabilities: { elicitation: { form: {} } } }),
		}
	);
	if (answer) {
		client.setRequestHandler('elicitation/create', async (request) => {
			prompts.push(String((request.params as { message?: string }).message));
			if (answer === 'accept') return { action: 'accept', content: { confirm: true } };
			if (answer === 'unchecked') return { action: 'accept', content: { confirm: false } };
			return { action: answer };
		});
	}
	await client.connect(new StreamableHTTPClientTransport(new URL(url)));
	cleanups.push(() => client.close());
	return client;
}

function body(result: unknown): Record<string, unknown> {
	const content = (result as { content: Array<{ text: string }> }).content;
	return JSON.parse(content[0]?.text ?? '{}');
}

function errorCode(result: unknown): unknown {
	const parsed = body(result) as {
		error?: { code?: string };
		steps?: Array<{ error?: { code?: string } }>;
		results?: Array<{ result?: { error?: { code?: string } } }>;
	};
	return (
		parsed.error?.code ?? parsed.steps?.[0]?.error?.code ?? parsed.results?.[0]?.result?.error?.code
	);
}

async function post(url: string, payload: unknown, headers: Record<string, string> = {}) {
	const response = await fetch(url, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Accept: 'application/json, text/event-stream',
			...headers,
		},
		body: JSON.stringify(payload),
	});
	const text = await response.text();
	const data = /^data: (.*)$/m.exec(text)?.[1];
	return { status: response.status, json: JSON.parse(data ?? text) as Record<string, unknown> };
}

describe('confirmation gate', () => {
	it('binds a confirmation to the commands and their input, whatever the key order', () => {
		const a = confirmationBinding([{ command: 'x', input: { a: 1, b: { c: 2, d: 3 } } }]);
		const b = confirmationBinding([{ command: 'x', input: { b: { d: 3, c: 2 }, a: 1 } }]);
		const c = confirmationBinding([{ command: 'x', input: { a: 2, b: { c: 2, d: 3 } } }]);
		expect(a).toBe(b);
		expect(a).not.toBe(c);
	});

	it('binds dates by their instant and refuses an input canonical JSON cannot encode', () => {
		// The canonical JSON of approvals (#1745): a date was once `{}`, so any two dates collided.
		const at = (iso: string) =>
			confirmationBinding([{ command: 'x', input: { at: new Date(iso) } }]);
		expect(at('2026-01-01T00:00:00.000Z')).not.toBe(at('2026-01-02T00:00:00.000Z'));
		expect(at('2026-01-01T00:00:00.000Z')).toBe(
			confirmationBinding([{ command: 'x', input: { at: '2026-01-01T00:00:00.000Z' } }])
		);
		expect(() => confirmationBinding([{ command: 'x', input: { ids: new Set([1]) } }])).toThrow(
			TypeError
		);
	});

	it('sorts astral and high-BMP keys by UTF-16 and spells numbers canonically (#3170)', () => {
		const digest = confirmationBinding([
			{
				command: 'todo-clear',
				input: { '\uFFFF': 2, '\u{1F600}': 1, z: -0.0, n: 1.0, big: 1e21 },
			},
		]);
		// Shared cross-language digest of
		// `[["todo-clear",{"big":1e+21,"n":1,"z":0,"\u{1F600}":1,"\uFFFF":2}]]`.
		expect(digest).toBe('fflAPGWnkRRLTl0rZHE0snTOjPPgKFXBp1RvN4nwqCI');
	});

	it('returns VALIDATION_ERROR instead of throwing on unencodable input (#3170)', async () => {
		const gate = createConfirmationGate('enforce', commands([]));
		const outcome = await gate.check(
			[{ command: 'todo-clear', input: { n: Number.POSITIVE_INFINITY } }],
			undefined,
			{},
			'repeat with confirm: true'
		);
		expect(outcome).toMatchObject({
			kind: 'error',
			error: {
				code: 'VALIDATION_ERROR',
				retryable: false,
				details: { commands: ['todo-clear'], reason: 'input-not-canonical' },
			},
		});
		if (outcome.kind === 'error') {
			expect(outcome.error.suggestion).toBeTruthy();
		}
	});

	it('rejects an unknown mode', () => {
		expect(() => createConfirmationGate('always' as never, [])).toThrow(/confirmations/);
	});
});

describe('confirmations over MCP', () => {
	it('advertises confirm only on gated tools that do not declare it, and only under enforce', async () => {
		const { url } = await serve();
		const tools = Object.fromEntries(
			(await (await connect(url)).listTools()).tools.map((tool) => [tool.name, tool])
		);
		const props = (name: string) =>
			(tools[name]?.inputSchema as { properties?: Record<string, unknown> } | undefined)
				?.properties;
		expect(props('todo-clear')).toHaveProperty('confirm');
		expect(props('todo-list')).not.toHaveProperty('confirm');
		expect(props('todo-wipe')?.confirm).toMatchObject({ const: true });

		const off = await serve({ confirmations: 'off' });
		const offTools = (await (await connect(off.url)).listTools()).tools;
		const clear = offTools.find((tool) => tool.name === 'todo-clear');
		expect(
			(clear?.inputSchema as { properties?: object } | undefined)?.properties
		).not.toHaveProperty('confirm');
	});

	it('runs a gated command when the user accepts the elicitation', async () => {
		const { url, calls } = await serve();
		const prompts: string[] = [];
		const client = await connect(url, 'accept', prompts);
		const result = await client.callTool({ name: 'todo-clear', arguments: { scope: 'done' } });
		expect(result.isError).toBe(false);
		expect(body(result)).toMatchObject({ success: true, data: { cleared: 'done' } });
		expect(prompts).toEqual(['Delete every todo?']);
		expect(calls).toEqual(['clear:done']);
	});

	it.each([
		['decline', 'decline'],
		['cancel', 'cancel'],
		['an unchecked box', 'unchecked'],
	] as const)('refuses with CONFIRMATION_DECLINED on %s', async (_label, answer) => {
		const { url, calls } = await serve();
		const result = await (await connect(url, answer)).callTool({
			name: 'todo-clear',
			arguments: {},
		});
		expect(result.isError).toBe(true);
		expect(body(result).error).toMatchObject({
			code: 'CONFIRMATION_DECLINED',
			retryable: false,
			details: { commands: ['todo-clear'] },
		});
		// The user chose not to proceed: no step makes the call succeed.
		expect((body(result).error as { recovery?: unknown }).recovery).toEqual({ kind: 'stop' });
		expect(calls).toEqual([]);
	});

	it('needs an acknowledgement from a client without elicitation, and strips it', async () => {
		const { url, calls } = await serve();
		const client = await connect(url);
		const refused = await client.callTool({ name: 'todo-clear', arguments: {} });
		expect(body(refused).error).toMatchObject({
			code: 'CONFIRMATION_REQUIRED',
			message: "'todo-clear' needs confirmation: Delete every todo?",
		});
		expect((body(refused).error as { suggestion: string }).suggestion).toContain('confirm: true');
		expect(calls).toEqual([]);

		// The schema is strict, so the call would fail validation if `confirm` reached it.
		const ran = await client.callTool({ name: 'todo-clear', arguments: { confirm: true } });
		expect(body(ran)).toMatchObject({ success: true, data: { cleared: 'all' } });
		const viaMeta = await client.callTool({
			name: 'todo-clear',
			arguments: {},
			_meta: { 'dev.afd/confirm': true },
		});
		expect(body(viaMeta).success).toBe(true);
		expect(calls).toEqual(['clear:all', 'clear:all']);
	});

	it('leaves a command-declared confirm field in the input', async () => {
		const { url, calls } = await serve();
		const client = await connect(url);
		const ran = await client.callTool({ name: 'todo-wipe', arguments: { confirm: true } });
		expect(body(ran)).toMatchObject({ success: true });
		expect(calls).toEqual(['wipe']);
	});

	it('does not accept an acknowledgement under require-human', async () => {
		const { url, calls } = await serve({ confirmations: 'require-human' });
		const result = await (await connect(url)).callTool({
			name: 'todo-clear',
			arguments: { confirm: true },
		});
		expect(body(result).error).toMatchObject({ code: 'CONFIRMATION_REQUIRED' });
		expect((body(result).error as { suggestion: string }).suggestion).toContain('elicitation');
		expect(calls).toEqual([]);

		const accepted = await (await connect(url, 'accept')).callTool({
			name: 'todo-clear',
			arguments: {},
		});
		expect(body(accepted).success).toBe(true);
	});

	it('does not gate anything when confirmations are off', async () => {
		const { url, calls } = await serve({ confirmations: 'off' });
		const result = await (await connect(url)).callTool({ name: 'todo-clear', arguments: {} });
		expect(body(result).success).toBe(true);
		expect(calls).toEqual(['clear:all']);
	});

	it('gates afd-call, afd-batch and afd-pipe before any step runs', async () => {
		const { url, calls } = await serve();
		const client = await connect(url);

		const call = await client.callTool({
			name: 'afd-call',
			arguments: { command: 'todo-clear', input: {} },
		});
		expect(errorCode(call)).toBe('CONFIRMATION_REQUIRED');
		const callOk = await client.callTool({
			name: 'afd-call',
			arguments: { command: 'todo-clear', input: {}, confirm: true },
		});
		expect(body(callOk).success).toBe(true);

		const batchArgs = {
			commands: [
				{ command: 'todo-list', input: {} },
				{ command: 'todo-clear', input: {} },
			],
		};
		const batch = await client.callTool({ name: 'afd-batch', arguments: batchArgs });
		expect(batch.isError).toBe(true);
		expect(errorCode(batch)).toBe('CONFIRMATION_REQUIRED');
		expect(calls).toEqual(['clear:all']);
		const batchOk = await client.callTool({
			name: 'afd-batch',
			arguments: { ...batchArgs, confirm: ['todo-clear'] },
		});
		expect(body(batchOk)).toMatchObject({ success: true });

		const pipeArgs = { steps: [{ command: 'todo-list' }, { command: 'todo-clear' }] };
		const pipe = await client.callTool({ name: 'afd-pipe', arguments: pipeArgs });
		expect(errorCode(pipe)).toBe('CONFIRMATION_REQUIRED');
		const pipeOk = await client.callTool({
			name: 'afd-pipe',
			arguments: { ...pipeArgs, confirm: ['todo-clear'] },
		});
		expect(pipeOk.isError).toBe(false);
		expect(calls).toEqual(['clear:all', 'list', 'clear:all', 'list', 'clear:all']);
	});

	it('asks once for a batch, listing every gated command', async () => {
		const { url, calls } = await serve();
		const prompts: string[] = [];
		const client = await connect(url, 'accept', prompts);
		const result = await client.callTool({
			name: 'afd-batch',
			arguments: {
				commands: [
					{ command: 'todo-clear', input: { scope: 'a' } },
					{ command: 'todo-wipe', input: { confirm: true } },
				],
			},
		});
		expect(body(result)).toMatchObject({ success: true });
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain('todo-clear: Delete every todo?');
		expect(prompts[0]).toContain('todo-wipe: Wipe?');
		expect(calls).toEqual(['clear:a', 'wipe']);
	});

	it('gates grouped tools', async () => {
		const { url, calls } = await serve({ toolStrategy: 'grouped' });
		const client = await connect(url);
		const tool = (await client.listTools()).tools.find((item) => item.name === 'todo');
		expect((tool?.inputSchema as { properties?: object } | undefined)?.properties).toHaveProperty(
			'confirm'
		);
		const refused = await client.callTool({
			name: 'todo',
			arguments: { action: 'clear', params: {} },
		});
		expect(errorCode(refused)).toBe('CONFIRMATION_REQUIRED');
		const ran = await client.callTool({
			name: 'todo',
			arguments: { action: 'clear', params: {}, confirm: true },
		});
		expect(body(ran).success).toBe(true);
		expect(calls).toEqual(['clear:all']);
	});

	it('does not reuse a confirmation for other input, or a tampered requestState', async () => {
		const { url, calls } = await serve();
		const envelope = {
			'io.modelcontextprotocol/protocolVersion': MODERN,
			'io.modelcontextprotocol/clientCapabilities': { elicitation: {} },
			'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '0' },
		};
		const headers = {
			'MCP-Protocol-Version': MODERN,
			'Mcp-Method': 'tools/call',
			'Mcp-Name': 'todo-clear',
		};
		const call = (id: number, args: object, extra: object = {}) =>
			post(
				url,
				{
					jsonrpc: '2.0',
					id,
					method: 'tools/call',
					params: { name: 'todo-clear', arguments: args, _meta: envelope, ...extra },
				},
				headers
			);
		const first = await call(1, { scope: 'a' });
		const asked = first.json.result as { resultType: string; requestState: string };
		expect(asked.resultType).toBe('input_required');
		const accepted = { confirm: { action: 'accept', content: { confirm: true } } };

		// Same state and answer, different input: asked again, nothing runs.
		const other = await call(
			2,
			{ scope: 'b' },
			{
				inputResponses: accepted,
				requestState: asked.requestState,
			}
		);
		expect((other.json.result as { resultType: string }).resultType).toBe('input_required');
		const tampered = await call(
			3,
			{ scope: 'a' },
			{
				inputResponses: accepted,
				requestState: tamper(asked.requestState),
			}
		);
		expect((tampered.json.result as { resultType: string }).resultType).toBe('input_required');
		expect(calls).toEqual([]);

		const matching = await call(
			4,
			{ scope: 'a' },
			{
				inputResponses: accepted,
				requestState: asked.requestState,
			}
		);
		expect((matching.json.result as { isError: boolean }).isError).toBe(false);
		expect(calls).toEqual(['clear:a']);
	});

	it('binds a confirmation to the actor and credentials it was issued to (#532)', async () => {
		// Test-only headers: a real createContext reads identity something verified.
		const { url, calls } = await serve({
			createContext: (req) => {
				const actor = req.headers['x-test-actor'];
				const credentials = req.headers['x-test-credentials'];
				return {
					...(typeof actor === 'string' && { actor: JSON.parse(actor) }),
					...(typeof credentials === 'string' && { credentials: JSON.parse(credentials) }),
				};
			},
		});
		const envelope = {
			'io.modelcontextprotocol/protocolVersion': MODERN,
			'io.modelcontextprotocol/clientCapabilities': { elicitation: {} },
			'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '0' },
		};
		const caller = {
			actor: { kind: 'agent', id: 'todo-agent', label: 'Todo agent', onBehalfOf: 'user-1' },
			credentials: {
				issuer: 'https://auth.example.com',
				subject: 'user-1',
				clientId: 'todo-agent',
				scopes: ['todo:write'],
			},
		};
		type Caller = { actor?: object; credentials?: object };
		const call = (id: number, as: Caller, extra: object = {}) =>
			post(
				url,
				{
					jsonrpc: '2.0',
					id,
					method: 'tools/call',
					params: { name: 'todo-clear', arguments: { scope: 'a' }, _meta: envelope, ...extra },
				},
				{
					'MCP-Protocol-Version': MODERN,
					'Mcp-Method': 'tools/call',
					'Mcp-Name': 'todo-clear',
					...(as.actor && { 'X-Test-Actor': JSON.stringify(as.actor) }),
					...(as.credentials && { 'X-Test-Credentials': JSON.stringify(as.credentials) }),
				}
			);
		/** The question asked, without the `requestState`, which is fresh on every mint. */
		const question = (response: { json: Record<string, unknown> }) => {
			const { requestState, ...rest } = response.json.result as Record<string, unknown>;
			expect(typeof requestState).toBe('string');
			return rest;
		};
		const first = await call(1, caller);
		const state = (first.json.result as { requestState: string }).requestState;
		const accepted = { confirm: { action: 'accept', content: { confirm: true } } };
		const retry = { inputResponses: accepted, requestState: state };

		// A tampered state is the reference: a caller the state was not issued to gets exactly
		// the same answer, and nothing runs.
		const tampered = question(await call(2, caller, { ...retry, requestState: tamper(state) }));
		expect(tampered).toEqual(question(first));
		const others: Caller[] = [
			{ ...caller, actor: { ...caller.actor, id: 'other-agent' } },
			{ ...caller, actor: { ...caller.actor, onBehalfOf: 'user-2' } },
			{ ...caller, actor: { ...caller.actor, kind: 'human' } },
			// No actor: the server's default actor.
			{ credentials: caller.credentials },
			{ actor: caller.actor },
			{ ...caller, credentials: { ...caller.credentials, issuer: 'https://other.example.com' } },
			{ ...caller, credentials: { ...caller.credentials, subject: 'user-2' } },
			// The same person through another client is another principal.
			{ ...caller, credentials: { ...caller.credentials, clientId: 'other-agent' } },
		];
		let id = 3;
		for (const other of others) {
			expect(question(await call(id++, other, retry))).toEqual(tampered);
		}
		// A decline in another caller's state is no answer either: it is asked again.
		const declined = { confirm: { action: 'decline' } };
		expect(
			question(await call(id++, others[0] ?? {}, { ...retry, inputResponses: declined }))
		).toEqual(tampered);
		expect(calls).toEqual([]);

		// The state carries no identity in readable form.
		const readable = Buffer.from(state.slice(3, state.lastIndexOf('.')), 'base64url').toString();
		for (const name of ['todo-agent', 'user-1', 'auth.example.com']) {
			expect(readable).not.toContain(name);
		}

		// The label and the credentials' scopes are not bound: the same principal confirms.
		const same = {
			actor: { ...caller.actor, label: 'Renamed' },
			credentials: { ...caller.credentials, scopes: ['todo:read'] },
		};
		const matching = await call(id++, same, retry);
		expect((matching.json.result as { isError: boolean }).isError).toBe(false);
		expect(calls).toEqual(['clear:a']);
	});

	it('does not accept a state minted before the principal was bound', async () => {
		const key = 'confirm-test-key-0123456789abcdef-0123456789';
		const { url, calls } = await serve({ confirmationKey: key });
		// The layout before #532: the method and the SDK's client id alone.
		const old = createRequestStateCodec<unknown>({
			key,
			ttlSeconds: 600,
			bind: (ctx) => `${ctx.mcpReq.method}\0${ctx.http?.authInfo?.clientId ?? ''}`,
		});
		const asked = {
			k: 'confirm',
			b: confirmationBinding([{ command: 'todo-clear', input: { scope: 'a' } }]),
			t: Date.now() + 600_000,
		};
		const state = await old.mint({ p: [asked], a: [] }, {
			mcpReq: { method: 'tools/call' },
		} as never);
		const response = await post(
			url,
			{
				jsonrpc: '2.0',
				id: 1,
				method: 'tools/call',
				params: {
					name: 'todo-clear',
					arguments: { scope: 'a' },
					_meta: {
						'io.modelcontextprotocol/protocolVersion': MODERN,
						'io.modelcontextprotocol/clientCapabilities': { elicitation: {} },
						'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '0' },
					},
					inputResponses: { confirm: { action: 'accept', content: { confirm: true } } },
					requestState: state,
				},
			},
			{ 'MCP-Protocol-Version': MODERN, 'Mcp-Method': 'tools/call', 'Mcp-Name': 'todo-clear' }
		);
		expect((response.json.result as { resultType: string }).resultType).toBe('input_required');
		expect(calls).toEqual([]);
	});

	it('fails closed when the context carries credentials it cannot bind', async () => {
		const complete = {
			issuer: 'https://auth.example.com',
			subject: 'user-1',
			clientId: 'todo-agent',
		};
		// Test-only header: a real createContext reads identity something verified.
		const { url, calls } = await serve({
			createContext: (req) => {
				const credentials = req.headers['x-test-credentials'];
				return typeof credentials === 'string' ? { credentials: JSON.parse(credentials) } : {};
			},
		});
		const call = (id: number, credentials: object, extra: object = {}) =>
			post(
				url,
				{
					jsonrpc: '2.0',
					id,
					method: 'tools/call',
					params: {
						name: 'todo-clear',
						arguments: { scope: 'a' },
						_meta: {
							'io.modelcontextprotocol/protocolVersion': MODERN,
							'io.modelcontextprotocol/clientCapabilities': { elicitation: {} },
							'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '0' },
						},
						...extra,
					},
				},
				{
					'MCP-Protocol-Version': MODERN,
					'Mcp-Method': 'tools/call',
					'Mcp-Name': 'todo-clear',
					'X-Test-Credentials': JSON.stringify(credentials),
				}
			);
		const issued = await call(1, complete);
		const state = (issued.json.result as { requestState: string }).requestState;
		const retry = {
			inputResponses: { confirm: { action: 'accept', content: { confirm: true } } },
			requestState: state,
		};
		let id = 2;
		for (const field of ['issuer', 'subject', 'clientId'] as const) {
			const { [field]: _left, ...missing } = complete;
			for (const incomplete of [missing, { ...complete, [field]: '' }]) {
				// No state is minted for them, and none is taken from them, not even one issued
				// to a complete caller: an internal error that names no one.
				// A retry from a client that cannot elicit reads the state but never mints one.
				const cannotElicit = {
					...retry,
					_meta: {
						'io.modelcontextprotocol/protocolVersion': MODERN,
						'io.modelcontextprotocol/clientCapabilities': {},
						'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '0' },
					},
				};
				for (const response of [
					await call(id++, incomplete),
					await call(id++, incomplete, retry),
					await call(id++, incomplete, cannotElicit),
				]) {
					expect(response.json.error).toMatchObject({ message: 'Internal error' });
					const text = JSON.stringify(response.json);
					expect(text).not.toContain('user-1');
					expect(text).not.toContain('todo-agent');
				}
			}
		}
		expect(calls).toEqual([]);
	});

	it('elicits on a 2025-era stdio connection through the SDK shim', async () => {
		const calls: string[] = [];
		const { serveModernStdio } = await import('./mcp-modern.js');
		const { createToolRouter } = await import('./tool-router.js');
		const { createExecutionEngine } = await import('./execution.js');
		const { getToolsList } = await import('./tools.js');
		const list = commands(calls);
		const engine = createExecutionEngine({
			commandMap: new Map(list.map((command) => [command.name, command])),
			middleware: [],
			devMode: false,
		});
		const gate = createConfirmationGate('enforce', list);
		const routeToolCall = createToolRouter({
			executeCommand: engine.executeCommand,
			executeBatch: engine.executeBatch,
			executePipeline: engine.executePipeline,
			commands: list,
			toolStrategy: 'individual',
			devMode: false,
			confirmations: gate,
		});
		const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
		const handle = serveModernStdio(
			{
				name: 'stdio-confirm',
				version: '1.0.0',
				instructions: '',
				getToolsList: () => getToolsList(list, 'individual', undefined, undefined, {}),
				routeToolCall,
				devMode: false,
			},
			undefined,
			serverSide
		);
		const prompts: string[] = [];
		const client = new Client(
			{ name: 'legacy', version: '0' },
			{ capabilities: { elicitation: { form: {} } } }
		);
		client.setRequestHandler('elicitation/create', async (request) => {
			prompts.push(String((request.params as { message?: string }).message));
			return { action: 'accept', content: { confirm: true } };
		});
		await client.connect(clientSide);
		cleanups.push(async () => {
			await client.close();
			await handle.close();
		});
		const result = await client.callTool({ name: 'todo-clear', arguments: {} });
		expect(body(result)).toMatchObject({ success: true });
		expect(prompts).toEqual(['Delete every todo?']);
		expect(calls).toEqual(['clear:all']);
	});
});

describe('confirmations on the HTTP routes', () => {
	it('gates /rpc, /batch and /stream, acknowledged by Afd-Confirm', async () => {
		const { base, calls } = await serve();
		const rpc = await post(`${base}/rpc`, {
			jsonrpc: '2.0',
			id: 1,
			method: 'todo-clear',
			params: {},
		});
		expect(rpc.json.result).toMatchObject({
			success: false,
			error: { code: 'CONFIRMATION_REQUIRED' },
		});
		expect((rpc.json.result as { error: { suggestion: string } }).error.suggestion).toContain(
			'Afd-Confirm: todo-clear'
		);
		const rpcOk = await post(
			`${base}/rpc`,
			{ jsonrpc: '2.0', id: 2, method: 'todo-clear', params: {} },
			{ 'Afd-Confirm': 'todo-clear' }
		);
		expect(rpcOk.json.result).toMatchObject({ success: true });

		const batch = await post(`${base}/batch`, { commands: [{ command: 'todo-clear', input: {} }] });
		expect(batch.json).toMatchObject({ success: false, error: { code: 'CONFIRMATION_REQUIRED' } });
		const batchOk = await post(
			`${base}/batch`,
			{ commands: [{ command: 'todo-clear', input: {} }] },
			{ 'Afd-Confirm': 'todo-list, todo-clear' }
		);
		expect(batchOk.json).toMatchObject({ success: true });

		const stream = await post(`${base}/stream/todo-clear`, {});
		expect(stream.json).toMatchObject({ type: 'error', error: { code: 'CONFIRMATION_REQUIRED' } });
		expect(calls).toEqual(['clear:all', 'clear:all']);
	});

	it('returns VALIDATION_ERROR over /rpc for a non-finite JSON number instead of HTTP 500 (#3170)', async () => {
		const { base, calls } = await serve();
		// JSON.parse('{"n":1e309}') produces Infinity; the gate must fail closed with VALIDATION_ERROR.
		const response = await fetch(`${base}/rpc`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: '{"jsonrpc":"2.0","id":1,"method":"todo-clear","params":{"n":1e309}}',
		});
		expect(response.status).toBe(200);
		const json = (await response.json()) as {
			result?: {
				success: boolean;
				error?: { code: string; suggestion?: string; details?: object };
			};
		};
		expect(json.result).toMatchObject({
			success: false,
			error: {
				code: 'VALIDATION_ERROR',
				details: { commands: ['todo-clear'], reason: 'input-not-canonical' },
			},
		});
		expect(json.result?.error?.suggestion).toContain('finite numbers');
		expect(calls).toEqual([]);
	});
});

describe('missing command input over MCP', () => {
	async function setup(
		options: Partial<McpHandlerOptions> = {},
		flag?: 'secret' | 'ungated' | 'booleans' | 'approval'
	) {
		const saved: unknown[] = [];
		const command = defineCommand({
			name: 'note-save',
			description: 'Save a note',
			expose: { mcp: true },
			mutation: true,
			secret: flag === 'secret',
			confirmPrompt: flag === 'ungated' ? undefined : 'Save this note?',
			approval: flag === 'approval' ? 'required' : 'not-required',
			elicitInput: ['title', 'priority', 'publish', 'notify', 'visibility'],
			input: z.object({
				id: z.string(),
				title: z
					.string()
					.min(2)
					.refine((value) => {
						if (value === 'throws') throw new Error('private validation message');
						return true;
					}),
				priority: z.number().int().positive(),
				...(flag === 'booleans' && {
					publish: z.boolean(),
					notify: z.boolean(),
					visibility: z.enum(['team', 'private']),
				}),
				draft: z.boolean().default(true),
			}),
			handler: async (input) => {
				saved.push(input);
				return success(input);
			},
		});
		const other = defineCommand({
			name: 'note-archive',
			description: 'Archive a note',
			expose: { mcp: true },
			input: z.object({}),
			handler: async () => {
				saved.push('archive');
				return success({});
			},
		});
		const { url } = await serve({ commands: [command, other], ...options });
		const defaultTool = options.toolStrategy === 'grouped' ? 'note' : command.name;
		let id = 0;
		const call = async (
			args: object,
			extra: object = {},
			meta: object = {},
			tool = defaultTool
		) => {
			const { json } = await post(
				url,
				{
					jsonrpc: '2.0',
					id: ++id,
					method: 'tools/call',
					params: {
						name: tool,
						arguments: args,
						...extra,
						_meta: {
							'io.modelcontextprotocol/protocolVersion': MODERN,
							'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
							'io.modelcontextprotocol/clientInfo': { name: 'notes', version: '0' },
							...meta,
						},
					},
				},
				{
					'MCP-Protocol-Version': MODERN,
					'Mcp-Method': 'tools/call',
					'Mcp-Name': tool,
					...(options.auth && { authorization: 'Bearer notes-test' }),
				}
			);
			return json.result as { requestState: string; inputRequests?: Record<string, unknown> };
		};
		return { call, saved, url };
	}

	const args = { id: 'one', priority: 3 };
	const answer = (requestState: string, content: object) => ({
		requestState,
		inputResponses: { input: { action: 'accept', content } },
	});

	it('asks only for the missing field and confirms the completed call separately', async () => {
		const { call, saved } = await setup({ confirmations: 'require-human' });
		const first = await call(args);
		expect(first.inputRequests).toMatchObject({
			input: {
				params: {
					requestedSchema: { properties: { title: { type: 'string' } }, required: ['title'] },
				},
			},
		});
		const second = await call(args, answer(first.requestState, { title: 'Plan' }));
		expect(second.inputRequests).toHaveProperty('confirm');
		expect(saved).toEqual([]);
		const result = await call(args, {
			requestState: second.requestState,
			inputResponses: { confirm: { action: 'accept', content: { confirm: true } } },
		});
		expect(body(result).success).toBe(true);
		expect(saved).toEqual([{ ...args, title: 'Plan', draft: true }]);
	});

	it('requires a fresh confirmation even if the incomplete request acknowledged the command', async () => {
		const { call, saved } = await setup();
		const partial = { id: 'one', confirm: true };
		const meta = { 'dev.afd/confirm': true };
		const { requestState } = await call(partial, {}, meta);
		const question = await call(
			partial,
			answer(requestState, { title: 'Plan', priority: 3 }),
			meta
		);
		expect(question.inputRequests).toHaveProperty('confirm');
		const refused = await call(partial, {
			requestState: question.requestState,
			inputResponses: { confirm: { action: 'decline' } },
		});
		expect(errorCode(refused)).toBe('CONFIRMATION_DECLINED');
		expect(saved).toEqual([]);
	});

	it('stops on refusal, changed input, bad state, extra fields or invalid values', async () => {
		const { call, saved } = await setup();
		const first = await call(args);
		const state = first.requestState;
		for (const action of ['decline', 'cancel']) {
			const refused = await call(args, {
				requestState: state,
				inputResponses: { input: { action } },
			});
			expect(errorCode(refused)).toBe('COMMAND_CANCELLED');
		}
		for (const content of [
			{},
			{ title: 'x' },
			{ title: 'Plan', id: 'two' },
			{ title: 'Plan', confirm: true },
		]) {
			expect(errorCode(await call(args, answer(state, content)))).toBe('VALIDATION_ERROR');
		}
		expect(errorCode(await call({ ...args, id: 'two' }, answer(state, { title: 'Plan' })))).toBe(
			'VALIDATION_ERROR'
		);
		expect(errorCode(await call(args, answer(tamper(state), { title: 'Plan' })))).toBe(
			'VALIDATION_ERROR'
		);
		expect(saved).toEqual([]);
	});

	it('rejects a changed retry even when the new arguments are complete and no confirmation is required', async () => {
		const { call, saved } = await setup({}, 'ungated');
		const { requestState } = await call(args);
		const full = { ...args, title: 'Added by retry' };
		for (const action of ['decline', 'cancel']) {
			expect(
				errorCode(await call(full, { requestState, inputResponses: { input: { action } } }))
			).toBe('COMMAND_CANCELLED');
		}
		expect(errorCode(await call(full, answer(requestState, { title: 'Other' })))).toBe(
			'VALIDATION_ERROR'
		);
		expect(errorCode(await call(full, { requestState }))).toBe('VALIDATION_ERROR');
		const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 601_000);
		try {
			expect(errorCode(await call(full, { requestState }))).toBe('VALIDATION_ERROR');
		} finally {
			clock.mockRestore();
		}
		expect(saved).toEqual([]);
	});

	it('rejects a switch to another grouped action while input is outstanding', async () => {
		const { call, saved } = await setup({ toolStrategy: 'grouped' }, 'ungated');
		const { requestState } = await call({ action: 'save', params: args });
		const changed = { action: 'archive', params: {} };
		expect(
			errorCode(
				await call(changed, { requestState, inputResponses: { input: { action: 'decline' } } })
			)
		).toBe('COMMAND_CANCELLED');
		expect(errorCode(await call(changed, answer(requestState, { title: 'Plan' })))).toBe(
			'VALIDATION_ERROR'
		);
		const retry = answer(requestState, { title: 'Plan' });
		const items = [{ command: 'note-archive', input: {} }];
		expect(body(await call({ commands: items }, retry, {}, 'afd-batch'))).toMatchObject({
			results: [],
			error: { code: 'VALIDATION_ERROR' },
		});
		expect(body(await call({ steps: items }, retry, {}, 'afd-pipe'))).toMatchObject({
			steps: [{ status: 'failure', error: { code: 'VALIDATION_ERROR' } }],
		});
		expect(saved).toEqual([]);
	});

	it('keeps throwing validators inside the validation error boundary on both probes', async () => {
		const { call, saved } = await setup();
		const { requestState } = await call(args);
		for (const result of [
			await call({ id: 'one', title: 'throws' }),
			await call(args, answer(requestState, { title: 'throws' })),
		]) {
			expect(errorCode(result)).toBe('VALIDATION_ERROR');
			expect(JSON.stringify(result)).not.toContain('private validation message');
		}
		expect(saved).toEqual([]);
	});

	it('requires individual choices for boolean data instead of a single yes to all fields', async () => {
		const { call, saved } = await setup({}, 'booleans');
		const full = { ...args, title: 'Plan' };
		const question = await call(full);
		expect(question.inputRequests).toMatchObject({
			input: {
				params: {
					requestedSchema: {
						properties: {
							publish: { type: 'string', enum: ['true', 'false'] },
							notify: { type: 'string', enum: ['true', 'false'] },
							visibility: { type: 'string', enum: ['team', 'private'] },
						},
					},
				},
			},
		});
		const confirmation = await call(
			full,
			answer(question.requestState, { publish: 'false', notify: 'true', visibility: 'team' })
		);
		await call(full, {
			requestState: confirmation.requestState,
			inputResponses: { confirm: { action: 'accept', content: { confirm: true } } },
		});
		expect(saved).toMatchObject([{ publish: false, notify: true, visibility: 'team' }]);
	});

	it('checks the completed input against scopes before asking for confirmation', async () => {
		const resource = 'https://notes.example.com/mcp';
		const { call, saved } = await setup({
			auth: {
				resource,
				authorizationServers: ['https://auth.example.com'],
				verifier: {
					async verify() {
						return {
							ok: true,
							credentials: {
								issuer: 'https://auth.example.com',
								subject: 'reader',
								clientId: 'notes',
								scopes: [],
								resource,
								issuedAt: 1_700_000_000,
								expiresAt: 4_000_000_000,
							},
						};
					},
				},
				resolver: {
					visible: () => true,
					resolve: (_command, input) =>
						(input as { title?: string })?.title === 'Private'
							? { missing: ['notes:private'] }
							: 'allowed',
				},
			},
		});
		const { requestState } = await call(args);
		expect(errorCode(await call(args, answer(requestState, { title: 'Private' })))).toBe(
			'INSUFFICIENT_SCOPE'
		);
		expect(saved).toEqual([]);
	});

	it('keeps approval separate after collecting and confirming input', async () => {
		const { call, saved } = await setup(
			{
				middleware: [
					createApprovalMiddleware({
						secret: 'test-approval-secret-0123456789abcdef',
						relay: 'mcp-elicitation',
					}),
				],
			},
			'approval'
		);
		const first = await call(args);
		const second = await call(args, answer(first.requestState, { title: 'Plan' }));
		const third = await call(args, {
			requestState: second.requestState,
			inputResponses: { confirm: { action: 'accept', content: { confirm: true } } },
		});
		expect(third.inputRequests).toHaveProperty('approval');
		const refused = await call(args, {
			requestState: third.requestState,
			inputResponses: { approval: { action: 'decline' } },
		});
		expect(body(refused)).toMatchObject({
			error: { code: 'APPROVAL_REQUIRED', details: { reason: 'declined' } },
		});
		expect(saved).toEqual([]);
	});

	it('leaves secrets, other validation errors and clients without forms on the original path', async () => {
		const { call, url } = await setup();
		expect((await call({ id: 'one', priority: -1 })).inputRequests).toHaveProperty('confirm');
		expect((await call({})).inputRequests).toHaveProperty('confirm');
		expect((await (await setup({}, 'secret')).call(args)).inputRequests).toHaveProperty('confirm');
		const client = await connect(url);
		expect(errorCode(await client.callTool({ name: 'note-save', arguments: args }))).toBe(
			'CONFIRMATION_REQUIRED'
		);
	});
});
