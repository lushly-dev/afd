/**
 * @fileoverview Hosted relay resource subscription streaming (Step 2b, #5068; phase 5 §9.3; phase 6 §8.1):
 * long-lived MCP `2026-07-28` `subscriptions/listen` SSE streams on `views = true` mounts.
 *
 * - Enforces dedicated per-session (`8`) and per-person (`16`) concurrent stream caps, separate from
 *   `relay_concurrency_per_person` so an active subscription never blocks concurrent `tools/call` requests.
 * - Reserves the pending slot and re-verifies the live session (`disableRefresh: true`) before forwarding
 *   upstream so sign-out during request admission never opens an upstream stream.
 * - Bounds pre-acknowledgment wait (`ackTimeoutMs`), then runs past the single-shot RPC `relay_timeout_ms`
 *   until `min(maxStreamLifetimeMs, expiresAt - now)`, client disconnect, upstream completion, or revocation.
 * - Counts raw UTF-8 bytes strictly per SSE event (`64 KiB`, independent of network chunking and split CRLF),
 *   resetting on standalone keepalive comments outside an event.
 * - Re-serializes by strict allow-list: only `notifications/subscriptions/acknowledged` (intersected with
 *   requested URIs), `notifications/resources/updated` (within the acknowledged set, exact `subscriptionId`),
 *   and validated `SubscriptionsListenResult` (`resultType: 'complete'` with exact `subscriptionId` and
 *   `io.modelcontextprotocol/serverInfo`) ever pass back; reserved `dev.loam/*` and all other notifications
 *   or extra fields are dropped.
 * - Re-checks live session, membership, scope/project access, instance enabled state, and `expiresAt`
 *   before delivering every update and on immediate host revocation (`revoke` / `revalidate`).
 */

import type { ServerResponse } from 'node:http';
import type { ScopeV1 } from '@lushly-dev/loam-kernel/mounted';
import { mediaTypeOf, readAnswer, responseOf } from './answer.js';
import {
	isRecord,
	MAX_SUBSCRIPTION_URIS,
	type RpcId,
	SUBSCRIPTION_ID_META_KEY,
} from './message.js';
import type { RebuiltMessage } from './rebuild.js';
import { type RelayCode, type RelayRefusal, refusal } from './refusals.js';
import { withoutApprovals } from './rewrite.js';

/** Maximum delay accepted by Node's 32-bit `setTimeout`. */
const MAX_TIMEOUT_MS = 2_147_483_647;
const SERVER_INFO_META_KEY = 'io.modelcontextprotocol/serverInfo';

export interface RelayServerInfo {
	readonly name: string;
	readonly version: string;
}

const DEFAULT_SERVER_INFO: RelayServerInfo = Object.freeze({ name: 'loam-host', version: '1' });

export interface RelaySubscriptionLimits {
	/** Maximum raw URIs accepted in one `subscriptions/listen` request (before deduplication). */
	readonly maxUris: number;
	/** Maximum raw UTF-8 bytes buffered for a single SSE event (`64 KiB`). */
	readonly maxEventBytes: number;
	/** Maximum concurrent pending + active subscription streams per verified auth session. */
	readonly maxStreamsPerSession: number;
	/** Maximum concurrent pending + active subscription streams per authenticated person. */
	readonly maxStreamsPerPerson: number;
	/** Maximum lifetime of one relayed HTTP subscription stream in milliseconds (`15 min`). */
	readonly maxStreamLifetimeMs: number;
	/** Maximum wait for response headers + `notifications/subscriptions/acknowledged` in milliseconds. */
	readonly ackTimeoutMs: number;
	/** Maximum time one stream's push `revalidate()` may hold a global revalidation pass in milliseconds. */
	readonly revalidateTimeoutMs: number;
}

export const RELAY_SUBSCRIPTION_LIMITS: RelaySubscriptionLimits = Object.freeze({
	maxUris: MAX_SUBSCRIPTION_URIS,
	maxEventBytes: 64 * 1024,
	maxStreamsPerSession: 8,
	maxStreamsPerPerson: 16,
	maxStreamLifetimeMs: 900_000,
	ackTimeoutMs: 10_000,
	revalidateTimeoutMs: 5_000,
});

