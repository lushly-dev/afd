/**
 * @fileoverview The web host's mount transport (phase 1 specification, 7.3), in the `mount` chunk. It reaches
 * an instance only at the same-origin route `mounts/<instance>/mcp` (D64), with no header of its own, so
 * the page holds no credential and `connect-src 'self'` does not widen. A rejection carries a code and the
 * kernel's words: an HTTP error's message can quote the refusal's body, which can name where a token is.
 *
 * On the hosted lane the route is the hosted relay (phase 6 specification, 8.1). **A body's code is read only from an
 * answer that carries `Loam-Relay-Refusal: 1`**, which the relay sets on its own refusals and never passes from an
 * instance, so an instance's error can neither trigger a session refresh nor choose the kernel's code: an instance's
 * `401 {"code":"UNAUTHORIZED"}` stays `MOUNT_UNAUTHORIZED`, as phase 1 reads every 401 and 403. **The mark is read only
 * on the hosted lane** (#3837): a static deployment has no relay the page can verify, and behind a deployer's own proxy
 * an instance could set the mark and choose a code, so there every answer is read as phase 1 reads it.
 */

import {
	MODERN_PROTOCOL_VERSION,
	StreamableHttpTransport,
	type StreamableHttpTransportOptions,
} from '@lushly-dev/afd-client/streamable-http';
import type {
	McpTaskInfo,
	McpTaskState,
	McpToolCallResult,
	MountResourceSubscribeOptions,
	MountResourceSubscription,
	MountTransport,
} from '@lushly-dev/loam-kernel';
import type { MountFailureCode } from '@lushly-dev/loam-kernel/mounted';
import {
	isJSONRPCErrorResponse,
	isJSONRPCResultResponse,
	parseJSONRPCMessage,
} from '@modelcontextprotocol/client';
import type { DesktopInvoke } from './desktop-ipc.js';
import { createDesktopMountTransport } from './mount-desktop.js';
import { collectListedTools, PLAIN_MCP_TRANSPORT_LIMITS } from './mount-list-tools.js';
import { listedResources, listedTemplates, readContents } from './mount-resources.js';

export { createDesktopMountTransport, PLAIN_MCP_TRANSPORT_LIMITS };

/** More than a `CommandResult` needs, and the journal keeps 256 KiB of one (7.6). */
export const RESPONSE_MAX_BYTES = 4 * 1024 * 1024;

/**
 * A `resources/read` answer's limit on the local lane alone (phase 5 specification, 9.3's amendment for #4859): an 8 MiB
 * image as base64, with room for its envelope. Every other method, and every answer on the hosted lane, keeps
 * {@link RESPONSE_MAX_BYTES}.
 */
export const RESOURCE_RESPONSE_MAX_BYTES = 12 * 1024 * 1024;

/** Maximum bytes buffered for a single SSE event on a long-lived `subscriptions/listen` stream (#4861). */
export const SUBSCRIPTION_EVENT_MAX_BYTES = 64 * 1024;

const SUBSCRIPTION_ID_META_KEY = 'io.modelcontextprotocol/subscriptionId';

const MODERN_LISTEN_META = Object.freeze({
	'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL_VERSION,
	'io.modelcontextprotocol/clientCapabilities': {},
	'io.modelcontextprotocol/clientInfo': { name: 'loam', version: '1' },
});

/** The relay's mark on its own refusals (8.1), which an instance can never set: the relay never passes it back. */
export const RELAY_REFUSAL = 'loam-relay-refusal';

/** The most of a marked refusal's body read: `{ code, message, suggestion }` needs far less. */
const REFUSAL_BODY_MAX = 4 * 1024;

/**
 * The codes a marked refusal may carry: the kernel's `MountFailureCode`s, each of which the kernel answers with its own
 * message and suggestion, never the body's. Any other code under the mark is `MOUNT_UNREACHABLE`. A unit holds it equal
 * to the kernel's set, so the mount chunk loads no kernel code for it.
 */
export const MOUNT_FAILURE_CODES: ReadonlySet<MountFailureCode> = new Set<MountFailureCode>([
	'MOUNT_UNREACHABLE',
	'MOUNT_UNAUTHORIZED',
	'MOUNT_ACCOUNT_UNAVAILABLE',
	'MOUNT_KEYCHAIN_MISSING',
	'MOUNT_NOT_AFD',
	'MOUNT_TIMEOUT',
	'MOUNT_RESULT_INVALID',
	'REQUEST_NOT_SAME_ORIGIN',
	'REQUEST_INVALID',
	'REQUEST_TOO_LARGE',
	'INSTANCE_UNKNOWN',
	'MOUNT_BATCH_REFUSED',
	'MOUNT_METHOD_REFUSED',
	'MOUNT_COMMAND_NOT_EXPOSED',
	'MOUNT_PROJECT_NOT_LISTED',
	'MOUNT_SPACE_PINNED',
	'MOUNT_SESSION_UNKNOWN',
	'MOUNT_LIMIT',
	'MOUNT_TASK_REQUIRED',
	'MOUNT_TASK_UNKNOWN',
	'RATE_LIMITED',
	'WORKSPACE_NOT_MEMBER',
	'PROJECT_NOT_FOUND',
	'PROJECT_ARCHIVED',
	'UNAUTHORIZED',
	'AGENT_CANNOT_SIGN_IN',
]);

