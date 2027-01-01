import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CommandContext, CommandResult, McpRequest } from '@lushly-dev/afd-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserMcpClient } from './browser-client.js';
import { McpClient } from './client.js';
import type { DirectRegistry } from './direct-types.js';
import { StreamableHttpTransport } from './streamable-http-transport.js';
import type { McpClientConfig } from './types.js';

function jsonResponse(body: unknown) {
	return { ok: true, status: 200, statusText: 'OK', json: async () => body };
}

interface ServerOptions {
	page?: (cursor: unknown) => unknown;
	tools?: () => unknown;
	call?: (request: McpRequest) => Promise<unknown>;
}

/** An AFD-like HTTP server made of fetch mocks. */
function mockServer(options: ServerOptions = {}) {
	const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
		if (init?.method === 'GET') return { ok: true };
		const request = JSON.parse(String(init?.body)) as McpRequest;
		if (request.method === 'initialize') {
			return jsonResponse({
				jsonrpc: '2.0',
				id: request.id,
				result: {
					protocolVersion: '2024-11-05',
					serverInfo: { name: 't', version: '1' },
					capabilities: {},
				},
			});
		}
		if (request.method === 'tools/list') {
			if (options.page) {
				return jsonResponse({
					jsonrpc: '2.0',
					id: request.id,
					result: options.page(request.params?.cursor),
				});
			}
			const tools = options.tools?.() ?? [{ name: 'item-get', inputSchema: { type: 'object' } }];
			return jsonResponse({ jsonrpc: '2.0', id: request.id, result: { tools } });
		}
		if (options.call) return options.call(request);
		return jsonResponse({
			jsonrpc: '2.0',
			id: request.id,
			result: { content: [{ type: 'text', text: '{"success":true,"data":1}' }] },
		});
	});
	vi.stubGlobal('fetch', fetchMock);
	return fetchMock;
}

function httpClient(config: Partial<McpClientConfig> = {}): McpClient {
	return new McpClient({ url: 'http://localhost/message', transport: 'http', ...config });
}