export interface StreamRevokeFilter {
	person?: string;
	sessionId?: string;
	instance?: string;
	project?: string;
}

export type StreamRevalidateResult =
	| { readonly ok: true }
	| { readonly ok: false; readonly refusal: RelayRefusal };

interface TrackedStream {
	readonly person: string;
	readonly sessionId: string | undefined;
	readonly instance: string;
	readonly project: string | undefined;
	terminate(reason: 'revoked' | 'expired' | 'closed', cause?: RelayRefusal): void;
	revalidate(): Promise<void>;
}

export interface RelaySubscriptions {
	readonly limits: RelaySubscriptionLimits;
	readonly activeCount: number;
	readonly isClosed: boolean;
	reserve(entry: TrackedStream): (() => void) | undefined;
	revoke(filter?: StreamRevokeFilter): void;
	revalidate(filter?: StreamRevokeFilter): Promise<void>;
	close(): void;
}

const sessionBucketKey = (person: string, sessionId: string | undefined) =>
	JSON.stringify([person, sessionId ?? '']);

const matchesFilter = (stream: TrackedStream, filter: StreamRevokeFilter | undefined): boolean => {
	if (!filter) return true;
	if (filter.person !== undefined && stream.person !== filter.person) return false;
	if (filter.sessionId !== undefined && stream.sessionId !== filter.sessionId) return false;
	if (filter.instance !== undefined && stream.instance !== filter.instance) return false;
	if (filter.project !== undefined && stream.project !== filter.project) return false;
	return true;
};

export function createRelaySubscriptions(
	overrides?: Partial<RelaySubscriptionLimits>
): RelaySubscriptions {
	const limits: RelaySubscriptionLimits = Object.freeze({
		...RELAY_SUBSCRIPTION_LIMITS,
		...overrides,
	});
	const perPerson = new Map<string, number>();
	const perSession = new Map<string, number>();
	const active = new Set<TrackedStream>();
	let closed = false;
	let currentGlobal: Promise<void> | undefined;
	let nextGlobal: Promise<void> | undefined;

	const boundedRevalidate = async (stream: TrackedStream): Promise<void> => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				stream.revalidate(),
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, limits.revalidateTimeoutMs);
					timer.unref?.();
				}),
			]);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	};

	const runRevalidateOnce = async (filter?: StreamRevokeFilter): Promise<void> => {
		if (active.size === 0) return;
		const targets = [...active].filter((stream) => matchesFilter(stream, filter));
		if (targets.length === 0) return;
		await Promise.allSettled(targets.map((stream) => boundedRevalidate(stream)));
	};

	return {
		limits,
		get activeCount() {
			return active.size;
		},
		get isClosed() {
			return closed;
		},
		reserve(entry) {
			if (closed) return undefined;
			const sKey = sessionBucketKey(entry.person, entry.sessionId);
			const heldSession = perSession.get(sKey) ?? 0;
			const heldPerson = perPerson.get(entry.person) ?? 0;
			if (heldSession >= limits.maxStreamsPerSession || heldPerson >= limits.maxStreamsPerPerson) {
				return undefined;
			}
			perSession.set(sKey, heldSession + 1);
			perPerson.set(entry.person, heldPerson + 1);
			active.add(entry);
			let released = false;
			return () => {
				if (released) return;
				released = true;
				active.delete(entry);
				const nextSession = (perSession.get(sKey) ?? 1) - 1;
				if (nextSession <= 0) perSession.delete(sKey);
				else perSession.set(sKey, nextSession);
				const nextPerson = (perPerson.get(entry.person) ?? 1) - 1;
				if (nextPerson <= 0) perPerson.delete(entry.person);
				else perPerson.set(entry.person, nextPerson);
			};
		},
		revoke(filter) {
			for (const stream of [...active]) {
				if (!matchesFilter(stream, filter)) continue;
				stream.terminate('revoked');
			}
		},
		async revalidate(filter) {
			if (active.size === 0) return;
			if (filter !== undefined) {
				await runRevalidateOnce(filter);
				return;
			}
			if (currentGlobal === undefined) {
				const pass = runRevalidateOnce().finally(() => {
					if (currentGlobal === pass) currentGlobal = undefined;
				});
				currentGlobal = pass;
				await pass;
				return;
			}
			if (nextGlobal === undefined) {
				const prior = currentGlobal;
				const followUp = prior
					.catch(() => {})
					.then(async () => {
						if (nextGlobal === followUp) nextGlobal = undefined;
						if (closed || active.size === 0) return;
						currentGlobal = followUp;
						try {
							await runRevalidateOnce();
						} finally {
							if (currentGlobal === followUp) currentGlobal = undefined;
						}
					});
				nextGlobal = followUp;
			}
			await nextGlobal;
		},
		close() {
			closed = true;
			for (const stream of [...active]) {
				stream.terminate('closed');
			}
		},
	};
}

