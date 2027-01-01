/**
 * `BrowserMcpClient` (`@lushly-dev/afd-client/browser`, #1752) against a server on the official
 * MCP SDK: results read from `structuredContent`, the outcome rules of #1750, `_meta`, and
 * `batch()` and `pipe()`. `McpClient` shares the result rules, so its `structuredContent` case
 * is here too.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserMcpClient } from './browser-client.js';
import { McpClient } from './client.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

/** What the server saw of each `tools/call`. */
interface Seen {
	name: string;
	meta: Record<string, unknown> | undefined;
}

const BATCH = {
	success: true,
	results: [],
	summary: { total: 0, successCount: 0, failureCount: 0, skippedCount: 0 },
	timing: { startedAt: 's', completedAt: 'c', totalMs: 1, averageMs: 0 },
	confidence: 1,
	reasoning: 'Ran 0 commands',
};

const PIPE = {
	data: { piped: true },
	metadata: { confidence: 1, completedSteps: 1, totalSteps: 1 },
	steps: [{ index: 0, command: 'todo-list', status: 'success', executionTimeMs: 1 }],
};

/**
 * A server with a read-only `todo-list`, a mutation `todo-create` and `afd-batch`/`afd-pipe`. Each
 * answer has a human-readable text block beside the structured result. `todo-hang` never answers.
 */
