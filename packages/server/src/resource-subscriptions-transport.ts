/**
 * @fileoverview HTTP SSE and dual-era stdio transport bindings for AFD's MCP resource
 * subscriptions (`spec/resource-subscriptions.md`, RS2–RS5):
 *
 * - Streamable HTTP (`POST /mcp`, `2026-07-28`): intercepts `subscriptions/listen`, writes SSE
 *   frames (`notifications/subscriptions/acknowledged`, `notifications/resources/updated`,
 *   `: keepalive`, and graceful `SubscriptionsListenResult`), enforces `maxPendingEvents`
 *   backpressure abort on slow readers, and releases slots immediately on abort/close.
 * - Dual-era stdio: wraps the underlying `Transport` before `serveStdio` so modern `2026-07-28`
 *   `subscriptions/listen` / `notifications/cancelled` and legacy `2025-11-25`
 *   `resources/subscribe` / `resources/unsubscribe` run on the shared {@link ResourceSubscriptionHub}
 *   with bounded outbound queues and immediate slot release on EOF/disconnect.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { CLIENT_CAPABILITIES_META_KEY, type Transport } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { isJsonContent, prereadBody, readBodyBytes, setPrereadBody } from './http-security.js';
import type { AuthLayer } from './mcp-auth.js';
import { requestContextValues } from './request-context.js';
import type {
	AdmittedSubscriptionHandle,
	JsonRpcId,
	LegacyStdioConnection,
	ResourceSubscriptionHub,
	SubscriptionAdmissionRefusal,
	SubscriptionSink,
} from './resource-subscriptions.js';
import type { CreateRequestContext } from './server-types.js';

const MODERN_PROTOCOL_VERSION = '2026-07-28';
const PROTOCOL_VERSION_META_KEY = 'io.modelcontextprotocol/protocolVersion';
const SUBSCRIPTION_ID_META_KEY = 'io.modelcontextprotocol/subscriptionId';
const SERVER_INFO_META_KEY = 'io.modelcontextprotocol/serverInfo';
const KEEPALIVE_INTERVAL_MS = 30_000;

export interface HttpListenDeps {
	readonly hub: ResourceSubscriptionHub;
	readonly maxBodyBytes: number;
	readonly auth?: AuthLayer;
	readonly createContext?: CreateRequestContext;
	readonly devMode: boolean;
	readonly report: (error: unknown) => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
	return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
	const raw = req.headers[name];
	if (Array.isArray(raw)) return raw[0];
	return raw;
}

function acceptsEventStream(req: IncomingMessage): boolean {
	const accept = headerValue(req, 'accept');
	if (!accept) return false;
	for (const part of accept.split(',')) {
		const media = part.split(';')[0]?.trim().toLowerCase();
		if (media === 'text/event-stream' || media === '*/*' || media === 'text/*') {
			return true;
		}
	}
	return false;
}

function hasModernEnvelope(params: unknown): boolean {
	if (!isPlainObject(params)) return false;
	const meta = params._meta;
	if (!isPlainObject(meta)) return false;
	return (
		meta[PROTOCOL_VERSION_META_KEY] === MODERN_PROTOCOL_VERSION &&
		isPlainObject(meta[CLIENT_CAPABILITIES_META_KEY])
	);
}

function ackMessage(id: JsonRpcId, uris: readonly string[]) {
	return {
		jsonrpc: '2.0' as const,
		method: 'notifications/subscriptions/acknowledged',
		params: {
			notifications: {
				resourceSubscriptions: [...uris],
			},
			_meta: {
				[SUBSCRIPTION_ID_META_KEY]: id,
			},
		},
	};
}

function modernUpdateMessage(id: JsonRpcId, uri: string) {
	return {
		jsonrpc: '2.0' as const,
		method: 'notifications/resources/updated',
		params: {
			uri,
			_meta: {
				[SUBSCRIPTION_ID_META_KEY]: id,
			},
		},
	};
}

function legacyUpdateMessage(uri: string) {
	return {
		jsonrpc: '2.0' as const,
		method: 'notifications/resources/updated',
		params: { uri },
	};
}

function listenCompleteMessage(
	id: JsonRpcId,
	serverInfo: { readonly name: string; readonly version: string }
) {
	return {
		jsonrpc: '2.0' as const,
		id,
		result: {
			resultType: 'complete',
			_meta: {
				[SUBSCRIPTION_ID_META_KEY]: id,
				[SERVER_INFO_META_KEY]: { name: serverInfo.name, version: serverInfo.version },
			},
		},
	};
}

function sseFrame(payload: unknown): string {
	return `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
}

function writeJsonRpcError(
	res: ServerResponse,
	status: number,
	id: JsonRpcId | null,
	code: number,
	message: string,
	data?: Record<string, unknown>
): void {
	if (res.writableEnded || res.destroyed) return;
	res.writeHead(status, { 'Content-Type': 'application/json' });
	res.end(
		JSON.stringify({
			jsonrpc: '2.0',
			id,
			error: {
				code,
				message,
				...(data !== undefined ? { data } : {}),
			},
		})
	);
}

function writeRefusal(
	res: ServerResponse,
	id: JsonRpcId,
	refusal: SubscriptionAdmissionRefusal
): void {
	if (res.writableEnded || res.destroyed) return;
	if (refusal.kind === 'http-auth') {
		res.writeHead(refusal.status, {
			'Content-Type': 'application/json',
			...(refusal.challenge ? { 'WWW-Authenticate': refusal.challenge } : {}),
		});
		res.end(JSON.stringify(refusal.body));
		return;
	}
	writeJsonRpcError(res, 200, id, refusal.code, refusal.message, refusal.data);
}

/**
 * Intercept modern HTTP `POST /mcp` `subscriptions/listen` requests when the server opted into
 * `resourceSubscriptions`. Once a request targets `subscriptions/listen` via `Mcp-Method`, every
 * refusal is answered locally so nothing can ever fall through to the SDK's built-in listenRouter.
 */