class SubscriptionEventTooLargeError extends Error {
	constructor() {
		super('SSE event exceeded the per-event byte limit');
	}
}

/**
 * Parses WHATWG Server-Sent Events while counting raw UTF-8 bytes strictly per event (independent of
 * network chunking and split CRLF terminators). Resets byte accounting after standalone keepalive
 * comments outside an event, drops comments, `id:`, `retry:`, non-`message` event types, and any
 * unended trailing event at EOF. Throws {@link SubscriptionEventTooLargeError} as soon as one event
 * exceeds `maxEventBytes`.
 */
export async function* sseEventsByLimit(
	body: ReadableStream<Uint8Array>,
	maxEventBytes: number
): AsyncGenerator<string, void, void> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let lineParts: string[] = [];
	let dataLines: string[] = [];
	let eventType = '';
	let eventBytes = 0;
	/** True when the previous chunk ended on `\r` and we have not yet seen whether the next byte is `\n`. */
	let pendingCr = false;

	const dispatch = (): string | undefined => {
		const lines = dataLines;
		const type = eventType;
		dataLines = [];
		eventType = '';
		eventBytes = 0;
		if (lines.length === 0) return undefined;
		if (type !== '' && type !== 'message') return undefined;
		return lines.join('\n');
	};

	const processLine = (text: string): string | undefined => {
		if (text === '') return dispatch();
		if (text.startsWith(':')) {
			// Keepalive comments between events carry no buffered state; reset so long streams don't accumulate forever.
			if (dataLines.length === 0 && eventType === '') eventBytes = 0;
			return undefined;
		}
		const colon = text.indexOf(':');
		const field = colon === -1 ? text : text.slice(0, colon);
		let value = colon === -1 ? '' : text.slice(colon + 1);
		if (value.startsWith(' ')) value = value.slice(1);
		if (field === 'data') dataLines.push(value);
		else if (field === 'event') eventType = value;
		return undefined;
	};

	const flushPendingLine = (): string | undefined => {
		const flush = decoder.decode();
		if (flush.length > 0) lineParts.push(flush);
		const whole = lineParts.join('');
		lineParts = [];
		return processLine(whole);
	};

	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) {
				if (pendingCr) {
					pendingCr = false;
					const emitted = flushPendingLine();
					if (emitted !== undefined) yield emitted;
				}
				// WHATWG: an event without a terminating blank line is never dispatched.
				decoder.decode();
				break;
			}
			const bytes = chunk.value;
			if (bytes.byteLength === 0) continue;
			let at = 0;
			if (pendingCr) {
				pendingCr = false;
				if (bytes[0] === 0x0a) {
					// Split CRLF: charge LF to the exact event whose CR ended the previous chunk BEFORE dispatch.
					eventBytes += 1;
					if (eventBytes > maxEventBytes) throw new SubscriptionEventTooLargeError();
					at = 1;
				}
				const emitted = flushPendingLine();
				if (emitted !== undefined) yield emitted;
			}
			while (at < bytes.byteLength) {
				let end = at;
				while (end < bytes.byteLength && bytes[end] !== 0x0a && bytes[end] !== 0x0d) {
					end++;
				}
				const sliceLen = end - at;
				if (end === bytes.byteLength) {
					eventBytes += sliceLen;
					if (eventBytes > maxEventBytes) throw new SubscriptionEventTooLargeError();
					if (sliceLen > 0) {
						lineParts.push(decoder.decode(bytes.subarray(at, end), { stream: true }));
					}
					break;
				}
				if (bytes[end] === 0x0d && end + 1 === bytes.byteLength) {
					// Chunk ended on `\r`: hold line dispatch until the next chunk resolves `\r` vs `\r\n`.
					eventBytes += sliceLen + 1;
					if (eventBytes > maxEventBytes) throw new SubscriptionEventTooLargeError();
					if (sliceLen > 0) {
						lineParts.push(decoder.decode(bytes.subarray(at, end), { stream: true }));
					}
					pendingCr = true;
					break;
				}
				const termLen = bytes[end] === 0x0d && bytes[end + 1] === 0x0a ? 2 : 1;
				eventBytes += sliceLen + termLen;
				if (eventBytes > maxEventBytes) throw new SubscriptionEventTooLargeError();
				if (sliceLen > 0) {
					lineParts.push(decoder.decode(bytes.subarray(at, end), { stream: true }));
				}
				at = end + termLen;
				const emitted = flushPendingLine();
				if (emitted !== undefined) yield emitted;
			}
		}
	} finally {
		await reader.cancel().catch(() => {});
	}
}