/** At most `max` bytes of a body, or less if it ends first; never more is read. */
async function readAtMost(body: ReadableStream<Uint8Array>, max: number): Promise<string> {
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		while (size < max) {
			const { done, value } = await reader.read();
			if (done) break;
			chunks.push(value);
			size += value.byteLength;
		}
	} finally {
		await reader.cancel().catch(() => {});
	}
	const all = new Uint8Array(Math.min(size, max));
	let at = 0;
	for (const chunk of chunks) {
		const part = chunk.subarray(0, all.byteLength - at);
		all.set(part, at);
		at += part.byteLength;
		if (at >= all.byteLength) break;
	}
	return new TextDecoder().decode(all);
}

/** A marked refusal's code: the body's `code` when it is one of {@link MOUNT_FAILURE_CODES}, else `MOUNT_UNREACHABLE`. */
async function markedRefusal(response: Response): Promise<MountRefusal> {
	let code: unknown;
	try {
		code = response.body
			? (JSON.parse(await readAtMost(response.body, REFUSAL_BODY_MAX)) as { code?: unknown }).code
			: undefined;
	} catch {
		code = undefined;
	}
	return new MountRefusal(
		typeof code === 'string' && MOUNT_FAILURE_CODES.has(code as MountFailureCode)
			? (code as MountFailureCode)
			: 'MOUNT_UNREACHABLE'
	);
}

/**
 * The codes of the streams {@link watchStream} ended without their response, by the nonce it put in the JSON-RPC error
 * it wrote in their place. A nonce is never sent anywhere, so an instance cannot name one and choose a code. Each is
 * read once, when its call fails; one never read (the call was abandoned first) is dropped after {@link CUT_NONCE_MS}.
 */
const CUT_STREAMS = new Map<string, MountFailureCode>();

/** As long as a mounted call's own deadline: past it, no call is left to read its stream's nonce. */
const CUT_NONCE_MS = 60_000;

/**
 * The id of a body that is one `tools/call` or `tasks/*`, whose stream must end in its response. Only those: the SDK
 * reads a JSON-RPC error to `server/discover` or `initialize` as the era's answer, and a connection has its own deadline.
 */
function callIdOf(body: unknown): string | number | undefined {
	const { id, method } = requestOf(body);
	return (method === 'tools/call' || method === 'tasks/get' || method === 'tasks/cancel') &&
		(typeof id === 'string' || typeof id === 'number')
		? id
		: undefined;
}

/** A request body's `id` and `method`, when it is one JSON-RPC message; nothing otherwise. */
function requestOf(body: unknown): { id?: unknown; method?: unknown } {
	if (typeof body !== 'string') return {};
	try {
		const message = JSON.parse(body) as unknown;
		return typeof message === 'object' && message !== null && !Array.isArray(message)
			? (message as { id?: unknown; method?: unknown })
			: {};
	} catch {
		return {};
	}
}

/**
 * What a whole event is to the call whose id is `id`, read **with the SDK's own guards**, as its stream reader reads an
 * event: only a `message` event (or one with no type) is read; its data must parse as the SDK's `JSONRPCMessageSchema`
 * and be a result or an error response by `isJSONRPCResultResponse` and `isJSONRPCErrorResponse`. Such a response is
 * `own` when its id is the call's, and `foreign` otherwise: the SDK settles a response by a client-wide map of pending
 * requests, so another id's would settle another call. Anything else passes as it came, and the SDK reads it as before.
 */
function responseOf(
	type: string,
	data: string[],
	id: string | number
): 'own' | 'foreign' | undefined {
	if ((type !== '' && type !== 'message') || data.length === 0) return undefined;
	let message: unknown;
	try {
		message = parseJSONRPCMessage(JSON.parse(data.join('\n')));
	} catch {
		return undefined;
	}
	if (!isJSONRPCResultResponse(message) && !isJSONRPCErrorResponse(message)) return undefined;
	return (message as { id?: unknown }).id === id ? 'own' : 'foreign';
}

/**
 * A call's event stream, read up to {@link RESPONSE_MAX_BYTES}, which ends in its response. **Only whole events pass,
 * each ending in `\n`**: an event is held until the blank line that ends it, and its lines are passed on with `\n`
 * whatever ended them, so the SDK reads exactly the events read here and never part of one. A response to another id
 * never passes, nor a second one. **A stream that ends, breaks or passes the limit before its response** drops the event
 * it was in the middle of (WHATWG never dispatches an unended event) and ends here with one JSON-RPC error for the
 * request's id instead, so the SDK, which waits for a response on a stream that ends without one, fails the call at
 * once: `MOUNT_RESULT_INVALID` past the limit, `MOUNT_UNREACHABLE` for a cut stream (phase 6 specification, 8.1 step 15;
 * the relay cuts a stream past its own limit or deadline). Lines are split as WHATWG's server-sent events define them:
 * on `\r\n`, `\r` or `\n`, a `\n` after a `\r` that ended a chunk belonging to it. Each piece of text is searched
 * once, so a long line costs what its length does.
 */