export async function handleHttpListen(
	req: IncomingMessage,
	res: ServerResponse,
	deps: HttpListenDeps
): Promise<boolean> {
	if (req.method !== 'POST') return false;
	const rawMethodHeader = req.headers['mcp-method'];
	const methodValues = Array.isArray(rawMethodHeader)
		? rawMethodHeader.map((v) => v.trim())
		: rawMethodHeader !== undefined
			? [rawMethodHeader.trim()]
			: [];
	if (!methodValues.includes('subscriptions/listen')) return false;

	if (methodValues.length > 1) {
		writeJsonRpcError(res, 400, null, -32600, 'Duplicate Mcp-Method header');
		return true;
	}
	if (!isJsonContent(req)) {
		writeJsonRpcError(res, 415, null, -32600, 'Content-Type must be application/json');
		return true;
	}
	if (headerValue(req, 'mcp-protocol-version')?.trim() !== MODERN_PROTOCOL_VERSION) {
		writeJsonRpcError(
			res,
			400,
			null,
			-32020,
			`MCP-Protocol-Version must be ${MODERN_PROTOCOL_VERSION} for subscriptions/listen`
		);
		return true;
	}
	if (headerValue(req, 'mcp-name') !== undefined) {
		writeJsonRpcError(
			res,
			400,
			null,
			-32600,
			'Mcp-Name header is not allowed on subscriptions/listen'
		);
		return true;
	}
	if (!acceptsEventStream(req)) {
		writeJsonRpcError(
			res,
			406,
			null,
			-32600,
			'Accept header must include text/event-stream for subscriptions/listen'
		);
		return true;
	}

	let body = prereadBody(req);
	if (!body) {
		const read = await readBodyBytes(req, deps.maxBodyBytes);
		if (!read) {
			writeJsonRpcError(res, 413, null, -32000, 'Request body is too large');
			return true;
		}
		body = read;
		setPrereadBody(req, body);
	}
	if (body.length > deps.maxBodyBytes) {
		writeJsonRpcError(res, 413, null, -32000, 'Request body is too large');
		return true;
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(body.toString('utf8'));
	} catch {
		writeJsonRpcError(res, 400, null, -32700, 'Parse error');
		return true;
	}
	if (
		!isPlainObject(parsed) ||
		parsed.jsonrpc !== '2.0' ||
		parsed.method !== 'subscriptions/listen' ||
		!isJsonRpcId(parsed.id)
	) {
		writeJsonRpcError(
			res,
			400,
			isPlainObject(parsed) && isJsonRpcId(parsed.id) ? parsed.id : null,
			-32600,
			'Invalid subscriptions/listen JSON-RPC request'
		);
		return true;
	}
	if (!hasModernEnvelope(parsed.params)) {
		writeJsonRpcError(
			res,
			400,
			parsed.id,
			-32020,
			`subscriptions/listen requires a ${MODERN_PROTOCOL_VERSION} _meta envelope`
		);
		return true;
	}

	const id = parsed.id;
	const auth = deps.auth;
	const view = auth?.viewFor(req);
	const isHostAdmitted = auth?.isHostAdmitted(req) === true;
	const bearerChallenge =
		auth && !isHostAdmitted
			? {
					invalidTokenChallenge: auth.protectedResource.unauthorizedChallenge(true),
					invalidTokenBody: auth.protectedResource.unauthorizedBody(),
					forbiddenChallenge: (missing: readonly string[]) =>
						auth.protectedResource.forbiddenChallenge(missing),
					forbiddenBody: (missing: readonly string[]) =>
						auth.protectedResource.forbiddenBody(missing),
				}
			: undefined;

	// When `auth` is not configured, run `createContext` up front so host-supplied `credentials`
	// participate in Step 1 (expiry), Step 3 (Decision S2) and Step 4 (per-principal quota).
	// When `auth` IS configured, defer `createContext` via `resolveTrustedValues` until Step 1 passes.
	let trustedValues: Record<string, unknown> | undefined;
	let hostCredentials: unknown;
	if (!deps.auth && deps.createContext) {
		try {
			trustedValues = await requestContextValues(deps.createContext, req, undefined);
			if (trustedValues.credentials !== undefined && trustedValues.credentials !== null) {
				hostCredentials = trustedValues.credentials;
			}
		} catch (error) {
			deps.report(error);
			writeJsonRpcError(
				res,
				200,
				id,
				-32603,
				deps.devMode && error instanceof Error ? error.message : 'Internal error'
			);
			return true;
		}
	}

	let resolveStreamDone!: () => void;
	const streamDone = new Promise<void>((resolve) => {
		resolveStreamDone = resolve;
	});

	const outcome = await deps.hub.admitListen({
		transport: 'http',
		id,
		params: parsed.params,
		view,
		credentials: hostCredentials,
		bearerChallenge,
		trustedValues,
		resolveTrustedValues:
			auth && deps.createContext
				? () => requestContextValues(deps.createContext, req, auth.credentialsFor(req))
				: undefined,
		attachSink: (handle) => createHttpSseSink(res, handle, deps.hub.serverInfo, resolveStreamDone),
	});

	if (!outcome.ok) {
		writeRefusal(res, id, outcome.refusal);
		return true;
	}

	await streamDone;
	return true;
}