function isValidCompleteResult(
	result: unknown,
	requestId: RpcId
): result is Record<string, unknown> {
	return (
		isRecord(result) &&
		result.resultType === 'complete' &&
		isRecord(result._meta) &&
		result._meta[SUBSCRIPTION_ID_META_KEY] === requestId
	);
}

function gracefulCompleteFrame(
	requestId: RpcId,
	fallbackServerInfo: RelayServerInfo,
	rawResult?: unknown
): string {
	let serverInfo: RelayServerInfo = fallbackServerInfo;
	if (isRecord(rawResult) && isRecord(rawResult._meta)) {
		const info = rawResult._meta[SERVER_INFO_META_KEY];
		if (isRecord(info) && typeof info.name === 'string' && typeof info.version === 'string') {
			serverInfo = {
				name: info.name.slice(0, 256),
				version: info.version.slice(0, 256),
			};
		}
	}
	return `data: ${JSON.stringify({
		jsonrpc: '2.0',
		id: requestId,
		result: {
			resultType: 'complete',
			_meta: {
				[SUBSCRIPTION_ID_META_KEY]: requestId,
				[SERVER_INFO_META_KEY]: serverInfo,
			},
		},
	})}\n\n`;
}

export interface StreamSubscriptionRequest {
	readonly outgoing: ServerResponse;
	readonly instanceName: string;
	readonly instanceUrl: string;
	readonly person: string;
	readonly sessionId: string | undefined;
	readonly scope: ScopeV1;
	readonly requestId: RpcId;
	readonly requestedUris: readonly string[];
	readonly rebuilt: RebuiltMessage;
	readonly headers: Record<string, string>;
	readonly answerHeaders: Readonly<Record<string, string>>;
	readonly serverInfo?: RelayServerInfo;
	readonly fetcher: typeof fetch;
	readonly clock: () => number;
	readonly deadlineAt: number;
	readonly ackTimeoutMs: number;
	readonly subscriptions: RelaySubscriptions;
	readonly revalidate: (uri?: string) => Promise<StreamRevalidateResult>;
	readonly writeRefusal: (
		outgoing: ServerResponse,
		refused: RelayRefusal,
		extra?: Record<string, string>
	) => void;
	readonly writeEmpty: (
		outgoing: ServerResponse,
		status: number,
		extra?: Record<string, string>
	) => void;
	readonly drained: (outgoing: ServerResponse, signal: AbortSignal) => Promise<void>;
}

/**
 * Streams one admitted `subscriptions/listen` request through the hosted relay with dedicated
 * stream slot accounting, pre-forward live re-verification, per-event 64 KiB framing, strict
 * URI/namespace filtering, bounded lifetime / `expiresAt` teardown, and live revocation re-checks.
 */
