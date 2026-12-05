/**
 * Context scoping over HTTP is per MCP session: one client entering a context must not change
 * another client's tool list or execution (quality review H3).
 */
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpClient } from '@lushly-dev/afd-client';
import { fixedClock, type StreamChunk, success } from '@lushly-dev/afd-core';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineCommand } from './schema.js';
import { createMcpHandler } from './server.js';
import type { McpHandlerOptions } from './server-types.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

const commands = ['edit', 'print'].map((context) =>
	defineCommand({
		name: `${context}-run`,
		description: `Run ${context}`,
		expose: { mcp: true },
		contexts: [context],
		input: z.object({}),
		handler: async () => success({ ran: context }),
	})
);

async function host(
	options: Partial<McpHandlerOptions> = {},
	observe?: (req: IncomingMessage) => void
) {
	const handler = createMcpHandler({
		name: 'sessions',
		version: '1',
		host: '127.0.0.1',
		commands,
		contexts: [{ name: 'edit' }, { name: 'print' }],
		toolStrategy: 'individual',
		...options,
	});
	const server = createServer((req, res) => {
		observe?.(req);
		return handler(req, res);
	});
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolve);
	});
	cleanups.push(async () => {
		handler.dispose();
		server.closeAllConnections();
		await new Promise<void>((resolve, reject) =>
			server.close((error) => (error ? reject(error) : resolve()))
		);
	});
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function post(url: string, path: string, body: unknown, headers: Record<string, string> = {}) {
	return fetch(`${url}${path}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...headers },
		body: JSON.stringify(body),
	});
}

/**
 * A raw HTTP MCP client that repeats the session issued by initialize (if any). A stateless
 * client skips initialize and never sends `Mcp-Session-Id`.
 */
async function session(url: string, stateful = true) {
	const init = stateful
		? await post(url, '/message', { jsonrpc: '2.0', id: 0, method: 'initialize' })
		: undefined;
	const id = init?.headers.get('mcp-session-id') ?? null;
	const headers: Record<string, string> = id ? { 'Mcp-Session-Id': id } : {};
	return {
		id,
		headers,
		async call(name: string, args: unknown = {}) {
			const response = await post(
				url,
				'/message',
				{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
				headers
			);
			const body = (await response.json()) as { result: { content: [{ text: string }] } };
			return JSON.parse(body.result.content[0].text);
		},
		async tools(): Promise<string[]> {
			const response = await post(
				url,
				'/message',
				{ jsonrpc: '2.0', id: 2, method: 'tools/list' },
				headers
			);
			const body = (await response.json()) as { result: { tools: Array<{ name: string }> } };
			return body.result.tools.map((tool) => tool.name);
		},
	};
}

describe('per-session context state over HTTP', () => {
	it('isolates two sessions on every execution path', async () => {
		const url = await host();
		const a = await session(url);
		const b = await session(url);
		expect(a.id).toMatch(/^[0-9a-f-]{36}$/);
		expect(a.id).not.toBe(b.id);

		expect((await a.call('afd-context-enter', { context: 'edit' })).success).toBe(true);
		expect(await a.tools()).not.toContain('print-run');
		expect(await b.tools()).toEqual(expect.arrayContaining(['edit-run', 'print-run']));
		expect((await a.call('afd-context-list')).data.activeContext).toBe('edit');
		expect((await b.call('afd-context-list')).data.activeContext).toBeNull();

		expect((await a.call('print-run')).error.code).toBe('COMMAND_NOT_IN_CONTEXT');
		expect((await b.call('print-run')).success).toBe(true);

		const rpc = async (headers: Record<string, string>) =>
			(
				(await (await post(url, '/rpc', { id: 1, method: 'print-run' }, headers)).json()) as {
					result: { success: boolean };
				}
			).result.success;
		expect(await rpc(a.headers)).toBe(false);
		expect(await rpc(b.headers)).toBe(true);

		const batch = async (headers: Record<string, string>) =>
			(
				(await (
					await post(url, '/batch', { commands: [{ command: 'print-run', input: {} }] }, headers)
				).json()) as { results: [{ result: { success: boolean } }] }
			).results[0].result.success;
		expect(await batch(a.headers)).toBe(false);
		expect(await batch(b.headers)).toBe(true);

		const stream = async (headers: Record<string, string>) =>
			(await post(url, '/stream/print-run', {}, headers)).text();
		expect(await stream(a.headers)).toContain('COMMAND_NOT_IN_CONTEXT');
		expect(await stream(b.headers)).toContain('"ran":"print"');

		expect(
			(await a.call('afd-pipe', { steps: [{ command: 'print-run' }] })).steps[0].error.code
		).toBe('COMMAND_NOT_IN_CONTEXT');
		expect((await b.call('afd-pipe', { steps: [{ command: 'print-run' }] })).steps[0].status).toBe(
			'success'
		);
	});

	it('makes re-entering the active context a no-op', async () => {
		const a = await session(await host());
		await a.call('afd-context-enter', { context: 'edit' });
		expect((await a.call('afd-context-enter', { context: 'edit' })).data).toEqual({
			entered: 'edit',
			previous: 'edit',
		});
		expect((await a.call('afd-context-exit')).data).toEqual({ exited: 'edit', current: null });
	});

	it('treats requests without a session as stateless', async () => {
		const url = await host();
		const stateless = await session(url, false);
		const other = await session(url);
		await other.call('afd-context-enter', { context: 'edit' });

		const entered = await stateless.call('afd-context-enter', { context: 'print' });
		expect(entered.error.code).toBe('SESSION_REQUIRED');
		expect(entered.error.suggestion).toContain('Mcp-Session-Id');
		expect((await stateless.call('afd-context-exit')).error.code).toBe('SESSION_REQUIRED');
		expect((await stateless.call('afd-context-list')).data.activeContext).toBeNull();
		expect(await stateless.tools()).toEqual(expect.arrayContaining(['edit-run', 'print-run']));
		expect((await stateless.call('print-run')).success).toBe(true);
	});

	it('rejects unknown or expired sessions with 404', async () => {
		const url = await host({ sessionIdleTimeoutMs: 1 });
		const headers = { 'Mcp-Session-Id': 'not-a-session' };
		const message = await post(
			url,
			'/message',
			{ jsonrpc: '2.0', id: 1, method: 'tools/list' },
			headers
		);
		expect(message.status).toBe(404);
		expect(await message.json()).toMatchObject({ id: null, error: { code: -32001 } });
		const notification = await post(url, '/message', { jsonrpc: '2.0', method: 'ping' }, headers);
		expect(notification.status).toBe(404);
		const batch = await post(
			url,
			'/batch',
			{ commands: [{ command: 'edit-run', input: {} }] },
			headers
		);
		expect(batch.status).toBe(404);
		expect(await batch.json()).toMatchObject({
			success: false,
			error: { code: 'HTTP_404', suggestion: expect.stringContaining('initialize') },
		});
		expect((await fetch(`${url}/stream/edit-run`, { headers })).status).toBe(404);

		const expiring = await session(url);
		await new Promise((resolve) => setTimeout(resolve, 5));
		const expired = await post(
			url,
			'/message',
			{ jsonrpc: '2.0', id: 1, method: 'ping' },
			expiring.headers
		);
		expect(expired.status).toBe(404);
	});

	it('ignores session headers when no contexts are configured', async () => {
		const url = await host({ contexts: undefined });
		const plain = await session(url);
		expect(plain.id).toBeNull();
		const response = await post(
			url,
			'/message',
			{ jsonrpc: '2.0', id: 1, method: 'tools/list' },
			{ 'Mcp-Session-Id': 'anything' }
		);
		expect(response.status).toBe(200);
	});

	it('isolates two real McpClient connections', async () => {
		const url = await host();
		const clients = [0, 1].map(
			() => new McpClient({ url: `${url}/message`, transport: 'http', autoReconnect: false })
		);
		cleanups.push(async () => {
			for (const client of clients) await client.disconnect();
		});
		const [a, b] = clients as [McpClient, McpClient];
		await a.connect();
		await b.connect();

		expect((await a.call('afd-context-enter', { context: 'print' })).success).toBe(true);
		expect((await a.listTools()).map((tool) => tool.name)).not.toContain('edit-run');
		expect((await b.listTools()).map((tool) => tool.name)).toContain('edit-run');
		expect((await a.call('edit-run', {})).error?.code).toBe('COMMAND_NOT_IN_CONTEXT');
		expect((await b.call('edit-run', {})).success).toBe(true);
	});
});

describe('McpClient.stream() in the client session', () => {
	/** The stream's chunk types, and its data or error code. */
	async function outcome(stream: AsyncIterable<StreamChunk>) {
		const types: string[] = [];
		const data: unknown[] = [];
		let errorCode: string | undefined;
		for await (const chunk of stream) {
			types.push(chunk.type);
			if (chunk.type === 'data') data.push(chunk.data);
			if (chunk.type === 'error') errorCode = chunk.error.code;
		}
		return { types, data, errorCode };
	}

	async function connected(url: string, transport: 'http' | 'sse') {
		const client = new McpClient({
			url: `${url}/${transport === 'sse' ? 'sse' : 'message'}`,
			transport,
			autoReconnect: false,
		});
		cleanups.push(() => client.disconnect());
		await client.connect();
		return client;
	}

	it.each(['http', 'sse'] as const)('honors the active context over %s', async (transport) => {
		const streamSessions: Array<string | undefined> = [];
		const url = await host({}, (req) => {
			if (req.url?.startsWith('/stream/')) {
				streamSessions.push(req.headers['mcp-session-id'] as string | undefined);
			}
		});
		const client = await connected(url, transport);

		expect((await client.call('afd-context-enter', { context: 'edit' })).success).toBe(true);
		// Without the session a stream runs statelessly and print-run would succeed.
		expect(await outcome(client.stream('print-run'))).toEqual({
			types: ['error'],
			data: [],
			errorCode: 'COMMAND_NOT_IN_CONTEXT',
		});
		expect(await outcome(client.stream('edit-run'))).toEqual({
			types: ['data', 'complete'],
			data: [{ ran: 'edit' }],
			errorCode: undefined,
		});
		expect(streamSessions).toHaveLength(2);
		expect(streamSessions[0]).toMatch(/^[0-9a-f-]{36}$/);
		expect(streamSessions[1]).toBe(streamSessions[0]);
	});

	it('renews an expired session and retries the stream once', async () => {
		const streamSessions: Array<string | undefined> = [];
		// A manual clock, so the session expires exactly when the test says (#336).
		const clock = fixedClock('2026-01-01T00:00:00Z');
		const url = await host({ sessionIdleTimeoutMs: 60_000, clock }, (req) => {
			if (req.url?.startsWith('/stream/')) {
				streamSessions.push(req.headers['mcp-session-id'] as string | undefined);
			}
		});
		const client = await connected(url, 'http');
		expect((await client.call('afd-context-enter', { context: 'edit' })).success).toBe(true);
		clock.advance(60_000);

		// The server answers 404 for the expired session; the new session has no active context.
		expect(await outcome(client.stream('print-run'))).toEqual({
			types: ['data', 'complete'],
			data: [{ ran: 'print' }],
			errorCode: undefined,
		});
		expect(streamSessions).toHaveLength(2);
		expect(streamSessions[0]).toMatch(/^[0-9a-f-]{36}$/);
		expect(streamSessions[1]).toMatch(/^[0-9a-f-]{36}$/);
		expect(streamSessions[1]).not.toBe(streamSessions[0]);
		expect((await client.call('afd-context-list')).data).toMatchObject({ activeContext: null });
	});
});

describe('_meta["dev.afd/context"] on the HTTP routes without a session (#4184)', () => {
	const inContext = (context: string | null | number) => ({ 'dev.afd/context': context });

	async function rpc(url: string, command: string, meta?: unknown, headers = {}) {
		const response = await post(
			url,
			'/rpc',
			{ id: 1, method: command, params: meta === undefined ? {} : { _meta: meta } },
			headers
		);
		return (
			(await response.json()) as {
				result: { success: boolean; error?: { code: string; suggestion?: string } };
			}
		).result;
	}
	async function batch(url: string, command: string, meta?: unknown, headers = {}) {
		const response = await post(
			url,
			'/batch',
			{ commands: [{ command, input: {} }], ...(meta !== undefined && { _meta: meta }) },
			headers
		);
		return (await response.json()) as {
			success: boolean;
			error?: { code: string };
			results?: [{ result: { success: boolean; error?: { code: string } } }];
		};
	}
	async function stream(url: string, command: string, meta?: unknown, headers = {}) {
		return (
			await post(url, `/stream/${command}`, meta === undefined ? {} : { _meta: meta }, headers)
		).text();
	}

	it('applies the context on /rpc, /batch and /stream', async () => {
		const url = await host();
		expect((await rpc(url, 'print-run', inContext('edit'))).error?.code).toBe(
			'COMMAND_NOT_IN_CONTEXT'
		);
		expect((await rpc(url, 'edit-run', inContext('edit'))).success).toBe(true);
		expect((await batch(url, 'print-run', inContext('edit'))).results?.[0].result.error?.code).toBe(
			'COMMAND_NOT_IN_CONTEXT'
		);
		expect((await batch(url, 'edit-run', inContext('edit'))).results?.[0].result.success).toBe(
			true
		);
		expect(await stream(url, 'print-run', inContext('edit'))).toContain('COMMAND_NOT_IN_CONTEXT');
		expect(await stream(url, 'edit-run', inContext('edit'))).toContain('"ran":"edit"');
	});

	it('scopes the context to one request', async () => {
		const url = await host();
		expect((await rpc(url, 'print-run', inContext('edit'))).success).toBe(false);
		expect((await rpc(url, 'print-run')).success).toBe(true);
	});

	it.each([['unknown'], [null], [7]])('refuses %j with CONTEXT_NOT_FOUND', async (name) => {
		const url = await host();
		const refused = await rpc(url, 'edit-run', inContext(name as string | null | number));
		expect(refused.error).toMatchObject({
			code: 'CONTEXT_NOT_FOUND',
			suggestion: 'Use one of: edit, print',
		});
		const batched = await batch(url, 'edit-run', inContext(name as string | null | number));
		expect(JSON.stringify(batched)).toContain('CONTEXT_NOT_FOUND');
		expect(await stream(url, 'edit-run', inContext(name as string | null | number))).toContain(
			'CONTEXT_NOT_FOUND'
		);
	});

	it("keeps the session's stack over _meta", async () => {
		const url = await host();
		const a = await session(url);
		await a.call('afd-context-enter', { context: 'edit' });
		expect((await rpc(url, 'print-run', inContext('print'), a.headers)).error?.code).toBe(
			'COMMAND_NOT_IN_CONTEXT'
		);
		expect(await stream(url, 'print-run', inContext('print'), a.headers)).toContain(
			'COMMAND_NOT_IN_CONTEXT'
		);
	});

	it('fails CONTEXT_NOT_FOUND before command lookup, with a BatchResult on /batch', async () => {
		const url = await host();
		expect((await rpc(url, 'no-such-command', inContext('unknown'))).error?.code).toBe(
			'CONTEXT_NOT_FOUND'
		);
		const batched = await batch(url, 'edit-run', inContext('unknown'));
		expect(batched).toMatchObject({
			success: false,
			error: { code: 'CONTEXT_NOT_FOUND', suggestion: 'Use one of: edit, print' },
		});
		expect(batched.results ?? []).toEqual([]);
	});

	it('reads the context from GET /stream?input=', async () => {
		const url = await host();
		const get = async (meta: unknown) =>
			(
				await fetch(
					`${url}/stream/print-run?input=${encodeURIComponent(JSON.stringify({ _meta: meta }))}`
				)
			).text();
		expect(await get(inContext('edit'))).toContain('COMMAND_NOT_IN_CONTEXT');
		expect(await get(inContext('print'))).toContain('"ran":"print"');
	});

	it('keeps afd-context-enter and afd-context-exit at SESSION_REQUIRED, with or without _meta', async () => {
		const url = await host();
		for (const meta of [undefined, inContext('edit')]) {
			for (const command of ['afd-context-enter', 'afd-context-exit']) {
				const response = await post(url, '/rpc', {
					id: 1,
					method: command,
					params: {
						...(command === 'afd-context-enter' && { context: 'print' }),
						...(meta && { _meta: meta }),
					},
				});
				const { result } = (await response.json()) as {
					result: { error?: { code: string; suggestion: string } };
				};
				expect(result.error?.code).toBe('SESSION_REQUIRED');
				expect(result.error?.suggestion).toContain('/rpc');
			}
		}
		// afd-context-list reports the request's context.
		const listed = await post(url, '/rpc', {
			id: 1,
			method: 'afd-context-list',
			params: { _meta: inContext('edit') },
		});
		expect(
			((await listed.json()) as { result: { data: { activeContext: string } } }).result.data
				.activeContext
		).toBe('edit');
	});

	it("keeps a session's stack on /batch, and ignores any _meta name beside a session", async () => {
		const url = await host();
		const a = await session(url);
		await a.call('afd-context-enter', { context: 'edit' });
		expect(
			(await batch(url, 'print-run', inContext('print'), a.headers)).results?.[0].result.error?.code
		).toBe('COMMAND_NOT_IN_CONTEXT');
		expect((await rpc(url, 'edit-run', inContext('unknown'), a.headers)).success).toBe(true);
		const empty = await session(url);
		expect((await rpc(url, 'print-run', inContext('edit'), empty.headers)).success).toBe(true);
	});

	it('leaves /message without a session unscoped', async () => {
		const url = await host();
		const response = await post(url, '/message', {
			jsonrpc: '2.0',
			id: 1,
			method: 'tools/call',
			params: { name: 'print-run', arguments: {}, _meta: inContext('edit') },
		});
		const body = (await response.json()) as { result: { content: [{ text: string }] } };
		expect(JSON.parse(body.result.content[0].text).success).toBe(true);
	});

	it('ignores the key on a server without contexts', async () => {
		const url = await host({ contexts: undefined });
		expect((await rpc(url, 'print-run', inContext('nothing'))).success).toBe(true);
	});
});