function createHttpSseSink(
	res: ServerResponse,
	handle: AdmittedSubscriptionHandle,
	serverInfo: { readonly name: string; readonly version: string },
	onDone: () => void
): SubscriptionSink {
	let closed = false;
	let backpressured = false;
	const pending: string[] = [];
	let keepalive: ReturnType<typeof setInterval> | undefined;

	const finish = () => {
		if (closed) return;
		closed = true;
		if (keepalive !== undefined) {
			clearInterval(keepalive);
			keepalive = undefined;
		}
		pending.length = 0;
		res.off('close', onDisconnect);
		res.off('drain', flush);
		handle.release();
		onDone();
	};

	if (res.destroyed || res.writableEnded) {
		closed = true;
		handle.release();
		onDone();
		return {
			sendUpdate() {},
			terminate() {},
		};
	}

	const onDisconnect = () => {
		finish();
	};

	const flush = () => {
		if (closed || res.destroyed || res.writableEnded) return;
		backpressured = false;
		while (pending.length > 0) {
			const frame = pending.shift() as string;
			if (!res.write(frame)) {
				backpressured = true;
				res.once('drain', flush);
				return;
			}
		}
	};

	res.once('close', onDisconnect);

	res.writeHead(200, {
		'Content-Type': 'text/event-stream',
		'Cache-Control': 'no-cache, no-transform',
		Connection: 'keep-alive',
		'X-Accel-Buffering': 'no',
	});
	res.flushHeaders();

	// Emit acknowledgment immediately before the subscriber joins the hub's active set (RS2).
	const ackOk = res.write(sseFrame(ackMessage(handle.id, handle.uris)));
	if (!ackOk) {
		backpressured = true;
		res.once('drain', flush);
	}

	if (!closed) {
		keepalive = setInterval(() => {
			if (!closed && !backpressured && !res.destroyed && !res.writableEnded) {
				if (!res.write(': keepalive\n\n')) {
					backpressured = true;
					res.once('drain', flush);
				}
			}
		}, KEEPALIVE_INTERVAL_MS);
		keepalive.unref?.();
	}

	return {
		sendUpdate(uri: string) {
			if (closed || res.destroyed || res.writableEnded) return;
			const frame = sseFrame(modernUpdateMessage(handle.id, uri));
			if (!backpressured && pending.length === 0) {
				if (!res.write(frame)) {
					backpressured = true;
					res.once('drain', flush);
				}
				return;
			}
			// RS5 slow-reader backpressure: drop overflow, abort stream without graceful result, release slot.
			if (pending.length >= handle.maxPendingEvents) {
				finish();
				if (!res.destroyed) res.destroy();
				return;
			}
			pending.push(frame);
		},
		terminate(graceful: boolean) {
			if (closed) return;
			const canWrite = !res.destroyed && !res.writableEnded;
			finish();
			if (!canWrite) return;
			if (graceful) {
				res.write(sseFrame(listenCompleteMessage(handle.id, serverInfo)));
				res.end();
			} else {
				res.destroy();
			}
		},
	};
}