function watchStream(
	body: ReadableStream<Uint8Array>,
	id: string | number,
	limit = RESPONSE_MAX_BYTES
): ReadableStream<Uint8Array> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	const encoder = new TextEncoder();
	const lineEnd = /\r|\n/g;
	let read = 0;
	/** The line being read, in the pieces that arrived; `afterCr` when the last piece ended a line on a `\r`. */
	let parts: string[] = [];
	let afterCr = false;
	/** The event being read: its lines, its `data` values and its type. */
	let lines: string[] = [];
	let data: string[] = [];
	let type = '';
	let answered = false;
	/** Set once the consumer cancels: nothing more is passed on, and no cut is recorded. */
	let cancelled = false;
	const ended = (): string => {
		const response = responseOf(type, data, id);
		const whole = lines;
		lines = [];
		data = [];
		type = '';
		if (whole.length === 0) return '';
		if (response === 'foreign' || (response === 'own' && answered)) return '';
		if (response === 'own') answered = true;
		return `${whole.join('\n')}\n\n`;
	};
	const line = (text: string): string => {
		if (text === '') return ended();
		lines.push(text);
		const colon = text.indexOf(':');
		const field = colon === -1 ? text : text.slice(0, colon);
		let value = colon === -1 ? '' : text.slice(colon + 1);
		if (value.startsWith(' ')) value = value.slice(1);
		if (field === 'data') data.push(value);
		else if (field === 'event') type = value;
		return '';
	};
	/** The whole events `text` completes, as text to pass on; the rest is held. */
	const scan = (text: string): string => {
		let out = '';
		let at = 0;
		// An empty piece (a zero-length chunk) keeps a `\r` waiting for its `\n`.
		if (afterCr && text.length > 0) {
			afterCr = false;
			if (text.startsWith('\n')) at = 1;
		}
		for (;;) {
			lineEnd.lastIndex = at;
			const end = lineEnd.exec(text);
			if (!end) {
				if (at < text.length) parts.push(text.slice(at));
				return out;
			}
			parts.push(text.slice(at, end.index));
			const whole = parts.join('');
			parts = [];
			at = end.index + 1;
			if (end[0] === '\r') {
				if (at === text.length) afterCr = true;
				else if (text[at] === '\n') at++;
			}
			out += line(whole);
		}
	};
	const finish = (
		controller: ReadableStreamDefaultController<Uint8Array>,
		code: MountFailureCode
	) => {
		if (cancelled) return;
		// The event the stream was in the middle of is never passed on, so nothing here completes an instance's event.
		// `crypto.randomUUID` needs a secure context, which the shell always is (`https:`, or `localhost`); without it the
		// stream just ends, and the call waits for its own deadline as it did before.
		const nonce = answered ? undefined : globalThis.crypto?.randomUUID?.();
		if (nonce !== undefined) {
			CUT_STREAMS.set(nonce, code);
			setTimeout(() => CUT_STREAMS.delete(nonce), CUT_NONCE_MS);
			const error = { code: -32000, message: code, data: { 'dev.loam/cut': nonce } };
			controller.enqueue(
				encoder.encode(`data: ${JSON.stringify({ jsonrpc: '2.0', id, error })}\n\n`)
			);
		}
		controller.close();
	};
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			for (;;) {
				let chunk: ReadableStreamReadResult<Uint8Array>;
				try {
					chunk = await reader.read();
				} catch {
					return finish(controller, 'MOUNT_UNREACHABLE');
				}
				if (chunk.done) {
					const rest = scan(decoder.decode());
					if (rest) controller.enqueue(encoder.encode(rest));
					return finish(controller, 'MOUNT_UNREACHABLE');
				}
				read += chunk.value.byteLength;
				if (read > limit) {
					await reader.cancel().catch(() => {});
					return finish(controller, 'MOUNT_RESULT_INVALID');
				}
				const whole = scan(decoder.decode(chunk.value, { stream: true }));
				if (whole) return controller.enqueue(encoder.encode(whole));
			}
		},
		async cancel(reason) {
			cancelled = true;
			await reader.cancel(reason).catch(() => {});
		},
	});
}

/** The code of a JSON-RPC error {@link watchStream} wrote for a cut stream, once; none for an instance's own error. */
function cutCode(error: { data?: unknown }): MountFailureCode | undefined {
	const nonce = (error.data as { 'dev.loam/cut'?: unknown } | undefined)?.['dev.loam/cut'];
	if (typeof nonce !== 'string') return undefined;
	const code = CUT_STREAMS.get(nonce);
	CUT_STREAMS.delete(nonce);
	return code;
}

/**
 * Every request of the transport on a static deployment. A server is untrusted, and the SDK reads each response
 * whole, and after `initialize` holds an event stream open with no deadline: a server could fill the tab's memory
 * with no person or command asking. So nothing reads past the limit, and phase 1, which uses no server push, opens
 * no such stream: 405 is how a server says it has none, and the SDK goes on without it (9.9). A call's event stream
 * that ends without its response fails the call at once ({@link watchStream}). The relay's mark is not read here: no
 * relay serves a static deployment, so a marked answer is an instance's or a proxy's, read as phase 1 reads it (#3837).
 */
export function boundedFetch(
	input: Parameters<typeof fetch>[0],
	init?: Parameters<typeof fetch>[1]
): Promise<Response> {
	return fetchBounded(input, init, false);
}

/**
 * {@link boundedFetch} on the hosted lane, whose route is `loam-host`'s relay (8.1): an answer the relay marked as its
 * own refusal is thrown as its code; its `message` and `suggestion` are never read.
 */
export function relayFetch(
	input: Parameters<typeof fetch>[0],
	init?: Parameters<typeof fetch>[1]
): Promise<Response> {
	return fetchBounded(input, init, true);
}