export async function streamSubscription(
	request: StreamSubscriptionRequest
): Promise<{ status: number; code?: RelayCode }> {
	const {
		outgoing,
		instanceName,
		instanceUrl,
		person,
		sessionId,
		scope,
		requestId,
		requestedUris,
		rebuilt,
		headers,
		answerHeaders,
		fetcher,
		clock,
		deadlineAt,
		ackTimeoutMs,
		subscriptions,
		revalidate,
		writeRefusal,
		writeEmpty,
		drained,
	} = request;
	const serverInfo = request.serverInfo ?? DEFAULT_SERVER_INFO;

	const fail = (code: RelayCode, message: string, extra?: Record<string, string>) => {
		const refused = refusal(code, message);
		writeRefusal(outgoing, refused, extra);
		return { status: refused.status, code };
	};

	const now = clock();
	if (deadlineAt <= now) {
		return fail('UNAUTHORIZED', 'Session expired');
	}

	const controller = new AbortController();
	let acked = false;
	let completed = false;
	let backpressured = false;
	let ackTimedOut = false;
	let terminated: 'revoked' | 'expired' | 'closed' | undefined;
	let revocationRefusal: RelayRefusal | undefined;
	let ackTimer: ReturnType<typeof setTimeout> | undefined;
	let lifetimeTimer: ReturnType<typeof setTimeout> | undefined;
	let finishEvictionArmed = false;
	/** Maximum time a graceful final `end()` may linger before a stalled socket is evicted. */
	const GRACEFUL_FINISH_TIMEOUT_MS = 2_000;

	const clearTimers = () => {
		if (ackTimer !== undefined) {
			clearTimeout(ackTimer);
			ackTimer = undefined;
		}
		if (lifetimeTimer !== undefined) {
			clearTimeout(lifetimeTimer);
			lifetimeTimer = undefined;
		}
	};

	const armFinishEviction = () => {
		if (finishEvictionArmed || outgoing.destroyed || outgoing.writableFinished) return;
		finishEvictionArmed = true;
		const finishTimer = setTimeout(() => {
			if (!outgoing.destroyed && !outgoing.writableFinished) {
				outgoing.destroy();
			}
		}, GRACEFUL_FINISH_TIMEOUT_MS);
		finishTimer.unref?.();
		const disarm = () => clearTimeout(finishTimer);
		outgoing.once('finish', disarm);
		outgoing.once('close', disarm);
	};

	const runRevalidate = async (uri?: string): Promise<StreamRevalidateResult> => {
		try {
			return await revalidate(uri);
		} catch {
			return {
				ok: false,
				refusal: refusal('SERVER_UNAVAILABLE', 'Could not verify session'),
			};
		}
	};

	const terminate = (reason: 'revoked' | 'expired' | 'closed', cause?: RelayRefusal) => {
		if (terminated !== undefined) return;
		terminated = reason;
		if (cause !== undefined) revocationRefusal = cause;
		clearTimers();
		if (acked && !outgoing.destroyed && !outgoing.writableFinished) {
			if (
				!completed &&
				!outgoing.writableEnded &&
				!backpressured &&
				outgoing.writableNeedDrain !== true
			) {
				completed = true;
				try {
					outgoing.write(gracefulCompleteFrame(requestId, serverInfo));
					outgoing.end();
					armFinishEviction();
				} catch {
					outgoing.destroy();
				}
			} else {
				// Already backpressured or ended without draining past lifetime/revocation/close: evict socket.
				outgoing.destroy();
			}
		}
		controller.abort(new Error(`Subscription ended (${reason})`));
	};

	const armLifetimeTimer = () => {
		if (terminated !== undefined || outgoing.writableFinished || outgoing.destroyed) return;
		const remaining = deadlineAt - clock();
		if (remaining <= 0) {
			terminate('expired');
			return;
		}
		const delay = Math.min(remaining, MAX_TIMEOUT_MS);
		lifetimeTimer = setTimeout(() => {
			lifetimeTimer = undefined;
			armLifetimeTimer();
		}, delay);
		lifetimeTimer.unref?.();
	};

	const tracked: TrackedStream = {
		person,
		sessionId,
		instance: instanceName,
		project: scope.project,
		terminate,
		async revalidate() {
			if (terminated !== undefined || completed || controller.signal.aborted) return;
			if (clock() >= deadlineAt) {
				terminate('expired');
				return;
			}
			const check = await runRevalidate();
			if (!check.ok) {
				terminate('revoked', check.refusal);
			}
		},
	};

	if (subscriptions.isClosed) {
		return fail('SERVER_UNAVAILABLE', 'The hosted server is stopping');
	}
	const release = subscriptions.reserve(tracked);
	if (!release) {
		if (subscriptions.isClosed) {
			return fail('SERVER_UNAVAILABLE', 'The hosted server is stopping');
		}
		return fail('MOUNT_LIMIT', 'Too many active resource subscriptions', { 'retry-after': '1' });
	}

	const pageGone = () => {
		if (!outgoing.writableFinished) {
			controller.abort(new Error('The page went away'));
		}
	};
	outgoing.on('close', pageGone);

	const effectiveAckMs = Math.max(1, Math.min(ackTimeoutMs, deadlineAt - now));
	ackTimer = setTimeout(() => {
		ackTimer = undefined;
		if (acked || terminated !== undefined) return;
		if (clock() >= deadlineAt) {
			terminate('expired');
			return;
		}
		ackTimedOut = true;
		controller.abort(new Error('The instance did not acknowledge the subscription in time'));
	}, effectiveAckMs);
	ackTimer.unref?.();

	const terminationResult = (): { status: number; code?: RelayCode } => {
		if (acked) return { status: 200 };
		if (terminated === 'expired') return fail('UNAUTHORIZED', 'Session expired');
		if (terminated === 'closed') return fail('SERVER_UNAVAILABLE', 'The hosted server is stopping');
		if (revocationRefusal !== undefined) {
			writeRefusal(outgoing, revocationRefusal);
			return { status: revocationRefusal.status, code: revocationRefusal.code };
		}
		return fail('UNAUTHORIZED', 'Subscription access was revoked');
	};

	try {
		// Re-verify live session & scope standing AFTER reserving the slot and BEFORE forwarding upstream,
		// closing the sign-out/revocation race window during request admission.
		const preForwardCheck = await runRevalidate();
		if (terminated !== undefined) return terminationResult();
		if (outgoing.destroyed) return { status: 499 };
		if (ackTimedOut) {
			return fail('MOUNT_TIMEOUT', 'The instance did not acknowledge the subscription in time');
		}
		if (clock() >= deadlineAt) {
			terminate('expired');
			return terminationResult();
		}
		if (!preForwardCheck.ok) {
			terminate('revoked', preForwardCheck.refusal);
			return terminationResult();
		}

		let response: Response;
		try {
			response = await fetcher(instanceUrl, {
				method: 'POST',
				headers,
				body: rebuilt.body,
				redirect: 'manual',
				signal: controller.signal,
			});
		} catch {
			if (terminated !== undefined) return terminationResult();
			if (outgoing.destroyed) return { status: 499 };
			return fail(
				ackTimedOut ? 'MOUNT_TIMEOUT' : 'MOUNT_UNREACHABLE',
				'The instance did not answer'
			);
		}

		if (terminated !== undefined) {
			await response.body?.cancel().catch(() => {});
			return terminationResult();
		}

		if (response.status >= 300 && response.status < 400) {
			await response.body?.cancel().catch(() => {});
			return fail('MOUNT_RESULT_INVALID', 'The instance answered outside the protocol');
		}

		const mediaType = mediaTypeOf(response.headers.get('content-type'));
		if (response.status !== 200 || mediaType !== 'text/event-stream') {
			let answer: Awaited<ReturnType<typeof readAnswer>>;
			try {
				answer = await readAnswer(response, {
					id: requestId,
					max: subscriptions.limits.maxEventBytes,
					rewrite: withoutApprovals(),
					notifications: false,
				});
			} catch {
				if (terminated !== undefined) return terminationResult();
				if (outgoing.destroyed) return { status: 499 };
				return fail(
					ackTimedOut ? 'MOUNT_TIMEOUT' : 'MOUNT_UNREACHABLE',
					'The instance did not answer'
				);
			}
			if (terminated !== undefined) return terminationResult();
			if (answer.kind === 'invalid' || answer.kind === 'stream') {
				return fail('MOUNT_RESULT_INVALID', 'The instance answered outside the protocol');
			}
			// A 2xx non-SSE listen response MUST carry a bounded JSON-RPC error (e.g. -32602/-32603);
			// empty 2xx or non-error JSON results violate RS2 and fail closed as MOUNT_RESULT_INVALID.
			if (answer.status >= 200 && answer.status < 300) {
				if (
					answer.kind !== 'body' ||
					answer.response?.error === undefined ||
					answer.text === undefined
				) {
					return fail('MOUNT_RESULT_INVALID', 'The instance answered outside the protocol');
				}
			}
			if (answer.kind === 'empty' || answer.text === undefined) {
				writeEmpty(outgoing, answer.status);
				return { status: answer.status };
			}
			const text = `${answer.text}\n`;
			outgoing.writeHead(answer.status, {
				...answerHeaders,
				'content-type': 'application/json',
				'content-length': Buffer.byteLength(text),
			});
			outgoing.end(text);
			return { status: answer.status };
		}

		if (!response.body) {
			return fail('MOUNT_RESULT_INVALID', 'The instance answered outside the protocol');
		}

		const requestedSet = new Set(requestedUris);
		let acknowledgedSet: Set<string> | undefined;

		try {
			for await (const rawData of sseEventsByLimit(
				response.body,
				subscriptions.limits.maxEventBytes
			)) {
				if (terminated !== undefined || outgoing.destroyed || controller.signal.aborted) break;
				let parsed: unknown;
				try {
					parsed = JSON.parse(rawData);
				} catch {
					continue;
				}
				if (!isRecord(parsed) || parsed.jsonrpc !== '2.0') continue;

				// 1. Server-to-client notifications (strict allow-list; never `dev.loam/*`).
				if (typeof parsed.method === 'string' && !('id' in parsed)) {
					if (parsed.method.startsWith('dev.loam/')) continue;
					const params = isRecord(parsed.params) ? parsed.params : undefined;
					const meta = params && isRecord(params._meta) ? params._meta : undefined;

					if (!acked) {
						if (parsed.method !== 'notifications/subscriptions/acknowledged') continue;
						if (meta?.[SUBSCRIPTION_ID_META_KEY] !== requestId) continue;
						const notifications =
							params && isRecord(params.notifications) ? params.notifications : undefined;
						const rawAck = notifications?.resourceSubscriptions;
						if (!Array.isArray(rawAck)) {
							return fail('MOUNT_RESULT_INVALID', 'The instance sent an invalid acknowledgment');
						}
						const honored: string[] = [];
						const seen = new Set<string>();
						for (const item of rawAck) {
							if (typeof item === 'string' && requestedSet.has(item) && !seen.has(item)) {
								seen.add(item);
								honored.push(item);
							}
						}
						if (honored.length === 0) {
							return fail('MOUNT_RESULT_INVALID', 'The instance acknowledged no requested URI');
						}
						if (clock() >= deadlineAt) {
							terminate('expired');
							return terminationResult();
						}
						// Keep ackTimer armed while awaiting revalidation so pending ack can never outlive its deadline.
						const check = await runRevalidate();
						if (terminated !== undefined) return terminationResult();
						if (ackTimedOut) {
							return fail(
								'MOUNT_TIMEOUT',
								'The instance did not acknowledge the subscription in time'
							);
						}
						if (outgoing.destroyed || controller.signal.aborted) return { status: 499 };
						if (clock() >= deadlineAt) {
							terminate('expired');
							return terminationResult();
						}
						if (!check.ok) {
							terminate('revoked', check.refusal);
							return terminationResult();
						}

						// Commit HTTP 200 SSE headers and acknowledgment synchronously BEFORE setting `acked = true`
						// and arming the lifetime timer so an immediate timer expiry can never race `writeHead`.
						if (ackTimer !== undefined) {
							clearTimeout(ackTimer);
							ackTimer = undefined;
						}
						const ackFrame = `data: ${JSON.stringify({
							jsonrpc: '2.0',
							method: 'notifications/subscriptions/acknowledged',
							params: {
								notifications: { resourceSubscriptions: honored },
								_meta: { [SUBSCRIPTION_ID_META_KEY]: requestId },
							},
						})}\n\n`;
						outgoing.writeHead(200, { ...answerHeaders, 'content-type': 'text/event-stream' });
						outgoing.flushHeaders?.();
						const wroteAck = outgoing.write(ackFrame);
						acked = true;
						acknowledgedSet = seen;
						armLifetimeTimer();
						if (!wroteAck) {
							backpressured = true;
							await drained(outgoing, controller.signal);
							backpressured = false;
						}
						if (terminated !== undefined || outgoing.destroyed || controller.signal.aborted) break;
						continue;
					}

					// Post-ack: only `notifications/resources/updated` for acknowledged URIs with exact subscriptionId.
					if (parsed.method !== 'notifications/resources/updated') continue;
					const uri = params?.uri;
					if (
						typeof uri !== 'string' ||
						meta?.[SUBSCRIPTION_ID_META_KEY] !== requestId ||
						!acknowledgedSet?.has(uri)
					) {
						continue;
					}
					if (clock() >= deadlineAt) {
						terminate('expired');
						break;
					}
					const check = await runRevalidate(uri);
					if (terminated !== undefined || outgoing.destroyed || controller.signal.aborted) break;
					if (clock() >= deadlineAt) {
						terminate('expired');
						break;
					}
					if (!check.ok) {
						terminate('revoked', check.refusal);
						break;
					}
					const updateFrame = `data: ${JSON.stringify({
						jsonrpc: '2.0',
						method: 'notifications/resources/updated',
						params: {
							uri,
							_meta: { [SUBSCRIPTION_ID_META_KEY]: requestId },
						},
					})}\n\n`;
					if (!outgoing.write(updateFrame)) {
						backpressured = true;
						await drained(outgoing, controller.signal);
						backpressured = false;
					}
					if (terminated !== undefined || outgoing.destroyed || controller.signal.aborted) break;
					continue;
				}

				// 2. JSON-RPC responses (no `method`, has `id`).
				if (!('method' in parsed) && 'id' in parsed) {
					const rpcResponse = responseOf(parsed);
					if (!rpcResponse) continue;
					if (rpcResponse.id !== requestId) {
						if (!acked) {
							return fail('MOUNT_RESULT_INVALID', 'The instance answered for another request');
						}
						outgoing.destroy();
						return { status: 200, code: 'MOUNT_RESULT_INVALID' };
					}
					if (!acked) {
						if (rpcResponse.error) {
							const clean = withoutApprovals()(rpcResponse);
							if (!clean) {
								return fail('MOUNT_RESULT_INVALID', 'The instance answered outside the protocol');
							}
							const text = `${JSON.stringify(clean)}\n`;
							outgoing.writeHead(200, {
								...answerHeaders,
								'content-type': 'application/json',
								'content-length': Buffer.byteLength(text),
							});
							outgoing.end(text);
							return { status: 200 };
						}
						return fail('MOUNT_RESULT_INVALID', 'The instance closed before acknowledging');
					}
					if (isValidCompleteResult(rpcResponse.result, requestId)) {
						completed = true;
						const doneFrame = gracefulCompleteFrame(requestId, serverInfo, rpcResponse.result);
						const wroteDone = outgoing.write(doneFrame);
						outgoing.end();
						armFinishEviction();
						if (!wroteDone) await drained(outgoing, controller.signal);
						return { status: 200 };
					}
					outgoing.destroy();
					return { status: 200, code: 'MOUNT_RESULT_INVALID' };
				}
			}
		} catch (cause) {
			if (terminated !== undefined) return terminationResult();
			if (cause instanceof SubscriptionEventTooLargeError) {
				if (!acked) {
					return fail('MOUNT_RESULT_INVALID', 'An event exceeded the 64 KiB subscription limit');
				}
				outgoing.destroy();
				return { status: 200, code: 'MOUNT_RESULT_INVALID' };
			}
			if (outgoing.destroyed) return { status: acked ? 200 : 499 };
			if (!acked) {
				return fail(
					ackTimedOut ? 'MOUNT_TIMEOUT' : 'MOUNT_UNREACHABLE',
					'The instance did not answer'
				);
			}
			outgoing.end();
			return { status: 200 };
		}

		if (terminated !== undefined) return terminationResult();
		if (outgoing.destroyed) return { status: acked ? 200 : 499 };
		if (!acked) {
			return fail(
				ackTimedOut ? 'MOUNT_TIMEOUT' : 'MOUNT_RESULT_INVALID',
				ackTimedOut
					? 'The instance did not acknowledge the subscription in time'
					: 'The instance closed before acknowledging'
			);
		}
		if (!completed && !outgoing.writableEnded) {
			outgoing.end();
		}
		return { status: 200 };
	} finally {
		clearTimers();
		if (acked) armFinishEviction();
		outgoing.off('close', pageGone);
		controller.abort(new Error('Subscription stream ended'));
		release();
	}
}