async function server(seen: Seen[] = []) {
	const make = () => {
		const mcp = new Server({ name: 'todo', version: '1.0.0' }, { capabilities: { tools: {} } });
		mcp.setRequestHandler('tools/list', async () => ({
			tools: [
				{ name: 'todo-list', inputSchema: { type: 'object' }, _meta: { mutation: false } },
				{ name: 'todo-create', inputSchema: { type: 'object' }, _meta: { mutation: true } },
				{ name: 'todo-hang', inputSchema: { type: 'object' }, _meta: { mutation: true } },
				{ name: 'afd-batch', inputSchema: { type: 'object' } },
				{ name: 'afd-pipe', inputSchema: { type: 'object' } },
			],
		}));
		mcp.setRequestHandler('tools/call', async (request) => {
			const { name } = request.params;
			seen.push({ name, meta: request.params._meta as Record<string, unknown> | undefined });
			if (name === 'todo-hang') await new Promise(() => {});
			const structured =
				name === 'afd-batch'
					? BATCH
					: name === 'afd-pipe'
						? PIPE
						: { success: true, data: { name, input: request.params.arguments } };
			return {
				content: [{ type: 'text', text: `Ran ${name}.` }],
				structuredContent: structured,
			};
		});
		return mcp;
	};
	const handler = createMcpHandler(make);
	const http = createServer(toNodeHandler(handler));
	await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
	cleanups.push(async () => {
		await handler.close();
		http.closeAllConnections();
		await new Promise<void>((resolve) => http.close(() => resolve()));
	});
	return `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
}

/** A `fetch` that fails every request after `fail()`, as a page whose server went away. */
function breakableFetch() {
	let broken = false;
	const wrapped: typeof fetch = async (input, init) => {
		if (broken) throw new TypeError('Failed to fetch');
		return fetch(input, init);
	};
	return { fetch: wrapped, fail: () => (broken = true) };
}

async function connected(
	url: string,
	options: ConstructorParameters<typeof BrowserMcpClient>[1] = {}
) {
	const client = new BrowserMcpClient(url, { timeout: 5000, ...options });
	cleanups.push(() => client.disconnect());
	await client.connect();
	return client;
}

describe('BrowserMcpClient', () => {
	it('reads the result from structuredContent when a text block sits beside it', async () => {
		const client = await connected(await server());
		const result = await client.call('todo-create', { title: 'Milk' });
		expect(result).toMatchObject({
			success: true,
			data: { name: 'todo-create', input: { title: 'Milk' } },
		});
		expect(client.getTools().map((tool) => tool.name)).toContain('todo-list');
	});

	it('sends meta and the idempotency key as the call _meta', async () => {
		const seen: Seen[] = [];
		const client = await connected(await server(seen));
		await client.call(
			'todo-create',
			{},
			{
				meta: { 'dev.afd/context': 'kitchen', 'dev.afd/idempotencyKey': 'x' },
				idempotencyKey: 'k1',
			}
		);
		await client.call('todo-list');
		expect(seen.map((entry) => entry.meta)).toEqual([
			{ 'dev.afd/context': 'kitchen', 'dev.afd/idempotencyKey': 'k1' },
			undefined,
		]);
	});

	it('runs batch and pipe through the meta-tools', async () => {
		const client = await connected(await server());
		const batch = await client.batch([{ command: 'todo-list', input: {} }]);
		expect(batch).toMatchObject({ success: true, reasoning: 'Ran 0 commands' });
		const pipe = await client.pipe([{ command: 'todo-list', input: {} }]);
		expect(pipe.data).toEqual({ piped: true });
	});

	it('fails NOT_CONNECTED before connect, without rejecting', async () => {
		const client = new BrowserMcpClient('http://127.0.0.1:1/mcp');
		const result = await client.call('todo-list');
		expect(result.error).toMatchObject({ code: 'NOT_CONNECTED', retryable: false });
		const batch = await client.batch([{ command: 'todo-list', input: {} }]);
		expect(batch.error?.code).toBe('NOT_CONNECTED');
	});

	it('rejects connect when no server answers', async () => {
		const client = new BrowserMcpClient('http://127.0.0.1:1/mcp', { timeout: 2000 });
		await expect(client.connect()).rejects.toThrow();
		expect(client.isConnected()).toBe(false);
	});

	it('rejects connect when the handshake outlasts the timeout', async () => {
		const hang = createServer(() => {});
		await new Promise<void>((resolve) => hang.listen(0, '127.0.0.1', resolve));
		cleanups.push(async () => {
			hang.closeAllConnections();
			await new Promise<void>((resolve) => hang.close(() => resolve()));
		});
		const url = `http://127.0.0.1:${(hang.address() as AddressInfo).port}/mcp`;
		const client = new BrowserMcpClient(url, { timeout: 300 });
		const started = Date.now();
		await expect(client.connect()).rejects.toThrow("Request 'initialize' timed out after 300ms");
		expect(Date.now() - started).toBeLessThan(4000);
		expect(client.isConnected()).toBe(false);
	});

	it('keeps a refused mutation definite, with its HTTP status, not OUTCOME_UNKNOWN', async () => {
		let refuse = false;
		const refusing: typeof fetch = async (input, init) =>
			refuse ? new Response('Forbidden', { status: 403 }) : fetch(input, init);
		const client = await connected(await server(), { fetch: refusing });
		refuse = true;
		const result = await client.call('todo-create', { title: 'Milk' });
		expect(result.success).toBe(false);
		expect(result.error?.code).not.toBe('OUTCOME_UNKNOWN');
		expect(result.error).toMatchObject({ code: 'HTTP_403', retryable: false });
	});

	it('leaves a lost mutation OUTCOME_UNKNOWN and a lost read its own error', async () => {
		const control = breakableFetch();
		const client = await connected(await server(), { fetch: control.fetch });
		control.fail();
		const write = await client.call('todo-create', { title: 'Milk' });
		expect(write.error).toMatchObject({
			code: 'OUTCOME_UNKNOWN',
			retryable: false,
			details: { cause: 'CONNECTION_ERROR' },
		});
		const read = await client.call('todo-list');
		expect(read.error).toMatchObject({ code: 'CONNECTION_ERROR', retryable: true });
		const batch = await client.batch([{ command: 'todo-list', input: {} }]);
		expect(batch.error?.code).toBe('OUTCOME_UNKNOWN');
		const pipe = await client.pipe([{ command: 'todo-list', input: {} }]);
		expect(pipe.steps[0]).toMatchObject({ index: -1, error: { code: 'OUTCOME_UNKNOWN' } });
	});

	it('leaves a timed-out mutation OUTCOME_UNKNOWN', async () => {
		const client = await connected(await server());
		const result = await client.call('todo-hang', {}, { timeout: 200 });
		expect(result.error).toMatchObject({
			code: 'OUTCOME_UNKNOWN',
			retryable: false,
			details: { cause: 'TIMEOUT' },
		});
	});

	it("treats a caller's abort as a timeout", async () => {
		const client = await connected(await server());
		const controller = new AbortController();
		const pending = client.call('todo-hang', {}, { signal: controller.signal });
		controller.abort();
		expect((await pending).error?.code).toBe('OUTCOME_UNKNOWN');
	});

	it('closes on disconnect, after which calls fail NOT_CONNECTED', async () => {
		const client = await connected(await server());
		client.disconnect();
		expect(client.isConnected()).toBe(false);
		expect((await client.call('todo-list')).error?.code).toBe('NOT_CONNECTED');
		expect(client.getTools()).toEqual([]);
	});
});