async function fetchBounded(
	input: Parameters<typeof fetch>[0],
	init: Parameters<typeof fetch>[1] | undefined,
	relay: boolean
): Promise<Response> {
	if ((init?.method ?? 'GET').toUpperCase() === 'GET') return new Response(null, { status: 405 });
	const response = await fetch(input, init);
	if (relay && response.headers.get(RELAY_REFUSAL) === '1') throw await markedRefusal(response);
	if (!response.body) return response;
	const id = callIdOf(init?.body);
	const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
	const answered = response.ok && response.status !== 202;
	if (id !== undefined && answered && type === 'text/event-stream')
		return new Response(watchStream(response.body, id), {
			status: response.status,
			headers: response.headers,
		});
	// An image's read may be larger, on the local lane alone (9.3's amendment): the hosted relay refuses one. Its larger
	// allowance is bound to its own id, so another id's response, which the SDK would settle as another call's, never
	// rides it past that call's limit (#4859's review).
	const request = requestOf(init?.body);
	if (
		!relay &&
		request.method === 'resources/read' &&
		(typeof request.id === 'string' || typeof request.id === 'number')
	) {
		if (answered && type === 'text/event-stream')
			return new Response(watchStream(response.body, request.id, RESOURCE_RESPONSE_MAX_BYTES), {
				status: response.status,
				headers: response.headers,
			});
		return ownResponse(response, request.id);
	}
	let read = 0;
	const limited = response.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				read += chunk.byteLength;
				if (read > RESPONSE_MAX_BYTES) {
					controller.error(new MountRefusal('MOUNT_RESULT_INVALID'));
				} else controller.enqueue(chunk);
			},
		})
	);
	return new Response(limited, { status: response.status, headers: response.headers });
}

/**
 * A `resources/read` answer that is not an event stream, read whole up to {@link RESOURCE_RESPONSE_MAX_BYTES}: when it
 * is an answer at all (2xx, not 202), it must be one JSON-RPC response for `id`, or it is refused.
 */
async function ownResponse(response: Response, id: string | number): Promise<Response> {
	const reader = (response.body as ReadableStream<Uint8Array>).getReader();
	const chunks: Uint8Array[] = [];
	let read = 0;
	for (;;) {
		const chunk = await reader.read();
		if (chunk.done) break;
		read += chunk.value.byteLength;
		if (read > RESOURCE_RESPONSE_MAX_BYTES) {
			await reader.cancel().catch(() => {});
			throw new MountRefusal('MOUNT_RESULT_INVALID');
		}
		chunks.push(chunk.value);
	}
	const body = await new Blob(chunks as BlobPart[]).arrayBuffer();
	if (response.ok && response.status !== 202) {
		let message: unknown;
		try {
			message = parseJSONRPCMessage(JSON.parse(new TextDecoder().decode(body)));
		} catch {
			throw new MountRefusal('MOUNT_RESULT_INVALID');
		}
		if (
			(!isJSONRPCResultResponse(message) && !isJSONRPCErrorResponse(message)) ||
			(message as { id?: unknown }).id !== id
		)
			throw new MountRefusal('MOUNT_RESULT_INVALID');
	}
	return new Response(body, { status: response.status, headers: response.headers });
}

const CLIENT = {
	clientName: 'loam',
	clientVersion: '1',
	mode: 'auto',
	rawToolsList: true,
	fetch: boundedFetch,
} as const;

/** The hosted lane's client: the same, reading the relay's mark. */
const RELAY_CLIENT = { ...CLIENT, fetch: relayFetch } as const;

/** The lazy second transport's options for MCP Tasks on modern era (Mail F8 §5.2). */
const TASKS_CLIENT = { ...CLIENT, mode: 'modern', tasks: true } as const;
const RELAY_TASKS_CLIENT = { ...RELAY_CLIENT, mode: 'modern', tasks: true } as const;

/** A refusal that says only its code. */
class MountRefusal extends Error {
	constructor(readonly code: MountFailureCode | 'HOST_LOAM_TASK_NOT_SUPPORTED') {
		super(code);
		this.name = 'MountRefusal';
	}
}

/** The HTTP status of the SDK's error: on `data` or `status`, or only in the message it wrote. */
function statusOf(cause: unknown): number | undefined {
	const { data, status, message } = (cause ?? {}) as {
		data?: { status?: unknown };
		status?: unknown;
		message?: unknown;
	};
	if (typeof data?.status === 'number') return data.status;
	if (typeof status === 'number') return status;
	const written = typeof message === 'string' ? /\bHTTP (\d{3})\b/.exec(message) : null;
	return written ? Number(written[1]) : undefined;
}

/** How far a `cause` chain is followed: the SDK wraps an error a few times at most. */
const CAUSE_DEPTH = 8;

/**
 * A `MountRefusal` on the error or anywhere on its `cause` chain, unchanged, so the SDK's wrapping never remaps the
 * relay's code to a status. Otherwise 401 and 403 are the credential, 413 is a request over the server's own limit, and
 * everything else cannot be told from an instance that is not there.
 */
export function refusalOf(cause: unknown): MountRefusal {
	let link: unknown = cause;
	for (let depth = 0; depth < CAUSE_DEPTH && link instanceof Error; depth++) {
		if (link instanceof MountRefusal) return link;
		link = (link as { cause?: unknown }).cause;
	}
	const status = statusOf(cause);
	return new MountRefusal(
		status === 401 || status === 403
			? 'MOUNT_UNAUTHORIZED'
			: status === 413
				? 'REQUEST_TOO_LARGE'
				: 'MOUNT_UNREACHABLE'
	);
}

export interface MountTransportOptions {
	/**
	 * Set only when the deployment is hosted, so the route is `loam-host`'s relay (8.1): its mark is read, and this, phase
	 * 3's 4.3 refresh at once (the one `server-call.ts`'s 401 also runs), is called when the relay itself refuses the
	 * session (`401` `UNAUTHORIZED` or `AGENT_CANNOT_SIGN_IN` under its mark), never on an instance's own answer. Unset,
	 * as on a static deployment, a marked answer is read as an instance's and nothing is refreshed (#3837).
	 */
	relay?: (() => void) | false | undefined;
	/** Whether the entry opts in to MCP Tasks (`tasks = true`, Mail F8 §5.2). Task methods are omitted unless `true`. */
	tasks?: boolean;
}

