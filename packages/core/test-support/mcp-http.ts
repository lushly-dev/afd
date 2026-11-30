/**
 * TEST ONLY: the raw MCP HTTP drivers the TypeScript vector tests share (#3156). It is not part of
 * the package: the build compiles `src/` alone. The SDK clients and the in-memory stdio driver,
 * which need afd-server, are in `packages/server/test-support/mcp-clients.ts`.
 *
 * - `useCleanups()`: a file's cleanup registry, run after each test, last added first.
 * - `listen(cleanups, handler)`: serve a request handler on a free loopback port.
 * - `postJsonRpc` and `postModern`: one JSON-RPC request, its reply read as JSON or as the first
 *   `data:` line of an SSE stream. `postModern` adds MCP 2026-07-28's headers and `_meta`.
 * - `toolResult(result)`: the `CommandResult` a `tools/call` result carries in its first text.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach } from 'vitest';

/** The MCP protocol version of the 2026-07-28 ("modern") era. */
export const MODERN = '2026-07-28';

export type Cleanup = () => unknown;

export interface Cleanups {
	push(...cleanups: Cleanup[]): void;
}

/**
 * Registers an `afterEach` that runs, one at a time and last added first, every cleanup pushed
 * during the test. A cleanup that throws does not stop the others; the first error is rethrown
 * after they all ran. Call it once, at the top of a test file.
 */
export function useCleanups(): Cleanups {
	const pending: Cleanup[] = [];
	afterEach(() => runCleanups(pending.splice(0)));
	return { push: (...cleanups) => void pending.push(...cleanups) };
}

/** Runs `cleanups` last first, each whatever the others did; rethrows the first error. */
export async function runCleanups(cleanups: readonly Cleanup[]): Promise<void> {
	const errors: unknown[] = [];
	for (const cleanup of [...cleanups].reverse()) {
		try {
			await cleanup();
		} catch (error) {
			errors.push(error);
		}
	}
	if (errors.length > 0) throw errors[0];
}

export type RequestHandler = (request: IncomingMessage, response: ServerResponse) => unknown;

export interface ListenOptions {
	/** Run before the server closes, such as an MCP handler's `dispose`. */
	dispose?: () => unknown;
	/** Appended to the base URL, such as `/mcp`. Default: none. */
	path?: string;
}

/**
 * Serves `handler` on 127.0.0.1 at a free port until the test ends; the URL
 * (`http://127.0.0.1:<port>` and `path`).
 */
export async function listen(
	cleanups: Cleanups,
	handler: RequestHandler,
	options: ListenOptions = {}
): Promise<string> {
	const server = createServer((request, response) => {
		void handler(request, response);
	});
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolve);
	});
	cleanups.push(async () => {
		await options.dispose?.();
		server.closeAllConnections();
		await new Promise<void>((resolve, reject) =>
			server.close((error) => (error ? reject(error) : resolve()))
		);
	});
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}${options.path ?? ''}`;
}

/** The `_meta` an MCP 2026-07-28 request carries, with `extra` members over the defaults. */
export function modernMeta(
	clientName = 'test',
	extra: Record<string, unknown> = {}
): Record<string, unknown> {
	return {
		'io.modelcontextprotocol/protocolVersion': MODERN,
		'io.modelcontextprotocol/clientCapabilities': {},
		'io.modelcontextprotocol/clientInfo': { name: clientName, version: '0' },
		...extra,
	};
}

// biome-ignore lint/suspicious/noExplicitAny: a JSON-RPC reply is read per test
export interface JsonRpcReply<R = any> {
	jsonrpc?: string;
	id?: unknown;
	result?: R;
	error?: { code: number; message: string; data?: unknown };
}

// biome-ignore lint/suspicious/noExplicitAny: a JSON-RPC reply is read per test
export interface PostReply<R = any> {
	status: number;
	headers: Headers;
	/** The reply, parsed by `parseReply`. */
	body: JsonRpcReply<R>;
	/** The raw body. */
	text: string;
}

/**
 * Parses a JSON reply, or else the first `data:` line of an SSE stream. A body that is neither,
 * such as a notification's empty 202, throws with the text, so a test fails on the reply rather
 * than on a member of `undefined`.
 */
export function parseReply(text: string): JsonRpcReply {
	try {
		return JSON.parse(text) as JsonRpcReply;
	} catch {
		const data = /^data: (.*)$/m.exec(text)?.[1];
		if (data === undefined) throw new Error(`not a JSON or SSE reply: ${JSON.stringify(text)}`);
		return JSON.parse(data) as JsonRpcReply;
	}
}

/** POSTs one JSON-RPC message to `url`, with `Content-Type` and `headers`, and reads the reply. */
// biome-ignore lint/suspicious/noExplicitAny: a JSON-RPC reply is read per test
export async function postJsonRpc<R = any>(
	url: string,
	message: unknown,
	headers: Record<string, string> = {}
): Promise<PostReply<R>> {
	const response = await fetch(url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...headers },
		body: JSON.stringify(message),
	});
	const text = await response.text();
	return { status: response.status, headers: response.headers, body: parseReply(text), text };
}

export interface ModernPostOptions {
	/** The `Mcp-Name` header. Default: `params.name` for `tools/call`, none otherwise. */
	name?: string;
	/** Merged over `modernMeta(clientName)` into the request's `_meta`. */
	meta?: Record<string, unknown>;
	/** Default: `test`. */
	clientName?: string;
	/** Send `params` as given, without the protocol `_meta`. */
	rawParams?: boolean;
	id?: number | string;
	headers?: Record<string, string>;
}

/** One MCP 2026-07-28 request over HTTP: its headers, and its `_meta` merged into `params._meta`. */
// biome-ignore lint/suspicious/noExplicitAny: a JSON-RPC reply is read per test
export async function postModern<R = any>(
	url: string,
	method: string,
	params: Record<string, unknown> = {},
	options: ModernPostOptions = {}
): Promise<PostReply<R>> {
	const name =
		options.name ??
		(method === 'tools/call' && typeof params.name === 'string' ? params.name : undefined);
	const ownMeta = (params._meta ?? {}) as Record<string, unknown>;
	return postJsonRpc<R>(
		url,
		{
			jsonrpc: '2.0',
			id: options.id ?? 1,
			method,
			params: options.rawParams
				? params
				: { ...params, _meta: { ...modernMeta(options.clientName), ...ownMeta, ...options.meta } },
		},
		{
			Accept: 'application/json, text/event-stream',
			'MCP-Protocol-Version': MODERN,
			'Mcp-Method': method,
			...(name === undefined ? {} : { 'Mcp-Name': name }),
			...options.headers,
		}
	);
}

export interface ToolResultOptions {
	/** Prefer `structuredContent` when the result has one. Default: read the text alone. */
	structured?: boolean;
	/** Parsed when the result has no text. Default: `{}`. */
	fallback?: string;
}

/** The value a `tools/call` result carries: the JSON of its first text content. */
// biome-ignore lint/suspicious/noExplicitAny: the caller names the result's type
export function toolResult<T = any>(result: unknown, options: ToolResultOptions = {}): T {
	const typed = result as { structuredContent?: unknown; content?: Array<{ text?: string }> };
	if (options.structured) {
		const structured = typed.structuredContent ?? undefined;
		if (structured !== undefined) return structured as T;
	}
	return JSON.parse(typed.content?.[0]?.text ?? options.fallback ?? '{}') as T;
}
