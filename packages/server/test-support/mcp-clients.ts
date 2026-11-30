/**
 * TEST ONLY: the MCP drivers of the vector tests that need afd-server or the MCP SDK (#3156). It is
 * not part of the package: the build compiles `src/` alone. The raw HTTP drivers and the cleanup
 * registry are in `packages/core/test-support/mcp-http.ts`.
 *
 * - `serveMcp(cleanups, options)`: `createMcpHandler` on a free loopback port.
 * - `connectHttp(cleanups, url, options)`: an SDK client over Streamable HTTP.
 * - `connectStdio(cleanups, deps, options)`: an SDK client on an in-memory stdio pair served by
 *   `serveModernStdio`, as `createMcpServer`'s stdio transport serves it.
 * - `stdioWire(cleanups, deps)`: the same pair without a client, for raw JSON-RPC messages.
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { type Cleanups, listen } from '../../core/test-support/mcp-http.js';
import type { ContextState } from '../src/context-scope.js';
import { type ModernMcpDeps, serveModernStdio } from '../src/mcp-modern.js';
import { createMcpHandler } from '../src/server.js';
import type { McpHandler, McpHandlerOptions } from '../src/server-types.js';

/** The MCP era a client speaks: 2025-11-25 (`legacy`) or 2026-07-28 (`modern`). */
export type Era = 'legacy' | 'modern';

type ClientOptions = NonNullable<ConstructorParameters<typeof Client>[1]>;

export interface ServeMcpOptions {
	/** Appended to the base URL. Default: `/mcp`. */
	path?: string;
}

/** Serves `createMcpHandler(options)` until the test ends; its URL and handler. */
export async function serveMcp(
	cleanups: Cleanups,
	options: McpHandlerOptions,
	serve: ServeMcpOptions = {}
): Promise<{ url: string; handler: McpHandler }> {
	const handler = createMcpHandler(options);
	const url = await listen(cleanups, handler, {
		dispose: () => handler.dispose(),
		path: serve.path ?? '/mcp',
	});
	return { url, handler };
}

export interface ConnectOptions {
	/** Default: `modern`, which negotiates the version (`versionNegotiation: auto`). */
	era?: Era;
	/** The client's name. Default: `test`. */
	name?: string;
	/** The client's version. Default: `0`. */
	version?: string;
	/** Merged over the era's options, such as `capabilities`. */
	options?: ClientOptions;
}

function clientFor(connect: ConnectOptions): Client {
	const era = connect.era ?? 'modern';
	return new Client(
		{ name: connect.name ?? 'test', version: connect.version ?? '0' },
		{ ...(era === 'modern' ? { versionNegotiation: { mode: 'auto' } } : {}), ...connect.options }
	);
}

/** An SDK client connected to `url` over Streamable HTTP, closed when the test ends. */
export async function connectHttp(
	cleanups: Cleanups,
	url: string,
	connect: ConnectOptions = {}
): Promise<Client> {
	const client = clientFor(connect);
	await client.connect(new StreamableHTTPClientTransport(new URL(url)));
	cleanups.push(() => client.close());
	return client;
}

export interface StdioOptions extends ConnectOptions {
	/** The legacy era's context state, as `createMcpServer` passes it. */
	contextState?: ContextState;
}

/** An SDK client on an in-memory stdio pair served with `deps`, both closed when the test ends. */
export async function connectStdio(
	cleanups: Cleanups,
	deps: ModernMcpDeps,
	connect: StdioOptions = {}
): Promise<Client> {
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	const handle = serveModernStdio(deps, connect.contextState, serverSide);
	const client = clientFor(connect);
	await client.connect(clientSide);
	cleanups.push(async () => {
		await client.close();
		await handle.close();
	});
	return client;
}

/** The client end of an in-memory stdio pair served with `deps`: send a message, await a reply. */
export interface StdioWire {
	send(message: Record<string, unknown>): Promise<void>;
	/** The reply with this id, or `undefined` after `timeoutMs` (default 2000). */
	reply(id: number | string, timeoutMs?: number): Promise<Record<string, unknown> | undefined>;
}

/** An in-memory stdio pair served with `deps`, read as raw JSON-RPC, closed when the test ends. */
export async function stdioWire(
	cleanups: Cleanups,
	deps: ModernMcpDeps,
	contextState?: ContextState
): Promise<StdioWire> {
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	const handle = serveModernStdio(deps, contextState, serverSide);
	const received: Array<Record<string, unknown>> = [];
	clientSide.onmessage = (message) => {
		received.push(message as Record<string, unknown>);
	};
	await clientSide.start();
	cleanups.push(async () => {
		await clientSide.close();
		await handle.close();
	});
	return {
		send: (message) => clientSide.send(message as never),
		async reply(id, timeoutMs = 2_000) {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				const reply = received.find((message) => message.id === id);
				if (reply) return reply;
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			return undefined;
		},
	};
}