type TransportClass = new (
	url: string,
	options: StreamableHttpTransportOptions
) => Pick<StreamableHttpTransport, 'connect' | 'disconnect' | 'send' | 'protocolVersion'>;

export function createMountTransport(
	url: string,
	Transport: TransportClass = StreamableHttpTransport,
	options: MountTransportOptions = {}
): MountTransport {
	const transport = new Transport(url, options.relay ? RELAY_CLIENT : CLIENT);
	let id = 0;
	/** The relay ended this session (`MOUNT_SESSION_UNKNOWN`): the next request connects again before it sends (8.1, 16). */
	let reconnect = false;
	/** The version negotiated by the primary transport; the lazy task transport only opens on modern era (§5.2). */
	let negotiatedVersion: string | undefined;
	let resourcesSubscribe = false;
	let closed = false;
	const activeSubscriptions = new Set<AbortController>();
	let tasksTransport: InstanceType<TransportClass> | undefined;
	let tasksConnect: Promise<void> | undefined;
	let tasksAbort: AbortController | undefined;

	function resetTasks(): void {
		tasksAbort?.abort(new Error('Tasks transport reset'));
		tasksAbort = undefined;
		tasksTransport?.disconnect();
		tasksTransport = undefined;
		tasksConnect = undefined;
	}

	function awaitWithSignal(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
		if (!signal) return promise;
		if (signal.aborted) return Promise.reject(new MountRefusal('MOUNT_UNREACHABLE'));
		return new Promise<void>((resolve, reject) => {
			const onAbort = () => reject(new MountRefusal('MOUNT_UNREACHABLE'));
			signal.addEventListener('abort', onAbort, { once: true });
			promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
		});
	}

	/** The refusal for `cause`, after what it asks of the transport: a refresh, or a closed session. */
	function refused(cause: unknown): MountRefusal {
		const refusal = refusalOf(cause);
		if (refusal.code === 'UNAUTHORIZED' || refusal.code === 'AGENT_CANNOT_SIGN_IN') {
			if (options.relay) options.relay();
		} else if (refusal.code === 'MOUNT_SESSION_UNKNOWN') {
			// The SDK does not start a new session by itself, so the transport is closed and the next call reconnects.
			transport.disconnect();
			resetTasks();
			reconnect = true;
		}
		return refusal;
	}

	async function connect(
		signal?: AbortSignal
	): Promise<{ protocolVersion: string; resourcesSubscribe?: true }> {
		closed = false;
		resourcesSubscribe = false;
		resetTasks();
		try {
			await transport.connect(signal);
		} catch (cause) {
			throw refused(cause);
		}
		reconnect = false;
		// The port promises a version, and the AFD transport's can be undefined. A connection with none
		// negotiated did not finish a handshake, so what answered is not an MCP server.
		const { protocolVersion } = transport;
		if (protocolVersion === undefined) throw new MountRefusal('MOUNT_UNREACHABLE');
		negotiatedVersion = protocolVersion;
		// Modern HTTP (local and hosted relay, Decision S1 & S4 / #5068): read cached handshake capabilities
		// locally from `StreamableHttpTransport` without extra network traffic.
		if (Transport === StreamableHttpTransport && protocolVersion === MODERN_PROTOCOL_VERSION) {
			try {
				const init = await transport.send({
					jsonrpc: '2.0',
					id: 0,
					method: 'initialize',
				} as never);
				const caps = (
					init?.result as { capabilities?: { resources?: { subscribe?: unknown } } } | undefined
				)?.capabilities;
				resourcesSubscribe = caps?.resources?.subscribe === true;
			} catch {
				resourcesSubscribe = false;
			}
		}
		return {
			protocolVersion,
			...(resourcesSubscribe ? { resourcesSubscribe: true as const } : {}),
		};
	}

	/** Maps a JSON-RPC error response to a `MountRefusal` (Mail F8 §5.1). */
	function errorRefusal(
		error: { code?: unknown; data?: unknown },
		method: string,
		tasksExtension: boolean
	): MountRefusal {
		const cut = cutCode(error);
		if (cut !== undefined) return new MountRefusal(cut);
		if (error.code === -32602 && (method === 'tasks/get' || method === 'tasks/cancel')) {
			return new MountRefusal('MOUNT_TASK_UNKNOWN');
		}
		if (error.code === -32021 && method === 'tools/call' && !tasksExtension) {
			return new MountRefusal('MOUNT_TASK_REQUIRED');
		}
		return new MountRefusal('MOUNT_RESULT_INVALID');
	}

	async function sendOn(
		target: InstanceType<TransportClass>,
		method: string,
		params: unknown,
		signal: AbortSignal | undefined,
		tasksExtension: boolean
	): Promise<unknown> {
		let response: Awaited<ReturnType<StreamableHttpTransport['send']>>;
		try {
			response = await target.send({ jsonrpc: '2.0', id: ++id, method, params } as never, signal);
		} catch (cause) {
			throw refused(cause);
		}
		// A JSON-RPC error is an answer, and not a `CommandResult`. The server's text stays out of it. One that
		// `watchStream` wrote for a stream that ended without its response carries that stream's code.
		if (response.error) throw errorRefusal(response.error, method, tasksExtension);
		return response.result;
	}

	async function request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
		if (reconnect) await connect(signal);
		return sendOn(transport, method, params, signal, false);
	}

	/** Lazily opens the second modern-only `StreamableHttpTransport` with `tasks: true` (§5.2). */
	async function ensureTasksTransport(signal?: AbortSignal): Promise<InstanceType<TransportClass>> {
		if (signal?.aborted) throw new MountRefusal('MOUNT_UNREACHABLE');
		if (reconnect) await connect(signal);
		if (negotiatedVersion !== MODERN_PROTOCOL_VERSION) {
			throw new MountRefusal(
				negotiatedVersion === undefined ? 'MOUNT_UNREACHABLE' : 'HOST_LOAM_TASK_NOT_SUPPORTED'
			);
		}
		if (!tasksTransport) {
			const candidate = new Transport(url, options.relay ? RELAY_TASKS_CLIENT : TASKS_CLIENT);
			const abortController = new AbortController();
			const opening = candidate.connect(abortController.signal).then(
				() => {
					if (closed || tasksTransport !== candidate) {
						candidate.disconnect();
						if (tasksTransport === candidate) {
							tasksTransport = undefined;
							tasksConnect = undefined;
							tasksAbort = undefined;
						}
						throw new MountRefusal('MOUNT_UNREACHABLE');
					}
					if (candidate.protocolVersion !== MODERN_PROTOCOL_VERSION) {
						candidate.disconnect();
						if (tasksTransport === candidate) {
							tasksTransport = undefined;
							tasksConnect = undefined;
							tasksAbort = undefined;
						}
						throw new MountRefusal('HOST_LOAM_TASK_NOT_SUPPORTED');
					}
				},
				(cause) => {
					candidate.disconnect();
					if (tasksTransport === candidate) {
						tasksTransport = undefined;
						tasksConnect = undefined;
						tasksAbort = undefined;
					}
					throw refused(cause);
				}
			);
			// Prevent unhandled rejection when every awaiting caller aborted before `opening` settled.
			void opening.catch(() => {});
			tasksTransport = candidate;
			tasksConnect = opening;
			tasksAbort = abortController;
		}
		const target = tasksTransport;
		await awaitWithSignal(tasksConnect as Promise<void>, signal);
		return target;
	}

	async function requestTasks(
		method: string,
		params: unknown,
		signal?: AbortSignal
	): Promise<unknown> {
		const target = await ensureTasksTransport(signal);
		return sendOn(target, method, params, signal, true);
	}

	const taskMethods: Pick<MountTransport, 'callToolAsTask' | 'getTask' | 'cancelTask'> =
		options.tasks === true
			? {
					/** `MountTransportV4` (Mail F8 §5.1–§5.2): `tools/call` declaring the Tasks extension on the lazy second transport. */
					async callToolAsTask(name, args, signal, meta) {
						const raw = await requestTasks(
							'tools/call',
							{ name, arguments: args ?? {}, ...(meta ? { _meta: meta } : {}) },
							signal
						);
						if (
							typeof raw === 'object' &&
							raw !== null &&
							(raw as { resultType?: unknown }).resultType === 'task'
						) {
							return { task: raw as McpTaskInfo };
						}
						return { result: raw as McpToolCallResult };
					},
					async getTask(taskId, signal) {
						return (await requestTasks('tasks/get', { taskId }, signal)) as McpTaskState;
					},
					async cancelTask(taskId, signal) {
						const raw = await requestTasks('tasks/cancel', { taskId }, signal);
						return typeof raw === 'object' && raw !== null ? (raw as Partial<McpTaskState>) : {};
					},
				}
			: {};

	async function subscribeResources(
		uris: readonly string[],
		subOptions: MountResourceSubscribeOptions
	): Promise<MountResourceSubscription> {
		if (closed || negotiatedVersion !== MODERN_PROTOCOL_VERSION || !resourcesSubscribe) {
			throw new MountRefusal('MOUNT_METHOD_REFUSED');
		}
		if (subOptions.signal?.aborted) throw new MountRefusal('MOUNT_UNREACHABLE');
		const sentId = ++id;
		const streamAbort = new AbortController();
		activeSubscriptions.add(streamAbort);
		const onCallerAbort = () => streamAbort.abort();
		subOptions.signal?.addEventListener('abort', onCallerAbort, { once: true });

		let callerClosed = false;
		const stopStream = () => {
			callerClosed = true;
			activeSubscriptions.delete(streamAbort);
			streamAbort.abort();
		};

		const body = JSON.stringify({
			jsonrpc: '2.0',
			id: sentId,
			method: 'subscriptions/listen',
			params: {
				notifications: { resourceSubscriptions: [...uris] },
				_meta: { ...(subOptions.meta ?? {}), ...MODERN_LISTEN_META },
			},
		});

		let response: Response;
		try {
			response = await fetch(url, {
				method: 'POST',
				headers: {
					Accept: 'text/event-stream, application/json',
					'Content-Type': 'application/json',
					'MCP-Protocol-Version': MODERN_PROTOCOL_VERSION,
					'Mcp-Method': 'subscriptions/listen',
				},
				body,
				signal: streamAbort.signal,
			});
		} catch {
			subOptions.signal?.removeEventListener('abort', onCallerAbort);
			activeSubscriptions.delete(streamAbort);
			throw new MountRefusal('MOUNT_UNREACHABLE');
		}

		if (options.relay && response.headers.get(RELAY_REFUSAL) === '1') {
			subOptions.signal?.removeEventListener('abort', onCallerAbort);
			const refusal = await markedRefusal(response);
			stopStream();
			throw refused(refusal);
		}
		if (response.status === 401 || response.status === 403) {
			subOptions.signal?.removeEventListener('abort', onCallerAbort);
			stopStream();
			throw new MountRefusal('MOUNT_UNAUTHORIZED');
		}
		if (response.status === 413) {
			subOptions.signal?.removeEventListener('abort', onCallerAbort);
			stopStream();
			throw new MountRefusal('REQUEST_TOO_LARGE');
		}
		if (!response.ok || !response.body) {
			subOptions.signal?.removeEventListener('abort', onCallerAbort);
			stopStream();
			throw new MountRefusal('MOUNT_UNREACHABLE');
		}

		const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
		if (contentType !== 'text/event-stream') {
			subOptions.signal?.removeEventListener('abort', onCallerAbort);
			let code: MountFailureCode = 'MOUNT_RESULT_INVALID';
			if (contentType === 'application/json') {
				try {
					const raw = await readAtMost(response.body, SUBSCRIPTION_EVENT_MAX_BYTES);
					const parsed = JSON.parse(raw) as { error?: { code?: unknown } } | null;
					if (parsed?.error?.code === -32603) code = 'MOUNT_LIMIT';
				} catch {
					// Malformed JSON stays MOUNT_RESULT_INVALID.
				}
			} else {
				await response.body.cancel().catch(() => {});
			}
			stopStream();
			throw new MountRefusal(code);
		}

		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let lineParts: string[] = [];
		let eventBytes = 0;
		let afterCr = false;
		let dataLines: string[] = [];
		let eventType = '';
		let settled = false;
		let graceful = false;
		let acknowledged: string[] | undefined;

		let resolveAck!: (list: string[]) => void;
		let rejectAck!: (error: MountRefusal) => void;
		const ackPromise = new Promise<string[]>((resolve, reject) => {
			resolveAck = resolve;
			rejectAck = reject;
		});

		const dispatchEvent = (): 'stop' | 'continue' => {
			const type = eventType;
			const data = dataLines;
			eventType = '';
			dataLines = [];
			eventBytes = 0;
			if ((type !== '' && type !== 'message') || data.length === 0) return 'continue';
			let message: unknown;
			try {
				message = JSON.parse(data.join('\n'));
			} catch {
				return 'stop';
			}
			if (typeof message !== 'object' || message === null || Array.isArray(message)) {
				return 'continue';
			}
			const record = message as {
				id?: unknown;
				method?: unknown;
				params?: unknown;
				result?: unknown;
				error?: { code?: unknown } | unknown;
			};
			if (record.id === sentId && record.method === undefined) {
				if (record.error !== undefined) {
					if (!settled) {
						settled = true;
						const rpcCode =
							typeof record.error === 'object' && record.error !== null
								? (record.error as { code?: unknown }).code
								: undefined;
						rejectAck(
							new MountRefusal(rpcCode === -32603 ? 'MOUNT_LIMIT' : 'MOUNT_RESULT_INVALID')
						);
					}
					return 'stop';
				}
				if (record.result !== undefined) {
					if (!settled) {
						settled = true;
						rejectAck(new MountRefusal('MOUNT_RESULT_INVALID'));
					} else {
						graceful = true;
					}
					return 'stop';
				}
			}
			if (typeof record.method === 'string' && record.id === undefined) {
				const params =
					typeof record.params === 'object' && record.params !== null
						? (record.params as Record<string, unknown>)
						: undefined;
				const meta =
					typeof params?._meta === 'object' && params._meta !== null
						? (params._meta as Record<string, unknown>)
						: undefined;
				if (!settled && record.method === 'notifications/subscriptions/acknowledged') {
					if (meta?.[SUBSCRIPTION_ID_META_KEY] !== sentId) return 'continue';
					const notifications =
						typeof params?.notifications === 'object' && params.notifications !== null
							? (params.notifications as { resourceSubscriptions?: unknown })
							: undefined;
					const list = Array.isArray(notifications?.resourceSubscriptions)
						? notifications.resourceSubscriptions.filter(
								(item): item is string => typeof item === 'string'
							)
						: [];
					settled = true;
					if (list.length === 0) {
						rejectAck(new MountRefusal('MOUNT_RESULT_INVALID'));
						return 'stop';
					}
					acknowledged = list;
					resolveAck(list);
					return 'continue';
				}
				if (settled && record.method === 'notifications/resources/updated') {
					const uri = params?.uri;
					const subId = meta?.[SUBSCRIPTION_ID_META_KEY];
					// RS2: every modern update MUST carry the exact listen request ID.
					if (typeof uri === 'string' && subId === sentId && !callerClosed) {
						subOptions.onUpdate(uri);
					}
				}
			}
			return 'continue';
		};

		const processLine = (text: string): 'stop' | 'continue' => {
			if (text === '') return dispatchEvent();
			const colon = text.indexOf(':');
			const field = colon === -1 ? text : text.slice(0, colon);
			let value = colon === -1 ? '' : text.slice(colon + 1);
			if (value.startsWith(' ')) value = value.slice(1);
			if (field === 'data') dataLines.push(value);
			else if (field === 'event') eventType = value;
			return 'continue';
		};

		const pump = (async () => {
			try {
				for (;;) {
					const chunk = await reader.read();
					if (chunk.done) {
						const tail = decoder.decode();
						if (tail.length > 0) {
							lineParts.push(tail);
						}
						if (lineParts.length > 0) {
							processLine(lineParts.join(''));
							lineParts = [];
						}
						dispatchEvent();
						break;
					}
					const bytes = chunk.value;
					let at = 0;
					if (afterCr && bytes.byteLength > 0) {
						afterCr = false;
						if (bytes[0] === 0x0a) at = 1;
					}
					let stopped = false;
					while (at < bytes.byteLength) {
						let end = at;
						while (end < bytes.byteLength && bytes[end] !== 0x0a && bytes[end] !== 0x0d) {
							end++;
						}
						const sliceLen = end - at;
						const hasTerm = end < bytes.byteLength;
						let termLen = 0;
						if (hasTerm) {
							if (bytes[end] === 0x0d) {
								if (end + 1 < bytes.byteLength && bytes[end + 1] === 0x0a) termLen = 2;
								else {
									termLen = 1;
									if (end + 1 === bytes.byteLength) afterCr = true;
								}
							} else {
								termLen = 1;
							}
						}
						// Count bytes strictly within the current in-progress SSE event (independent of network chunking).
						eventBytes += sliceLen + termLen;
						if (eventBytes > SUBSCRIPTION_EVENT_MAX_BYTES) {
							if (!settled) {
								settled = true;
								rejectAck(new MountRefusal('MOUNT_RESULT_INVALID'));
							}
							stopped = true;
							break;
						}
						if (sliceLen > 0) {
							lineParts.push(decoder.decode(bytes.subarray(at, end), { stream: true }));
						}
						at = end + termLen;
						if (hasTerm) {
							const flush = decoder.decode();
							if (flush.length > 0) lineParts.push(flush);
							const whole = lineParts.join('');
							lineParts = [];
							if (processLine(whole) === 'stop') {
								stopped = true;
								break;
							}
						}
					}
					if (stopped) {
						await reader.cancel().catch(() => {});
						break;
					}
				}
			} catch {
				if (!settled) {
					settled = true;
					rejectAck(new MountRefusal('MOUNT_UNREACHABLE'));
				}
			} finally {
				await reader.cancel().catch(() => {});
				activeSubscriptions.delete(streamAbort);
				if (!settled) {
					settled = true;
					rejectAck(new MountRefusal('MOUNT_UNREACHABLE'));
				} else if (acknowledged !== undefined && !callerClosed) {
					subOptions.onClose({ graceful });
				}
			}
		})();
		void pump.catch(() => {});

		try {
			const ackList = await ackPromise;
			subOptions.signal?.removeEventListener('abort', onCallerAbort);
			return {
				acknowledged: ackList,
				async close() {
					stopStream();
					await reader.cancel().catch(() => {});
				},
			};
		} catch (error) {
			subOptions.signal?.removeEventListener('abort', onCallerAbort);
			stopStream();
			throw error;
		}
	}

	return {
		connect,
		listTools(signal) {
			return collectListedTools(
				(cursor) =>
					request('tools/list', cursor !== undefined ? { cursor } : {}, signal) as Promise<{
						tools?: unknown;
						nextCursor?: unknown;
					} | null>,
				signal
			);
		},
		/** A command's call carries the kernel's `_meta`, its scope; discovery's carry none (phase 2, 9.2). */
		async callTool(name, args, signal, meta) {
			return (await request(
				'tools/call',
				{ name, arguments: args ?? {}, ...(meta ? { _meta: meta } : {}) },
				signal
			)) as McpToolCallResult;
		},
		...taskMethods,
		/**
		 * `MountTransportV3` (phase 5 specification, 9.3): the server's resources, for `shell-open`'s mounted view, which the
		 * kernel bounds. The hosted relay forwards both only for an instance whose entry says `views = true` (phase 6's 8.1).
		 */
		async listResources(signal) {
			return listedResources(await request('resources/list', {}, signal));
		},
		/** The templates a mounted view reads its instance's images by (9.3's amendment for #4859), which the kernel bounds. */
		async listResourceTemplates(signal) {
			return listedTemplates(await request('resources/templates/list', {}, signal));
		},
		/** A view's `text`, or an image's base64 `blob`, read up to {@link RESOURCE_RESPONSE_MAX_BYTES} on this lane. */
		async readResource(uri, signal) {
			return readContents(await request('resources/read', { uri }, signal));
		},
		subscribeResources,
		/**
		 * `disconnect()` is synchronous, and sends nothing: the SDK 2.4.0 client's `close()` does not call
		 * `terminateSession()`, so no session `DELETE` leaves the page. On the hosted lane the relay ends an idle
		 * upstream session itself (phase 6 specification, 8.1 step 16). This resolves when no further call can go out.
		 */
		close() {
			closed = true;
			reconnect = false;
			negotiatedVersion = undefined;
			resourcesSubscribe = false;
			for (const controller of activeSubscriptions) controller.abort();
			activeSubscriptions.clear();
			resetTasks();
			transport.disconnect();
			return Promise.resolve();
		},
	};
}

/**
 * The chunk's two transports as stage B's port calls them, built here rather than in first paint: a web transport given
 * the relay's session refresh only when `loam-host` serves the deployment (#3837), and the desktop's given the captured
 * IPC, when the page has one.
 */
export function mountPorts(refresh: () => void, invoke?: DesktopInvoke | null) {
	return {
		createMountTransport: (url: string, relayed?: boolean, tasks?: boolean) =>
			createMountTransport(url, undefined, {
				relay: relayed && refresh,
				...(tasks !== undefined ? { tasks } : {}),
			}),
		createDesktopMountTransport: (
			instance: string,
			options?: {
				era?: 'modern';
				approvals?: boolean;
				tasks?: boolean;
				transport?: 'http' | 'stdio';
			}
		) =>
			createDesktopMountTransport(
				instance,
				invoke === undefined ? options : { ...options, invoke }
			),
	};
}