function idKey(id: JsonRpcId): string {
	return typeof id === 'number' ? `n:${id}` : `s:${id}`;
}

interface QueuedStdioSink {
	readonly sink: SubscriptionSink;
	enqueueInitial(message: unknown): void;
	closeLocal(): void;
}

function createQueuedStdioSink(
	transport: Transport,
	maxPendingEvents: number,
	formatUpdate: (uri: string) => unknown,
	formatComplete: (() => unknown) | undefined,
	onOverflow: () => void,
	report: (error: unknown) => void
): QueuedStdioSink {
	let closed = false;
	let inFlight = false;
	const pending: unknown[] = [];

	const pump = () => {
		if (inFlight || closed) return;
		const next = pending.shift();
		if (next === undefined) return;
		inFlight = true;
		transport
			.send(next as never)
			.catch((error) => {
				report(error);
			})
			.finally(() => {
				inFlight = false;
				if (!closed && pending.length > 0) pump();
			});
	};

	return {
		enqueueInitial(message: unknown) {
			if (closed) return;
			pending.push(message);
			pump();
		},
		closeLocal() {
			closed = true;
			pending.length = 0;
		},
		sink: {
			sendUpdate(uri: string) {
				if (closed) return;
				if (inFlight && pending.length >= maxPendingEvents) {
					closed = true;
					pending.length = 0;
					onOverflow();
					return;
				}
				pending.push(formatUpdate(uri));
				pump();
			},
			terminate(graceful: boolean) {
				if (closed) return;
				closed = true;
				pending.length = 0;
				if (graceful && formatComplete) {
					transport.send(formatComplete() as never).catch((error) => {
						report(error);
					});
				}
			},
		},
	};
}

