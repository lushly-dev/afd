/**
 * `McpClientConfig.authProvider` and `fetch`, and `stream()`'s `meta` and `confirm` (#1749): a
 * token the client asks for on every request, a 401 that refreshes and retries once, and the
 * `/stream` POST carrying `_meta`, `Afd-Confirm` and the provider's token.
 */

import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { StreamChunk } from '@lushly-dev/afd-core';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import { McpClient } from './client.js';
import type { DirectRegistry } from './direct-types.js';
import type { McpAuthProvider } from './types.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

function sdkServer() {
	const server = new Server(
		{ name: 'auth-server', version: '1.0.0' },
		{ capabilities: { tools: {} } }
	);
	server.setRequestHandler('tools/list', async () => ({
		tools: [{ name: 'echo-run', inputSchema: { type: 'object' } }],
	}));
	server.setRequestHandler('tools/call', async () => ({
		content: [{ type: 'text', text: JSON.stringify({ success: true, data: { ok: true } }) }],
	}));
	return server;
}

interface StreamRequest {
	authorization: string | undefined;
	confirm: string | undefined;
	body: Record<string, unknown>;
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(Buffer.from(chunk));
	return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * An MCP server on `/mcp` and a `/stream/<command>` route beside it, both requiring
 * `Authorization: Bearer <accepted.token>`.
 */
async function authServer(accepted: { token: string }) {
	const handler = createMcpHandler(() => sdkServer());
	cleanups.push(() => handler.close());
	const mcp = toNodeHandler(handler);
	const authorizations: Array<string | undefined> = [];
	const streams: StreamRequest[] = [];
	const http = createServer(async (req, res) => {
		const authorization = req.headers.authorization;
		authorizations.push(authorization);
		if (authorization !== `Bearer ${accepted.token}`) {
			res.writeHead(401, 'Unauthorized', { 'WWW-Authenticate': 'Bearer' }).end();
			return;
		}
		if (req.url?.startsWith('/stream/')) {
			streams.push({
				authorization,
				confirm: req.headers['afd-confirm'] as string | undefined,
				body: await readBody(req),
			});
			res.writeHead(200, { 'Content-Type': 'text/event-stream' });
			res.end('data: {"type":"complete","data":1,"totalChunks":0,"durationMs":1}\n\n');
			return;
		}
		mcp(req, res);
	});
	await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
	cleanups.push(async () => {
		http.closeAllConnections();
		await new Promise<void>((resolve) => http.close(() => resolve()));
	});
	return {
		url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`,
		authorizations,
		streams,
	};
}

/** A provider that serves `current` and, on a 401, switches to `refreshed`. */
function rotatingProvider(initial: string, refreshed: string) {
	const state = { current: initial, tokenCalls: 0, unauthorized: 0 };
	const provider: McpAuthProvider = {
		token: async () => {
			state.tokenCalls++;
			return state.current;
		},
		onUnauthorized: async ({ response, serverUrl, fetchFn }) => {
			expect(response.status).toBe(401);
			// The MCP endpoint the token is bound to, also when `/stream/<command>` was refused.
			expect(serverUrl.pathname).toBe('/mcp');
			expect(typeof fetchFn).toBe('function');
			state.unauthorized++;
			state.current = refreshed;
		},
	};
	return { provider, state };
}

function client(url: string, extra: Partial<ConstructorParameters<typeof McpClient>[0]> = {}) {
	const created = new McpClient({ url, autoReconnect: false, timeout: 5000, ...extra });
	cleanups.push(() => created.disconnect());
	return created;
}

async function collect(stream: AsyncGenerator<StreamChunk<unknown>>) {
	const chunks: StreamChunk<unknown>[] = [];
	for await (const chunk of stream) chunks.push(chunk);
	return chunks;
}

describe('McpClientConfig.authProvider', () => {
	it('asks for the token on every request, so a refreshed token needs no new client', async () => {
		const accepted = { token: 'first' };
		const server = await authServer(accepted);
		let token = 'first';
		const mcp = client(server.url, { authProvider: { token: async () => token } });
		await mcp.connect();
		expect((await mcp.call('echo-run', {})).success).toBe(true);

		accepted.token = 'second';
		token = 'second';
		expect((await mcp.call('echo-run', {})).success).toBe(true);
		expect(server.authorizations.at(-1)).toBe('Bearer second');
	});

	it('refreshes through onUnauthorized after a 401 and retries the call once', async () => {
		const accepted = { token: 'fresh' };
		const server = await authServer(accepted);
		const { provider, state } = rotatingProvider('fresh', 'fresh');
		const mcp = client(server.url, { authProvider: provider });
		await mcp.connect();

		accepted.token = 'rotated';
		state.current = 'expired';
		provider.onUnauthorized = async () => {
			state.unauthorized++;
			state.current = 'rotated';
		};
		const result = await mcp.call('echo-run', {});
		expect(result.success).toBe(true);
		expect(state.unauthorized).toBe(1);
		expect(server.authorizations.slice(-2)).toEqual(['Bearer expired', 'Bearer rotated']);
	});

	it('fails a call with HTTP_401, not retryable, when the refreshed token is refused too', async () => {
		const accepted = { token: 'ok' };
		const server = await authServer(accepted);
		const { provider, state } = rotatingProvider('ok', 'still-wrong');
		const mcp = client(server.url, { authProvider: provider });
		await mcp.connect();

		accepted.token = 'unreachable';
		const result = await mcp.call('echo-run', {});
		expect(result.success).toBe(false);
		expect(result.error?.code).toBe('HTTP_401');
		expect(result.error?.retryable).toBe(false);
		expect(state.unauthorized).toBe(1);
	});

	it('fails with HTTP_401, not retryable, when a token-only provider is refused', async () => {
		const accepted = { token: 'ok' };
		const server = await authServer(accepted);
		const mcp = client(server.url, { authProvider: { token: async () => 'ok' } });
		await mcp.connect();

		accepted.token = 'unreachable';
		const result = await mcp.call('echo-run', {});
		expect(result.success).toBe(false);
		expect(result.error).toMatchObject({ code: 'HTTP_401', retryable: false });
	});

	it('is refused with a transport that takes only static headers', () => {
		const provider: McpAuthProvider = { token: async () => 't' };
		expect(
			() =>
				new McpClient({
					url: 'http://127.0.0.1:1/message',
					transport: 'http',
					authProvider: provider,
				})
		).toThrow(/streamable-http/);
		expect(() => new McpClient({ url: 'http://127.0.0.1:1/sse', authProvider: provider })).toThrow(
			/streamable-http/
		);
	});
});

describe('McpClientConfig.fetch', () => {
	it('carries both MCP requests and stream() POSTs', async () => {
		const accepted = { token: 'k' };
		const server = await authServer(accepted);
		const seen: string[] = [];
		const mcp = client(server.url, {
			headers: { Authorization: 'Bearer k' },
			fetch: (input, init) => {
				seen.push(new URL(input instanceof Request ? input.url : String(input)).pathname);
				return fetch(input, init);
			},
		});
		await mcp.connect();
		expect((await mcp.call('echo-run', {})).success).toBe(true);
		const chunks = await collect(mcp.stream('echo-run', {}));
		expect(chunks.at(-1)?.type).toBe('complete');
		expect(seen).toContain('/mcp');
		expect(seen).toContain('/stream/echo-run');
	});
});

describe('stream() meta, confirm and auth', () => {
	it('sends _meta in the body and the confirmations as Afd-Confirm', async () => {
		const server = await authServer({ token: 'k' });
		const mcp = client(server.url, { authProvider: { token: async () => 'k' } });
		await mcp.connect();

		const chunks = await collect(
			mcp.stream(
				'echo-run',
				{ text: 'hi' },
				{
					meta: { 'dev.example/tenant': 'acme' },
					confirm: ['echo-run', 'other-run'],
				}
			)
		);
		expect(chunks.at(-1)?.type).toBe('complete');
		expect(server.streams).toEqual([
			{
				authorization: 'Bearer k',
				confirm: 'echo-run, other-run',
				body: { text: 'hi', _meta: { 'dev.example/tenant': 'acme' } },
			},
		]);
	});

	it("sends _meta['dev.afd/context'], which /stream applies without a session (#4184)", async () => {
		const server = await authServer({ token: 'k' });
		const mcp = client(server.url, { authProvider: { token: async () => 'k' } });
		await mcp.connect();
		const chunks = await collect(
			mcp.stream('echo-run', { text: 'hi' }, { meta: { 'dev.afd/context': 'reading' } })
		);
		expect(chunks.at(-1)?.type).toBe('complete');
		expect(server.streams).toHaveLength(1);
		expect(server.streams[0]?.body).toEqual({
			text: 'hi',
			_meta: { 'dev.afd/context': 'reading' },
		});
	});

	it('sends the input alone when no meta is given', async () => {
		const server = await authServer({ token: 'k' });
		const mcp = client(server.url, { authProvider: { token: async () => 'k' } });
		await mcp.connect();
		await collect(mcp.stream('echo-run', { text: 'hi' }));
		expect(server.streams[0]?.body).toEqual({ text: 'hi' });
		expect(server.streams[0]?.confirm).toBeUndefined();
	});

	it("replaces a static Authorization header with the provider's token", async () => {
		const server = await authServer({ token: 'from-provider' });
		const mcp = client(server.url, {
			headers: { authorization: 'Bearer static' },
			authProvider: { token: async () => 'from-provider' },
		});
		await mcp.connect();
		const chunks = await collect(mcp.stream('echo-run', {}));
		expect(chunks.at(-1)?.type).toBe('complete');
		expect(server.streams[0]?.authorization).toBe('Bearer from-provider');
	});

	it('refreshes after a 401 on /stream and retries once', async () => {
		const accepted = { token: 'a' };
		const server = await authServer(accepted);
		const { provider, state } = rotatingProvider('a', 'b');
		const mcp = client(server.url, { authProvider: provider });
		await mcp.connect();

		accepted.token = 'b';
		const chunks = await collect(mcp.stream('echo-run', {}));
		expect(chunks.at(-1)?.type).toBe('complete');
		expect(state.unauthorized).toBe(1);
		expect(server.streams).toHaveLength(1);
		expect(server.streams[0]?.authorization).toBe('Bearer b');
	});

	it('ends with an error chunk when the retried stream is refused too', async () => {
		const accepted = { token: 'a' };
		const server = await authServer(accepted);
		const { provider, state } = rotatingProvider('a', 'still-wrong');
		const mcp = client(server.url, { authProvider: provider });
		await mcp.connect();

		accepted.token = 'z';
		const chunks = await collect(mcp.stream('echo-run', {}));
		const last = chunks.at(-1);
		expect(last?.type).toBe('error');
		expect(last?.type === 'error' && last.error).toMatchObject({
			code: 'HTTP_401',
			retryable: false,
			suggestion: expect.stringContaining('authProvider'),
		});
		expect(state.unauthorized).toBe(1);
		expect(server.streams).toHaveLength(0);
	});

	it('ends with an error chunk, without retrying, when onUnauthorized throws', async () => {
		const accepted = { token: 'a' };
		const server = await authServer(accepted);
		let tokenCalls = 0;
		const mcp = client(server.url, {
			authProvider: {
				token: async () => {
					tokenCalls++;
					return 'a';
				},
				onUnauthorized: async ({ response }) => {
					// Reading the body leaves nothing for the client to release.
					await response.text();
					throw new Error('refresh failed');
				},
			},
		});
		await mcp.connect();

		accepted.token = 'b';
		const before = tokenCalls;
		const chunks = await collect(mcp.stream('echo-run', {}));
		const last = chunks.at(-1);
		expect(last?.type === 'error' && last.error.message).toContain('refresh failed');
		expect(tokenCalls - before).toBe(1);
		expect(server.streams).toHaveLength(0);
	});

	it('still retries when onUnauthorized leaves the 401 body locked', async () => {
		const accepted = { token: 'a' };
		const server = await authServer(accepted);
		let token = 'a';
		const mcp = client(server.url, {
			authProvider: {
				token: async () => token,
				onUnauthorized: async ({ response }) => {
					// Holding a reader locks the body, so the client's own release of it rejects.
					response.body?.getReader();
					token = 'b';
				},
			},
		});
		await mcp.connect();

		accepted.token = 'b';
		const chunks = await collect(mcp.stream('echo-run', {}));
		expect(chunks.at(-1)?.type).toBe('complete');
		expect(server.streams[0]?.authorization).toBe('Bearer b');
	});

	it('ends with STREAM_TIMEOUT when token() or onUnauthorized never settles', async () => {
		const accepted = { token: 'a' };
		const server = await authServer(accepted);
		let hangToken = false;
		const mcp = client(server.url, {
			authProvider: {
				token: () => (hangToken ? new Promise<string>(() => {}) : Promise.resolve('a')),
				onUnauthorized: () => new Promise<void>(() => {}),
			},
		});
		await mcp.connect();

		accepted.token = 'b';
		const refresh = await collect(mcp.stream('echo-run', {}, { timeout: 100 }));
		expect(refresh.at(-1)?.type === 'error' && refresh.at(-1)).toMatchObject({
			error: { code: 'STREAM_TIMEOUT' },
		});

		hangToken = true;
		const token = await collect(mcp.stream('echo-run', {}, { timeout: 100 }));
		expect(token.at(-1)?.type === 'error' && token.at(-1)).toMatchObject({
			error: { code: 'STREAM_TIMEOUT' },
		});
		expect(server.streams).toHaveLength(0);
	});

	it('sends one Afd-Confirm when a static header of another case names one too', async () => {
		const server = await authServer({ token: 'k' });
		const mcp = client(server.url, {
			headers: { 'afd-confirm': 'stale-run' },
			authProvider: { token: async () => 'k' },
		});
		await mcp.connect();
		await collect(mcp.stream('echo-run', {}, { confirm: ['echo-run'] }));
		expect(server.streams[0]?.confirm).toBe('echo-run');
	});

	it('keeps a static Authorization header when the provider has no token', async () => {
		const server = await authServer({ token: 'static' });
		const mcp = client(server.url, {
			headers: { Authorization: 'Bearer static' },
			authProvider: { token: async () => '' },
		});
		await mcp.connect();
		const chunks = await collect(mcp.stream('echo-run', {}));
		expect(chunks.at(-1)?.type).toBe('complete');
		expect(server.streams[0]?.authorization).toBe('Bearer static');
	});
});

describe('stream() meta and confirm in process', () => {
	it('refuses them with transport: direct instead of dropping them', async () => {
		let ran = false;
		const registry: DirectRegistry = {
			async execute<T>() {
				ran = true;
				return { success: true, data: 1 as T };
			},
			listCommandNames: () => ['item-list'],
			listCommands: () => [{ name: 'item-list', description: 'List' }],
			hasCommand: (name) => name === 'item-list',
		};
		const mcp = new McpClient({ transport: 'direct', registry });
		await mcp.connect();
		cleanups.push(() => mcp.disconnect());
		for (const options of [
			{ meta: { 'dev.example/tenant': 'acme' } },
			{ confirm: ['item-list'] },
		]) {
			const chunks = await collect(mcp.stream('item-list', {}, options));
			expect(chunks).toHaveLength(1);
			expect(chunks[0]?.type === 'error' && chunks[0].error.code).toBe('INVALID_INPUT');
		}
		expect(ran).toBe(false);

		// An empty confirmation list asks for nothing, so the stream runs.
		const chunks = await collect(mcp.stream('item-list', {}, { confirm: [] }));
		expect(chunks.at(-1)?.type).toBe('complete');
		expect(ran).toBe(true);
	});
});