function currentTransport(client: McpClient): { disconnect(): void } {
	return (client as unknown as { transport: { disconnect(): void } }).transport;
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('tools/list pagination', () => {
	const a = { name: 'a', inputSchema: { type: 'object' } };
	const b = { name: 'b', inputSchema: { type: 'object' } };
	function page(cursor: unknown) {
		return cursor === 'second' ? { tools: [b] } : { tools: [a], nextCursor: 'second' };
	}

	it.each(['connect', 'listTools', 'refreshTools'] as const)(
		'reads both pages on %s',
		async (operation) => {
			mockServer({ page });
			const client = httpClient({ refreshToolsOnConnect: operation === 'connect' });
			await client.connect();
			if (operation !== 'connect') expect(await client[operation]()).toEqual([a, b]);
			expect(client.getTools()).toEqual([a, b]);
		}
	);

	it('keeps the previous list on a cursor cycle and stops after one request without a cursor', async () => {
		const list = vi.fn((_cursor: unknown): unknown => ({ tools: [b] }));
		mockServer({ page: list });
		const client = httpClient();
		await client.connect();
		expect(list).toHaveBeenCalledTimes(1);
		list.mockImplementation((cursor) => ({ tools: [a], nextCursor: cursor === 'x' ? 'y' : 'x' }));
		await expect(client.refreshTools()).rejects.toMatchObject({ suggestion: expect.any(String) });
		expect(list).toHaveBeenCalledTimes(4);
		expect(client.getTools()).toEqual([b]);
	});

	it('rejects a repeated cursor during the handshake', async () => {
		mockServer({ page: () => ({ tools: [a], nextCursor: 'same' }) });
		const client = httpClient();
		client.on('error', () => undefined);
		await expect(client.connect()).rejects.toMatchObject({ suggestion: expect.any(String) });
		expect(client.getTools()).toEqual([]);
	});

	it.each([{ tools: [], nextCursor: 123 }, {}])(
		'rejects a malformed second page %j',
		async (badPage) => {
			mockServer({ page: (cursor) => (cursor === undefined ? page(cursor) : badPage) });
			const client = httpClient({ refreshToolsOnConnect: false });
			await client.connect();
			await expect(client.listTools()).rejects.toMatchObject({
				name: 'ToolPaginationError',
				suggestion: expect.any(String),
			});
			expect(client.getTools()).toEqual([]);
		}
	);

	it.each([1000, 1001])('bounds a %i-page list at 1000 requests', async (pages) => {
		const list = vi.fn((cursor: unknown) => {
			const number = Number(cursor ?? 1);
			return number === pages ? { tools: [b] } : { tools: [], nextCursor: String(number + 1) };
		});
		mockServer({ page: list });
		const client = httpClient({ refreshToolsOnConnect: false });
		await client.connect();
		if (pages === 1000) await expect(client.listTools()).resolves.toEqual([b]);
		else await expect(client.listTools()).rejects.toMatchObject({ suggestion: expect.any(String) });
		expect(list).toHaveBeenCalledTimes(1000);
	});

	// The real SDK normally aggregates pages. Simulate a transport returning a cursor.
	function browserServer(onPage?: () => void) {
		const transport = StreamableHttpTransport.prototype;
		vi.spyOn(transport, 'connect').mockResolvedValue();
		vi.spyOn(transport, 'isConnected').mockReturnValue(true);
		return vi.spyOn(transport, 'send').mockImplementation(async ({ id, params }) => {
			onPage?.();
			return { jsonrpc: '2.0', id, result: page(params?.cursor) };
		});
	}

	it('reads both pages in the browser unless rawToolsList requests one', async () => {
		const send = browserServer();
		const raw = new BrowserMcpClient('http://localhost', { rawToolsList: true });
		await raw.connect();
		expect(raw.getTools()).toEqual([a]);
		expect(send).toHaveBeenCalledTimes(1);
		const client = new BrowserMcpClient('http://localhost');
		await client.connect();
		expect(client.getTools()).toEqual([a, b]);
	});

	it('stops before requesting the next page on abort', async () => {
		const controller = new AbortController();
		const send = browserServer(() => controller.abort());
		const client = new BrowserMcpClient('http://localhost');
		await expect(client.connect(controller.signal)).rejects.toThrow();
		expect(send).toHaveBeenCalledTimes(1);
		expect(client.getTools()).toEqual([]);
	});
});

describe('McpClient constructor', () => {
	it.each(['stdio', 'websocket'])(
		'refuses the unimplemented %s transport with a clear error',
		(transport) => {
			expect(
				() => new McpClient({ url: 'http://localhost/sse', transport: transport as 'sse' })
			).toThrow(`Unsupported transport '${transport}'`);
		}
	);

	it('requires a registry for the direct transport', () => {
		expect(() => new McpClient({ transport: 'direct' })).toThrow(
			"transport: 'direct' requires a registry"
		);
	});
});

describe('McpClient connect lifecycle', () => {
	it('emits connected after the tools list is loaded', async () => {
		mockServer();
		const client = httpClient();
		const toolsAtConnected: string[][] = [];
		client.on('connected', () => {
			toolsAtConnected.push(client.getTools().map((tool) => tool.name));
		});

		await client.connect();

		expect(toolsAtConnected).toEqual([['item-get']]);
	});

	it('skips tools/list with refreshToolsOnConnect: false, and fails an unknown outcome closed', async () => {
		const fetchMock = mockServer({
			tools: () => [
				{ name: 'item-get', inputSchema: { type: 'object' }, _meta: { mutation: false } },
			],
			call: async () => {
				throw new TypeError('fetch failed');
			},
		});
		const client = httpClient({ refreshToolsOnConnect: false });

		await client.connect();

		const methods = () =>
			fetchMock.mock.calls
				.map(([, init]) => (init?.body ? (JSON.parse(String(init.body)) as McpRequest).method : ''))
				.filter(Boolean);
		expect(methods()).not.toContain('tools/list');
		expect(client.getTools()).toEqual([]);
		// Without the list, even a read-only tool's lost call is OUTCOME_UNKNOWN.
		expect((await client.call('item-get', {})).error?.code).toBe('OUTCOME_UNKNOWN');
		expect((await client.refreshTools()).map((tool) => tool.name)).toEqual(['item-get']);
		expect(methods()).toContain('tools/list');
	});

	it('stays connected when the tools refresh fails', async () => {
		mockServer({
			tools: () => {
				throw new Error('tools/list exploded');
			},
		});
		const client = httpClient();
		const errors = vi.fn();
		const connected = vi.fn();
		client.on('error', errors);
		client.on('connected', connected);

		await expect(client.connect()).resolves.toMatchObject({ serverInfo: { name: 't' } });

		expect(client.isConnected()).toBe(true);
		expect(client.getTools()).toEqual([]);
		expect(connected).toHaveBeenCalledOnce();
		expect(errors).not.toHaveBeenCalled();
	});

	it('delivers an event to every handler even when one unsubscribes during delivery', async () => {
		mockServer();
		const client = httpClient();
		const calls: string[] = [];
		const unsubscribeFirst = client.on('connected', () => {
			calls.push('first');
			unsubscribeFirst();
		});
		client.on('connected', () => calls.push('second'));
		client.on('connected', () => {
			calls.push('third');
			client.on('connected', () => calls.push('added'));
		});

		await client.connect();

		expect(calls).toEqual(['first', 'second', 'third']);
	});

	it('reports one error for a failed initial connection', async () => {
		vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
		const client = httpClient();
		const errors = vi.fn();
		client.on('error', errors);

		await expect(client.connect()).rejects.toThrow('fetch failed');

		expect(errors).toHaveBeenCalledOnce();
		expect(client.getStatus().state).toBe('error');
	});
});

describe('McpClient reconnection', () => {
	it('emits a single error, without toggling state, when every reconnect attempt fails', async () => {
		vi.useFakeTimers();
		const fetchMock = mockServer();
		const client = httpClient({ reconnectDelay: 1, maxReconnectAttempts: 3, timeout: 100 });
		await client.connect();
		const states: string[] = [];
		const errors: Error[] = [];
		client.on('stateChange', (state) => states.push(state));
		client.on('error', (error) => errors.push(error));
		fetchMock.mockRejectedValue(new TypeError('offline'));

		currentTransport(client).disconnect();
		await vi.runAllTimersAsync();

		expect(states).toEqual(['reconnecting', 'error']);
		expect(errors).toHaveLength(1);
		expect(errors[0]?.message).toBe('Max reconnection attempts reached');
		expect(errors[0]?.cause).toEqual(new TypeError('offline'));
		await client.disconnect();
	});

	it('caps the reconnect delay at maxReconnectDelay', async () => {
		vi.useFakeTimers();
		vi.spyOn(Math, 'random').mockReturnValue(0);
		const fetchMock = mockServer();
		const client = httpClient({ reconnectDelay: 60_000, maxReconnectDelay: 50 });
		await client.connect();
		const callsBefore = fetchMock.mock.calls.length;

		currentTransport(client).disconnect();
		await vi.advanceTimersByTimeAsync(49);
		expect(fetchMock.mock.calls.length).toBe(callsBefore);
		await vi.advanceTimersByTimeAsync(1);

		expect(fetchMock.mock.calls.length).toBeGreaterThan(callsBefore);
		await vi.waitFor(() => expect(client.isConnected()).toBe(true));
		await client.disconnect();
	});

	it('adds up to 100 ms of jitter to the exponential delay', async () => {
		vi.useFakeTimers();
		vi.spyOn(Math, 'random').mockReturnValue(0.5);
		const fetchMock = mockServer();
		const client = httpClient({ reconnectDelay: 10 });
		await client.connect();
		const callsBefore = fetchMock.mock.calls.length;

		currentTransport(client).disconnect();
		await vi.advanceTimersByTimeAsync(59);
		expect(fetchMock.mock.calls.length).toBe(callsBefore);
		await vi.advanceTimersByTimeAsync(1);

		expect(fetchMock.mock.calls.length).toBeGreaterThan(callsBefore);
		await client.disconnect();
	});

	it('detects a lost HTTP connection after consecutive network failures and reconnects', async () => {
		let online = true;
		const fetchMock = mockServer();
		const base = fetchMock.getMockImplementation();
		fetchMock.mockImplementation(async (input, init) => {
			if (!online) throw new TypeError('fetch failed');
			if (!base) throw new Error('missing mock');
			return base(input, init);
		});
		const client = httpClient({ reconnectDelay: 1 });
		await client.connect();
		const reconnecting = vi.fn();
		client.on('reconnecting', reconnecting);

		online = false;
		await client.call('item-get');
		await client.call('item-get');
		expect(reconnecting).not.toHaveBeenCalled();
		online = true;
		await client.call('item-get');
		online = false;
		await client.call('item-get');
		await client.call('item-get');
		expect(reconnecting).not.toHaveBeenCalled();
		const result = await client.call('item-get');
		online = true;

		expect(result.error).toMatchObject({
			code: 'OUTCOME_UNKNOWN',
			retryable: false,
			details: { cause: 'CONNECTION_ERROR' },
		});
		expect(reconnecting).toHaveBeenCalledWith(1, 5);
		await vi.waitFor(() => expect(client.isConnected()).toBe(true));
		await client.disconnect();
	});

	it('clears cached read-only tool metadata when tools/list fails on reconnect', async () => {
		let failToolsList = false;
		let failCalls = false;
		const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
			if (init?.method === 'GET') return { ok: true };
			const request = JSON.parse(String(init?.body)) as McpRequest;
			if (request.method === 'initialize') {
				return {
					ok: true,
					status: 200,
					statusText: 'OK',
					json: async () => ({
						jsonrpc: '2.0',
						id: request.id,
						result: {
							protocolVersion: '2024-11-05',
							serverInfo: { name: 't', version: '1' },
							capabilities: {},
						},
					}),
				};
			}
			if (request.method === 'tools/list') {
				if (failToolsList) throw new TypeError('discovery down');
				return {
					ok: true,
					status: 200,
					statusText: 'OK',
					json: async () => ({
						jsonrpc: '2.0',
						id: request.id,
						result: {
							tools: [
								{
									name: 'item-get',
									inputSchema: { type: 'object' },
									_meta: { mutation: false },
								},
							],
						},
					}),
				};
			}
			if (failCalls) throw new TypeError('socket hang up');
			return {
				ok: true,
				status: 200,
				statusText: 'OK',
				json: async () => ({
					jsonrpc: '2.0',
					id: request.id,
					result: { content: [{ type: 'text', text: '{"success":true}' }] },
				}),
			};
		});
		vi.stubGlobal('fetch', fetchMock);
		const client = httpClient({ reconnectDelay: 1 });
		await client.connect();
		expect(client.getTools()).toHaveLength(1);

		failToolsList = true;
		currentTransport(client).disconnect();
		await vi.waitFor(() => expect(client.isConnected()).toBe(true));
		expect(client.getTools()).toEqual([]);

		failCalls = true;
		const result = await client.call('item-get');
		expect(result.error).toMatchObject({
			code: 'OUTCOME_UNKNOWN',
			retryable: false,
			details: { cause: 'CONNECTION_ERROR' },
		});
		await client.disconnect();
	});
});