describe('refused token with token-only authProvider (#6071)', () => {
	/** An MCP server that answers `tools/call` with 401 once `state.refuse` is set. */
	async function refusing(state: { refuse: boolean }) {
		const handler = createMcpHandler(() => {
			const mcp = new Server({ name: 't', version: '1.0.0' }, { capabilities: { tools: {} } });
			mcp.setRequestHandler('tools/list', async () => ({
				tools: [{ name: 'todo-create', inputSchema: { type: 'object' } }],
			}));
			return mcp;
		});
		const mcp = toNodeHandler(handler);
		const http = createServer((req, res) => {
			if (state.refuse) res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
			else mcp(req, res);
		});
		await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
		cleanups.push(async () => {
			await handler.close();
			http.closeAllConnections();
			await new Promise<void>((resolve) => http.close(() => resolve()));
		});
		return `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
	}

	const authProvider = { token: async () => 'expired' };

	it('McpClient reports a refused token as HTTP_401 (control)', async () => {
		const state = { refuse: false };
		const client = new McpClient({
			url: await refusing(state),
			transport: 'streamable-http',
			authProvider,
		});
		cleanups.push(() => client.disconnect());
		await client.connect();
		state.refuse = true;
		expect((await client.call('todo-create', {})).error).toMatchObject({ code: 'HTTP_401' });
	});

	it('BrowserMcpClient reports a refused token as HTTP_401', async () => {
		const state = { refuse: false };
		const client = new BrowserMcpClient(await refusing(state), { authProvider });
		cleanups.push(() => client.disconnect());
		await client.connect();
		state.refuse = true;
		expect((await client.call('todo-create', {})).error).toMatchObject({ code: 'HTTP_401' });
	});
});

describe('McpClient reads structuredContent', () => {
	it('when a human-readable text block sits beside it', async () => {
		const client = new McpClient({ url: await server(), autoReconnect: false, timeout: 5000 });
		cleanups.push(() => client.disconnect());
		await client.connect();
		const result = await client.call('todo-create', { title: 'Milk' });
		expect(result).toMatchObject({ success: true, data: { name: 'todo-create' } });
		const batch = await client.batch([{ command: 'todo-list', input: {} }]);
		expect(batch.reasoning).toBe('Ran 0 commands');
	});
});

describe('atomic batch host-support pre-flight (#276)', () => {
	async function atomicServer(seen: Seen[], advertiseAtomic: boolean) {
		const make = () => {
			const mcp = new Server(
				{ name: 'atomic-test', version: '1.0.0' },
				{ capabilities: { tools: {} } }
			);
			mcp.setRequestHandler('tools/list', async () => {
				const optionProps: Record<string, Record<string, string>> = {
					stopOnError: { type: 'boolean' },
				};
				if (advertiseAtomic) optionProps.atomic = { type: 'boolean' };
				return {
					tools: [
						{
							name: 'afd-batch',
							inputSchema: {
								type: 'object',
								properties: {
									commands: { type: 'array' },
									options: {
										type: 'object',
										properties: optionProps,
									},
								},
							},
						},
					],
				};
			});
			mcp.setRequestHandler('tools/call', async (request) => {
				seen.push({
					name: request.params.name,
					meta: request.params._meta as Record<string, unknown> | undefined,
				});
				return {
					content: [{ type: 'text', text: 'ok' }],
					structuredContent: {
						...BATCH,
						summary: { ...BATCH.summary, atomic: true, rolledBack: 0, notRolledBack: [] },
					},
				};
			});
			return mcp;
		};
		const handler = createMcpHandler(make);
		const http = createServer(toNodeHandler(handler));
		await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
		cleanups.push(async () => {
			await handler.close();
			http.closeAllConnections();
			await new Promise<void>((resolve) => http.close(() => resolve()));
		});
		return `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
	}

	it('BrowserMcpClient refuses atomic batch locally when host lacks support signal', async () => {
		const seen: Seen[] = [];
		const client = await connected(await atomicServer(seen, false));
		const result = await client.batch([{ command: 'todo-create', input: {} }], { atomic: true });
		expect(result.success).toBe(false);
		expect(result.error?.code).toBe('UNSUPPORTED_OPTION');
		expect(result.summary).toMatchObject({ atomic: true, rolledBack: 0, notRolledBack: [] });
		expect(seen).toEqual([]);
	});

	it('BrowserMcpClient sends atomic batch when afd-batch advertises options.atomic', async () => {
		const seen: Seen[] = [];
		const client = await connected(await atomicServer(seen, true));
		const result = await client.batch([{ command: 'todo-create', input: {} }], { atomic: true });
		expect(result.success).toBe(true);
		expect(seen.map((s) => s.name)).toEqual(['afd-batch']);
	});

	it('McpClient refuses atomic batch locally when host lacks support signal', async () => {
		const seen: Seen[] = [];
		const client = new McpClient({
			url: await atomicServer(seen, false),
			autoReconnect: false,
			timeout: 5000,
		});
		cleanups.push(() => client.disconnect());
		await client.connect();
		const result = await client.batch([{ command: 'todo-create', input: {} }], { atomic: true });
		expect(result.success).toBe(false);
		expect(result.error?.code).toBe('UNSUPPORTED_OPTION');
		expect(seen).toEqual([]);
	});

	it('McpClient sends atomic batch when afd-batch advertises options.atomic', async () => {
		const seen: Seen[] = [];
		const client = new McpClient({
			url: await atomicServer(seen, true),
			autoReconnect: false,
			timeout: 5000,
		});
		cleanups.push(() => client.disconnect());
		await client.connect();
		const result = await client.batch([{ command: 'todo-create', input: {} }], { atomic: true });
		expect(result.success).toBe(true);
		expect(seen.map((s) => s.name)).toEqual(['afd-batch']);
	});

	it('generic callTool/call enforces atomic-batch host check and probe errors fail closed without OUTCOME_UNKNOWN', async () => {
		const seen: Seen[] = [];
		const url = await atomicServer(seen, false);
		const client = new McpClient({ url, autoReconnect: false, timeout: 5000 });
		cleanups.push(() => client.disconnect());
		await client.connect();

		const viaCall = await client.call('afd-batch', {
			commands: [{ command: 'todo-create', input: {} }],
			options: { atomic: true },
		});
		expect(viaCall.success).toBe(false);
		expect(viaCall.error?.code).toBe('UNSUPPORTED_OPTION');
		expect(seen).toEqual([]);

		const browser = await connected(url);
		const browserViaCall = await browser.call('afd-batch', {
			commands: [{ command: 'todo-create', input: {} }],
			options: { atomic: true },
		});
		expect(browserViaCall.success).toBe(false);
		expect(browserViaCall.error?.code).toBe('UNSUPPORTED_OPTION');
		expect(seen).toEqual([]);

		// Probe failure on tools/list must fail closed with UNSUPPORTED_OPTION, never OUTCOME_UNKNOWN.
		const failingListClient = new McpClient({ url, autoReconnect: false, timeout: 5000 });
		cleanups.push(() => failingListClient.disconnect());
		await failingListClient.connect();
		(failingListClient as unknown as { tools: unknown[] }).tools = [];
		const probe = vi
			.spyOn(failingListClient, 'listTools')
			.mockRejectedValue(new Error('500 internal probe error'));
		const probeFail = await failingListClient.batch([{ command: 'todo-create', input: {} }], {
			atomic: true,
		});
		expect(probe).toHaveBeenCalledOnce();
		expect(probeFail.success).toBe(false);
		expect(probeFail.error?.code).toBe('UNSUPPORTED_OPTION');
		expect(seen).toEqual([]);
	});
});