/**
 * Wrap a stdio `Transport` before `serveStdio` so AFD handles modern `2026-07-28`
 * `subscriptions/listen` + `notifications/cancelled` and legacy `2025-11-25`
 * `resources/subscribe` + `resources/unsubscribe` on the shared {@link ResourceSubscriptionHub}.
 */
export function wrapStdioTransportForSubscriptions(
	hub: ResourceSubscriptionHub,
	transport: Transport | undefined,
	report: (error: unknown) => void
): Transport {
	const inner: Transport = transport ?? new StdioServerTransport();
	// Mirrors `serveStdio` era negotiation: `server/discover` enters `probe` so a subsequent
	// 2025 `initialize` (or any claim-less opening message) cleanly pins `legacy`.
	let era: 'unknown' | 'probe' | 'modern' | 'legacy' = 'unknown';
	let transportClosed = false;

	const modernActive = new Map<
		string,
		{ readonly handle: AdmittedSubscriptionHandle; readonly queued: QueuedStdioSink }
	>();
	const modernPending = new Set<string>();
	const modernCancelled = new Set<string>();
	let legacyConn: LegacyStdioConnection | undefined;
	let legacyQueued: QueuedStdioSink | undefined;

	const releaseAll = () => {
		transportClosed = true;
		modernPending.clear();
		modernCancelled.clear();
		for (const entry of modernActive.values()) {
			entry.queued.closeLocal();
			entry.handle.release();
		}
		modernActive.clear();
		if (legacyConn) {
			legacyQueued?.closeLocal();
			hub.closeLegacyStdioConnection(legacyConn);
			legacyConn = undefined;
			legacyQueued = undefined;
		}
	};

	const sendRaw = (message: unknown) => {
		inner.send(message as never).catch(report);
	};

	const sendRpcError = (id: JsonRpcId, refusal: SubscriptionAdmissionRefusal) => {
		if (refusal.kind === 'rpc-error') {
			sendRaw({
				jsonrpc: '2.0',
				id,
				error: {
					code: refusal.code,
					message: refusal.message,
					...(refusal.data !== undefined ? { data: refusal.data } : {}),
				},
			});
			return;
		}
		sendRaw({
			jsonrpc: '2.0',
			id,
			error: { code: -32600, message: 'Unauthorized' },
		});
	};

	let downstreamOnMessage: Transport['onmessage'];
	let downstreamOnClose: Transport['onclose'];
	let downstreamOnError: Transport['onerror'];

	const interceptMessage: NonNullable<Transport['onmessage']> = (message, extra) => {
		const raw = message as unknown as Record<string, unknown>;
		const method = typeof raw.method === 'string' ? raw.method : undefined;

		if ((era === 'unknown' || era === 'probe') && method !== undefined) {
			const modern = hasModernEnvelope(raw.params);
			if (method === 'server/discover' && modern) {
				era = 'probe';
			} else if (!modern) {
				era = 'legacy';
			} else {
				era = 'modern';
			}
		}

		if (method === 'subscriptions/listen' && era !== 'legacy' && isJsonRpcId(raw.id)) {
			const id = raw.id;
			const key = idKey(id);
			if (modernActive.has(key) || modernPending.has(key)) {
				sendRaw({
					jsonrpc: '2.0',
					id,
					error: { code: -32602, message: 'Duplicate active subscriptions/listen request id' },
				});
				return;
			}
			modernPending.add(key);
			void (async () => {
				try {
					const outcome = await hub.admitListen({
						transport: 'stdio',
						id,
						params: raw.params,
						attachSink: (handle) => {
							if (transportClosed || modernCancelled.has(key)) {
								handle.release();
								return { sendUpdate() {}, terminate() {} };
							}
							const queued = createQueuedStdioSink(
								inner,
								handle.maxPendingEvents,
								(uri) => modernUpdateMessage(id, uri),
								() => listenCompleteMessage(id, hub.serverInfo),
								() => {
									modernActive.delete(key);
									handle.release();
								},
								report
							);
							modernActive.set(key, { handle, queued });
							// Queue ack strictly before the subscriber joins the active set (RS2).
							queued.enqueueInitial(ackMessage(id, handle.uris));
							return {
								sendUpdate: (uri) => queued.sink.sendUpdate(uri),
								terminate: (graceful) => {
									modernActive.delete(key);
									queued.sink.terminate(graceful);
								},
							};
						},
					});
					if (!outcome.ok && !transportClosed && !modernCancelled.has(key)) {
						sendRpcError(id, outcome.refusal);
					}
				} finally {
					modernPending.delete(key);
					modernCancelled.delete(key);
				}
			})();
			return;
		}

		if (
			method === 'notifications/cancelled' &&
			isPlainObject(raw.params) &&
			isJsonRpcId(raw.params.requestId)
		) {
			const key = idKey(raw.params.requestId);
			const active = modernActive.get(key);
			if (active) {
				modernActive.delete(key);
				active.queued.closeLocal();
				active.handle.release();
				return;
			}
			if (modernPending.has(key)) {
				modernCancelled.add(key);
				return;
			}
		}

		if (era === 'legacy' && method === 'resources/subscribe' && isJsonRpcId(raw.id)) {
			const id = raw.id;
			if (!legacyConn) {
				const queued = createQueuedStdioSink(
					inner,
					hub.config.maxPendingEvents,
					(uri) => legacyUpdateMessage(uri),
					undefined,
					() => {
						if (legacyConn) {
							hub.closeLegacyStdioConnection(legacyConn);
							legacyConn = undefined;
							legacyQueued = undefined;
						}
					},
					report
				);
				legacyQueued = queued;
				legacyConn = hub.createLegacyStdioConnection(queued.sink);
			}
			const conn = legacyConn;
			void hub.admitLegacyStdioSubscribe(conn, raw.params).then((outcome) => {
				if (!outcome.ok) {
					sendRpcError(id, outcome.refusal);
					return;
				}
				sendRaw({ jsonrpc: '2.0', id, result: outcome.result });
			});
			return;
		}

		if (era === 'legacy' && method === 'resources/unsubscribe' && isJsonRpcId(raw.id)) {
			const id = raw.id;
			if (!legacyConn) {
				const uri = isPlainObject(raw.params) ? raw.params.uri : undefined;
				if (typeof uri !== 'string') {
					sendRaw({
						jsonrpc: '2.0',
						id,
						error: { code: -32602, message: 'Invalid params: uri must be a string' },
					});
				} else {
					sendRaw({ jsonrpc: '2.0', id, result: {} });
				}
				return;
			}
			const outcome = hub.legacyStdioUnsubscribe(legacyConn, raw.params);
			if (!outcome.ok) {
				sendRpcError(id, outcome.refusal);
				return;
			}
			sendRaw({ jsonrpc: '2.0', id, result: outcome.result });
			return;
		}

		downstreamOnMessage?.(message, extra);
	};

	const interceptClose = () => {
		releaseAll();
		downstreamOnClose?.();
	};

	const interceptError = (error: Error) => {
		downstreamOnError?.(error);
	};

	inner.onmessage = interceptMessage;
	inner.onclose = interceptClose;
	inner.onerror = interceptError;

	const wrapper: Transport = {
		start: () => inner.start(),
		send: (message, options) => inner.send(message, options),
		close: async () => {
			releaseAll();
			await inner.close();
		},
		get sessionId() {
			return inner.sessionId;
		},
		set sessionId(value: string | undefined) {
			inner.sessionId = value;
		},
		get onmessage() {
			return downstreamOnMessage;
		},
		set onmessage(handler: Transport['onmessage']) {
			downstreamOnMessage = handler;
			inner.onmessage = interceptMessage;
		},
		get onclose() {
			return downstreamOnClose;
		},
		set onclose(handler: Transport['onclose']) {
			downstreamOnClose = handler;
			inner.onclose = interceptClose;
		},
		get onerror() {
			return downstreamOnError;
		},
		set onerror(handler: Transport['onerror']) {
			downstreamOnError = handler;
			inner.onerror = interceptError;
		},
	};

	return wrapper;
}