describe('McpClient with transport: direct', () => {
	function createRegistry(): DirectRegistry {
		const handlers: Record<
			string,
			(input: unknown, context?: CommandContext) => Promise<CommandResult>
		> = {
			'item-get': async (input) => ({ success: true, data: { id: (input as { id: string }).id } }),
			'item-list': async () => ({ success: true, data: [1, 2] }),
			'item-explode': async () => {
				throw new Error('secret failure');
			},
		};
		return {
			async execute<T>(name: string, input?: unknown, context?: CommandContext) {
				const handler = handlers[name];
				if (!handler)
					return { success: false, error: { code: 'COMMAND_NOT_FOUND', message: name } };
				return (await handler(input, context)) as CommandResult<T>;
			},
			listCommandNames: () => Object.keys(handlers),
			listCommands: () => Object.keys(handlers).map((name) => ({ name, description: name })),
			hasCommand: (name) => name in handlers,
		};
	}

	async function directClient(): Promise<McpClient> {
		const client = new McpClient({ transport: 'direct', registry: createRegistry() });
		await client.connect();
		return client;
	}

	it('connects, lists tools and calls commands in process', async () => {
		const client = await directClient();

		expect(client.getTools().map((tool) => tool.name)).toEqual([
			'item-get',
			'item-list',
			'item-explode',
		]);
		expect(await client.call('item-get', { id: 'a' })).toEqual({
			success: true,
			data: { id: 'a' },
		});
		expect(client.getStatus().url).toBe('direct://in-process');
		await client.disconnect();
	});

	it('returns UNKNOWN_TOOL with a suggestion instead of TOOL_ERROR', async () => {
		const client = await directClient();

		const result = await client.call('item-gte');

		expect(result.error).toMatchObject({
			code: 'UNKNOWN_TOOL',
			suggestion: "Did you mean 'item-get'?",
		});
		expect(result.data).toMatchObject({ error: 'UNKNOWN_TOOL', requested_tool: 'item-gte' });
		await client.disconnect();
	});

	it('returns a sanitized failure when a command throws', async () => {
		const client = await directClient();

		const result = await client.call('item-explode');

		expect(result.error?.code).toBe('COMMAND_EXECUTION_ERROR');
		expect(JSON.stringify(result)).not.toContain('secret');
		await client.disconnect();
	});

	it('runs batch() and pipe() through the core executors', async () => {
		const client = await directClient();

		const batch = await client.batch([
			{ command: 'item-get', input: { id: 'a' } },
			{ command: 'item-explode', input: {} },
		]);
		const pipeline = await client.pipe([
			{ command: 'item-get', input: { id: 'b' }, as: 'item' },
			{ command: 'item-get', input: { id: '$steps.item.id' } },
		]);

		expect(batch.summary).toMatchObject({ total: 2, successCount: 1, failureCount: 1 });
		expect(pipeline.data).toEqual({ id: 'b' });
		expect(pipeline.steps.map((step) => step.status)).toEqual(['success', 'success']);
		await client.disconnect();
	});

	it('streams in process', async () => {
		const client = await directClient();

		const chunks = [];
		for await (const chunk of client.stream('item-list')) chunks.push(chunk);

		expect(chunks.map((chunk) => chunk.type)).toEqual(['data', 'data', 'complete']);
		await client.disconnect();
	});

	it('reports a direct stream aborted by its timeout as STREAM_TIMEOUT', async () => {
		const registry = createRegistry();
		const slow: DirectRegistry = {
			...registry,
			execute: async <T>(name: string, input?: unknown, context?: CommandContext) => {
				await new Promise((resolve) => setTimeout(resolve, 30));
				return registry.execute<T>(name, input, context);
			},
		};
		const client = new McpClient({ transport: 'direct', registry: slow });
		await client.connect();

		const chunks = [];
		for await (const chunk of client.stream('item-list', {}, { timeout: 5 })) chunks.push(chunk);

		expect(chunks).toEqual([
			expect.objectContaining({
				type: 'error',
				error: expect.objectContaining({ code: 'STREAM_TIMEOUT' }),
			}),
		]);
		await client.disconnect();
	});
});

describe('McpClient connect timeout bounds', () => {
	const cleanups: Array<() => unknown> = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0)) await cleanup();
	});

	// 2_147_483_647 is the control: the largest delay a timer takes.
	for (const timeout of [2_147_483_647, 3_000_000_000]) {
		it(`connects to a server that answers in 50 ms with timeout ${timeout}`, async () => {
			const http = createServer(async (req, res) => {
				await new Promise((resolve) => setTimeout(resolve, 50));
				if (req.method === 'GET') return res.writeHead(200).end('ok');
				let body = '';
				for await (const chunk of req) body += chunk;
				const { id, method } = JSON.parse(body);
				const result =
					method === 'initialize'
						? {
								protocolVersion: '2024-11-05',
								serverInfo: { name: 't', version: '1' },
								capabilities: {},
							}
						: { tools: [] };
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
			});
			await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
			cleanups.push(() => {
				http.closeAllConnections();
				http.close();
			});
			const client = new McpClient({
				url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/message`,
				transport: 'http',
				timeout,
			});
			client.on('error', () => {});
			cleanups.push(() => client.disconnect());
			await expect(client.connect()).resolves.toMatchObject({ serverInfo: { name: 't' } });
		});
	}
});

describe('McpClient SSE drop during tools/list (#6071)', () => {
	const cleanups: Array<() => unknown> = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0)) await cleanup();
	});

	/** An AFD-like SSE server; `dropLists` says how many `tools/list` calls drop the event stream. */
	async function sseServer(drop: boolean | number) {
		const dropCount = typeof drop === 'number' ? drop : drop ? 1 : 0;
		const streams: ServerResponse[] = [];
		let opened = 0;
		let lists = 0;
		const http = createServer(async (req, res) => {
			if (req.method === 'GET') {
				opened++;
				res.writeHead(200, { 'Content-Type': 'text/event-stream' });
				res.write(': ok\n\n');
				streams.push(res);
				return;
			}
			let body = '';
			for await (const chunk of req) body += chunk;
			const { id, method } = JSON.parse(body);
			if (method === 'tools/list' && ++lists <= dropCount) {
				for (const stream of streams.splice(0)) stream.destroy();
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
			const result =
				method === 'initialize'
					? {
							protocolVersion: '2024-11-05',
							serverInfo: { name: 't', version: '1' },
							capabilities: {},
						}
					: { tools: [] };
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
		});
		await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
		cleanups.push(() => {
			http.closeAllConnections();
			http.close();
		});
		return {
			url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/sse`,
			drop: () => {
				for (const stream of streams.splice(0)) stream.destroy();
			},
			opened: () => opened,
		};
	}

	function sseClient(url: string, extra: Partial<McpClientConfig> = {}) {
		const client = new McpClient({
			url,
			transport: 'sse',
			reconnectDelay: 10,
			maxReconnectDelay: 20,
			...extra,
		});
		client.on('error', () => {});
		cleanups.push(() => client.disconnect());
		return client;
	}

	const settle = () => new Promise((resolve) => setTimeout(resolve, 700));

	it('reconnects when the event stream drops after connect() (control)', async () => {
		const server = await sseServer(false);
		const client = sseClient(server.url);
		await client.connect();
		server.drop();
		await settle();
		expect({ connected: client.isConnected(), opened: server.opened() }).toEqual({
			connected: true,
			opened: 2,
		});
	});

	it('does not end disconnected-but-"connected" when the event stream drops during tools/list', async () => {
		const server = await sseServer(true);
		const client = sseClient(server.url);
		const outcome = await client.connect().then(
			() => 'resolved',
			() => 'rejected'
		);
		await settle();
		expect(outcome === 'rejected' || client.isConnected()).toBe(true);
	});

	it('reconnects to a live connection when the event stream drops during tools/list with autoReconnect', async () => {
		const server = await sseServer(true);
		const client = sseClient(server.url, { autoReconnect: true });
		const reconnecting = vi.fn();
		const connected = vi.fn();
		client.on('reconnecting', reconnecting);
		client.on('connected', connected);

		await expect(client.connect()).resolves.toMatchObject({ serverInfo: { name: 't' } });

		expect(client.isConnected()).toBe(true);
		expect(client.getStatus().state).toBe('connected');
		expect(server.opened()).toBe(2);
		expect(reconnecting).toHaveBeenCalledWith(1, 5);
		expect(connected).toHaveBeenCalledOnce();
	});

	it('rejects without reconnecting when the event stream drops during tools/list with autoReconnect: false', async () => {
		const server = await sseServer(true);
		const client = sseClient(server.url, { autoReconnect: false });
		const connected = vi.fn();
		const errors = vi.fn();
		client.on('connected', connected);
		client.on('error', errors);

		await expect(client.connect()).rejects.toThrow();
		await settle();

		expect(client.isConnected()).toBe(false);
		expect(client.getStatus().state).toBe('error');
		expect(server.opened()).toBe(1);
		expect(connected).not.toHaveBeenCalled();
		expect(errors).toHaveBeenCalledOnce();
	});

	it('rejects after exhausting maxReconnectAttempts when the stream keeps dropping during tools/list', async () => {
		const server = await sseServer(Number.POSITIVE_INFINITY);
		const client = sseClient(server.url, { autoReconnect: true, maxReconnectAttempts: 2 });
		const reconnecting = vi.fn();
		const errors = vi.fn();
		client.on('reconnecting', reconnecting);
		client.on('error', errors);

		await expect(client.connect()).rejects.toThrow('Max reconnection attempts reached');

		expect(client.isConnected()).toBe(false);
		expect(client.getStatus().state).toBe('error');
		expect(server.opened()).toBe(3);
		expect(reconnecting.mock.calls.map(([attempt]) => attempt)).toEqual([1, 2]);
		expect(errors).toHaveBeenCalledOnce();
	});

	it('rejects cleanly when disconnect() interrupts a reconnect triggered by a drop during tools/list', async () => {
		const server = await sseServer(true);
		const client = sseClient(server.url, {
			autoReconnect: true,
			reconnectDelay: 5_000,
			maxReconnectDelay: 5_000,
		});
		const errors = vi.fn();
		client.on('error', errors);
		const reconnecting = new Promise<void>((resolve) => {
			client.on('reconnecting', () => resolve());
		});

		const connecting = client.connect();
		await reconnecting;
		await client.disconnect();

		await expect(connecting).rejects.toThrow('Connection attempt is no longer current');
		expect(client.isConnected()).toBe(false);
		expect(client.getStatus().state).toBe('disconnected');
		expect(errors).not.toHaveBeenCalled();
	});

	it('rejects without waiting out backoff when a reconnecting listener calls disconnect() synchronously', async () => {
		const server = await sseServer(true);
		const client = sseClient(server.url, {
			autoReconnect: true,
			reconnectDelay: 2_000,
			maxReconnectDelay: 2_000,
		});
		const errors = vi.fn();
		client.on('error', errors);
		let disconnectAt = 0;
		client.on('reconnecting', () => {
			disconnectAt = Date.now();
			void client.disconnect();
		});

		await expect(client.connect()).rejects.toThrow('Connection attempt is no longer current');
		expect(Date.now() - disconnectAt).toBeLessThan(1_000);
		expect(client.isConnected()).toBe(false);
		expect(client.getStatus().state).toBe('disconnected');
		expect(errors).not.toHaveBeenCalled();
	});
});
