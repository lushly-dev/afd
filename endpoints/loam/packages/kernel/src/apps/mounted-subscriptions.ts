/**
 * @fileoverview Slot-scoped resource subscription session for a mounted view (phase 5 §9.3, #4861 Step 2a).
 *
 * Each open `mounted-ui` slot owns at most one upstream subscription bound to `(instance, scope)` and
 * trusted `dev.loam/scope` metadata:
 * - Enforces the per-slot 16-URI non-`skill://` cap (case-insensitive scheme check per RS2/RS3/RS4).
 * - Debounces burst `resources/subscribe` / `resources/unsubscribe` updates into one upstream replacement.
 * - Keeps the desired URI set authoritative across retries so a failed replacement never resurrects an
 *   explicitly unsubscribed URI.
 * - Buffers updates/close events arriving alongside acknowledgment until confirmed state is installed.
 * - Coalesces `notifications/resources/updated` into leading microtask + minimum-interval `'mount-notified'`
 *   wakeups delivered directly to the live slot (never broadcast through `MountWatch`).
 * - Reconnects on both graceful close and unexpected disconnect with bounded exponential backoff, emitting
 *   one `'mount-notified'` wakeup after re-acknowledgment, and stops reconnecting if reauthorization is refused.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import type { MountedSlotSubscriptionsV1 } from '../apps-runtime.js';
import { LoamKernelError, type LoamKernelErrorCode } from '../errors.js';
import type { ScopeV1 } from '../scope/records.js';
import type { MountResourceSubscription, MountTransport } from '../types.js';
import { MOUNT_FAILURES } from './mounted-failures.js';
import { refuseRequest } from './support.js';

/** Maximum distinct resource URIs one `mounted-ui` slot may watch simultaneously (proposal §4 Step 2a). */
export const SLOT_MAX_WATCHED_URIS = 16;
/** Debounce window (ms) to batch burst subscribe/unsubscribe changes into one upstream replacement. */
export const SLOT_SUBSCRIBE_DEBOUNCE_MS = 25;
/** Minimum interval (ms) between coalesced `'mount-notified'` wakeups delivered to a slot. */
export const MOUNT_NOTIFY_COALESCE_MS = 100;
/** Timeout (ms) waiting for upstream subscription acknowledgment before failing the subscribe request. */
export const SLOT_SUBSCRIBE_ACK_TIMEOUT_MS = 10_000;
/** Reconnect backoff bounds (ms) after graceful close or unexpected disconnect. */
const RECONNECT_GRACEFUL_MS = 100;
const RECONNECT_DISCONNECT_MS = 250;
const RECONNECT_MAX_MS = 30_000;
const URI_MAX_LENGTH = 1024;
const SCHEME_PREFIX = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const SKILL_SCHEME = /^skill:/i;
/** Rejects Unicode whitespace and control characters (`Cc`), matching `spec/mcp-resources.md` R2. */
const FORBIDDEN_URI_CHAR = /[\p{White_Space}\p{Cc}]/u;

const refused = (
	message: string,
	suggestion: string,
	code: LoamKernelErrorCode = 'VIEW_CALL_REFUSED'
) => refuseRequest({ code, rpcCode: -32602, message, suggestion });

/** Valid non-`skill://` absolute URI per `spec/mcp-resources.md` R2 and `spec/resource-subscriptions.md` RS2. */
export function validWatchUri(uri: unknown): uri is string {
	return (
		typeof uri === 'string' &&
		uri.length > 0 &&
		uri.length <= URI_MAX_LENGTH &&
		SCHEME_PREFIX.test(uri) &&
		!FORBIDDEN_URI_CHAR.test(uri) &&
		!SKILL_SCHEME.test(uri)
	);
}

export interface MountedSlotSubscriptionsOptions {
	readonly instance: string;
	readonly scope: ScopeV1;
	readonly relayed?: boolean;
	/** What a declaring engine is told of who watches (#5639), read again on each open. Absent: nothing. */
	identity?(): Promise<Record<string, unknown>>;
	refusal(): CommandResult<never> | undefined;
	isReady(): boolean;
	supportsSubscribe(): boolean;
	getTransport(): MountTransport | undefined;
	live(): boolean;
	onNotify(): void;
	onDispose?(): void;
	/** Optional timing overrides for deterministic unit tests. */
	timing?: {
		debounceMs?: number;
		coalesceMs?: number;
		ackTimeoutMs?: number;
		gracefulReconnectMs?: number;
		disconnectReconnectMs?: number;
		maxReconnectMs?: number;
	};
}

interface PendingWaiter {
	resolve(): void;
	reject(error: unknown): void;
}

/**
 * Create a slot-scoped subscription session bound to `(instance, scope)`.
 */
export function createMountedSlotSubscriptions(
	options: MountedSlotSubscriptionsOptions
): MountedSlotSubscriptionsV1 {
	const debounceMs = options.timing?.debounceMs ?? SLOT_SUBSCRIBE_DEBOUNCE_MS;
	const coalesceMs = options.timing?.coalesceMs ?? MOUNT_NOTIFY_COALESCE_MS;
	const ackTimeoutMs = options.timing?.ackTimeoutMs ?? SLOT_SUBSCRIBE_ACK_TIMEOUT_MS;
	const gracefulReconnectMs = options.timing?.gracefulReconnectMs ?? RECONNECT_GRACEFUL_MS;
	const disconnectReconnectMs = options.timing?.disconnectReconnectMs ?? RECONNECT_DISCONNECT_MS;
	const maxReconnectMs = options.timing?.maxReconnectMs ?? RECONNECT_MAX_MS;

	const scopeMeta: ScopeV1 = {
		workspace: options.scope.workspace,
		...(options.scope.project !== undefined ? { project: options.scope.project } : {}),
	};

	/** Authoritative set of URIs this slot currently wants watched (never resurrects an unsubscribed URI). */
	const desired = new Set<string>();
	/** Subset of `desired` currently acknowledged on the active upstream subscription. */
	const confirmed = new Set<string>();
	const inFlightUris = new Set<string>();
	const pendingAdds = new Map<string, PendingWaiter[]>();

	let active: MountResourceSubscription | undefined;
	let inFlight = false;
	let inFlightWaiters: Map<string, PendingWaiter[]> | undefined;
	let inFlightAbort: AbortController | undefined;
	let syncTimer: ReturnType<typeof setTimeout> | undefined;
	let syncMicrotaskQueued = false;
	let syncDirty = false;
	let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	let cooldownTimer: ReturnType<typeof setTimeout> | undefined;
	let microtaskQueued = false;
	let inCooldown = false;
	let trailingNotify = false;
	let reconnectAttempt = 0;
	let generation = 0;
	let disposed = false;

	const isAlive = () => !disposed && options.live();

	const goneError = () =>
		refused('This mounted view was closed', 'Open the view again', 'VIEW_RESOURCE_UNAVAILABLE');

	const unavailableError = (message: string, suggestion: string) =>
		refused(message, suggestion, 'VIEW_RESOURCE_UNAVAILABLE');

	function rejectAllPending(map: Map<string, PendingWaiter[]>, error: unknown): void {
		for (const waiters of map.values()) {
			for (const waiter of waiters) waiter.reject(error);
		}
		map.clear();
	}

	function emitNow(): void {
		if (!isAlive()) {
			dispose();
			return;
		}
		inCooldown = true;
		try {
			options.onNotify();
		} catch (cause) {
			(globalThis as { reportError?(error: unknown): void }).reportError?.(cause);
		}
		if (coalesceMs <= 0) {
			inCooldown = false;
			return;
		}
		cooldownTimer = setTimeout(() => {
			cooldownTimer = undefined;
			if (!isAlive()) {
				dispose();
				return;
			}
			if (trailingNotify) {
				trailingNotify = false;
				emitNow();
			} else {
				inCooldown = false;
			}
		}, coalesceMs);
	}

	/** Leading microtask + bounded minimum-interval trailing coalescing for `'mount-notified'`. */
	function scheduleNotify(): void {
		if (!isAlive()) {
			dispose();
			return;
		}
		if (inCooldown) {
			trailingNotify = true;
			return;
		}
		if (microtaskQueued) return;
		microtaskQueued = true;
		queueMicrotask(() => {
			microtaskQueued = false;
			if (!isAlive()) {
				dispose();
				return;
			}
			if (inCooldown) return;
			emitNow();
		});
	}

	function clearTimers(): void {
		if (syncTimer !== undefined) {
			clearTimeout(syncTimer);
			syncTimer = undefined;
		}
		syncMicrotaskQueued = false;
		if (reconnectTimer !== undefined) {
			clearTimeout(reconnectTimer);
			reconnectTimer = undefined;
		}
		if (cooldownTimer !== undefined) {
			clearTimeout(cooldownTimer);
			cooldownTimer = undefined;
		}
		inCooldown = false;
		trailingNotify = false;
	}

	function stopActiveAndInFlight(): void {
		inFlight = false;
		inFlightUris.clear();
		if (inFlightWaiters) {
			rejectAllPending(inFlightWaiters, goneError());
			inFlightWaiters = undefined;
		}
		inFlightAbort?.abort();
		inFlightAbort = undefined;
		const held = active;
		active = undefined;
		if (held) void held.close().catch(() => {});
	}

	function scheduleReconnect(graceful: boolean): void {
		if (!isAlive()) {
			dispose();
			return;
		}
		if (desired.size === 0 || reconnectTimer !== undefined) return;
		const base = graceful ? gracefulReconnectMs : disconnectReconnectMs;
		const delay = Math.min(maxReconnectMs, base * 2 ** Math.min(reconnectAttempt, 10));
		reconnectAttempt++;
		const expectedGen = generation;
		reconnectTimer = setTimeout(() => {
			reconnectTimer = undefined;
			if (!isAlive()) {
				dispose();
				return;
			}
			if (expectedGen !== generation || desired.size === 0 || inFlight) return;
			void openUpstream([...desired], new Map(), true);
		}, delay);
	}

	function scheduleSync(): void {
		if (syncTimer !== undefined) clearTimeout(syncTimer);
		const run = () => {
			syncTimer = undefined;
			syncMicrotaskQueued = false;
			void flushSync();
		};
		if (debounceMs <= 0) {
			if (syncMicrotaskQueued) return;
			syncMicrotaskQueued = true;
			queueMicrotask(run);
		} else {
			syncTimer = setTimeout(run, debounceMs);
		}
	}

	async function flushSync(): Promise<void> {
		if (inFlight) return;
		if (!syncDirty && pendingAdds.size === 0) return;
		syncDirty = false;

		const batchAdds = new Map(pendingAdds);
		pendingAdds.clear();

		if (!isAlive()) {
			dispose();
			rejectAllPending(batchAdds, goneError());
			return;
		}

		if (desired.size === 0) {
			generation++;
			if (reconnectTimer !== undefined) {
				clearTimeout(reconnectTimer);
				reconnectTimer = undefined;
			}
			stopActiveAndInFlight();
			confirmed.clear();
			rejectAllPending(batchAdds, goneError());
			return;
		}

		await openUpstream([...desired], batchAdds, false);
	}

	async function openUpstream(
		uris: string[],
		batchAdds: Map<string, PendingWaiter[]>,
		isReconnect: boolean
	): Promise<void> {
		const myGen = ++generation;
		inFlight = true;
		inFlightUris.clear();
		for (const uri of uris) inFlightUris.add(uri);
		inFlightWaiters = batchAdds;
		let settled = false;
		const earlyUpdates = new Set<string>();
		let earlyClose: { graceful: boolean } | undefined;

		try {
			if (reconnectTimer !== undefined) {
				clearTimeout(reconnectTimer);
				reconnectTimer = undefined;
			}
			inFlightAbort?.abort();
			const previous = active;
			active = undefined;
			if (previous) {
				await previous.close().catch(() => {});
			}
			if (myGen !== generation || !isAlive()) {
				if (!isAlive()) dispose();
				rejectAllPending(batchAdds, goneError());
				return;
			}

			const transport = options.getTransport();
			if (
				options.refusal() !== undefined ||
				!options.isReady() ||
				!options.supportsSubscribe() ||
				!transport?.subscribeResources
			) {
				const error = unavailableError(
					`'${options.instance}' does not serve resource subscriptions on this lane`,
					'Enable resourceSubscriptions on the mounted server'
				);
				for (const uri of batchAdds.keys()) {
					if (!confirmed.has(uri)) desired.delete(uri);
				}
				rejectAllPending(batchAdds, error);
				if (desired.size > 0 && isAlive()) {
					scheduleReconnect(false);
				}
				return;
			}

			const controller = new AbortController();
			inFlightAbort = controller;
			const ackTimer = setTimeout(() => controller.abort(), ackTimeoutMs);
			let subscription: MountResourceSubscription;
			try {
				const identity = options.identity && (await options.identity());
				// The slot may have closed, or its person left, while the ID was read: nothing is opened for them.
				if (identity && (myGen !== generation || !isAlive())) throw goneError();
				subscription = await transport.subscribeResources(uris, {
					meta: { 'dev.loam/scope': scopeMeta, ...identity },
					signal: controller.signal,
					onUpdate(uri) {
						if (!isAlive()) {
							dispose();
							return;
						}
						if (myGen !== generation) return;
						if (!settled) {
							if (earlyUpdates.size < SLOT_MAX_WATCHED_URIS) earlyUpdates.add(uri);
							return;
						}
						if (confirmed.has(uri) && desired.has(uri)) scheduleNotify();
					},
					onClose({ graceful }) {
						if (myGen !== generation) return;
						if (!settled) {
							earlyClose = { graceful };
							return;
						}
						active = undefined;
						if (!isAlive()) {
							dispose();
							return;
						}
						if (desired.size > 0) scheduleReconnect(graceful);
					},
				});
			} catch (cause) {
				clearTimeout(ackTimer);
				if (inFlightAbort === controller) inFlightAbort = undefined;
				if (myGen !== generation || !isAlive()) {
					if (!isAlive()) dispose();
					rejectAllPending(batchAdds, goneError());
					return;
				}
				const code = (cause as { code?: unknown } | null | undefined)?.code;
				const transient =
					code === 'MOUNT_UNREACHABLE' ||
					code === 'MOUNT_ACCOUNT_UNAVAILABLE' ||
					code === 'MOUNT_TIMEOUT' ||
					code === 'MOUNT_SESSION_UNKNOWN' ||
					code === 'MOUNT_LIMIT';
				const rejection =
					code === 'MOUNT_ACCOUNT_UNAVAILABLE'
						? // Loam's own failure, before the instance was asked: its own words, and retryable (#5639).
							new LoamKernelError({
								code,
								...MOUNT_FAILURES[code],
								details: { rpcCode: -32602, retryable: true },
							})
						: transient
							? unavailableError(
									`'${options.instance}' could not open a resource subscription right now`,
									'Wait until the instance is reachable and subscribe again'
								)
							: refused(
									`'${options.instance}' refused to watch the requested resource URI`,
									'Watch a resource URI this instance permits in the current scope'
								);
				for (const uri of batchAdds.keys()) {
					if (!confirmed.has(uri)) desired.delete(uri);
				}
				rejectAllPending(batchAdds, rejection);
				if (desired.size > 0) {
					if (transient) {
						scheduleReconnect(false);
					} else if (isReconnect) {
						// Server explicitly refused reauthorization (e.g. revoked access): stop reconnecting.
						desired.clear();
						confirmed.clear();
					} else {
						// A newly added URI failed the replacement batch while existing desired URIs remained:
						// restore the remaining desired set cleanly.
						scheduleReconnect(true);
					}
				}
				return;
			}
			clearTimeout(ackTimer);
			if (inFlightAbort === controller) inFlightAbort = undefined;

			if (myGen !== generation || !isAlive()) {
				void subscription.close().catch(() => {});
				if (!isAlive()) dispose();
				rejectAllPending(batchAdds, goneError());
				return;
			}

			const requestedSet = new Set(uris);
			const ackSet = new Set(
				subscription.acknowledged.filter(
					(uri) => typeof uri === 'string' && requestedSet.has(uri) && desired.has(uri)
				)
			);

			if (ackSet.size === 0) {
				void subscription.close().catch(() => {});
				for (const uri of batchAdds.keys()) {
					if (!confirmed.has(uri)) desired.delete(uri);
				}
				rejectAllPending(
					batchAdds,
					refused(
						`'${options.instance}' refused to watch the requested resource URI`,
						'Watch a resource URI this instance permits in the current scope'
					)
				);
				if (isReconnect) {
					desired.clear();
					confirmed.clear();
				} else if (desired.size > 0) {
					scheduleReconnect(true);
				}
				return;
			}

			for (const uri of batchAdds.keys()) {
				if (!ackSet.has(uri)) desired.delete(uri);
			}

			active = subscription;
			reconnectAttempt = 0;
			confirmed.clear();
			for (const uri of ackSet) confirmed.add(uri);
			settled = true;

			for (const [uri, waiters] of batchAdds) {
				if (ackSet.has(uri)) {
					for (const waiter of waiters) waiter.resolve();
				} else {
					const err = refused(
						`'${options.instance}' refused to watch '${uri}'`,
						'Watch a resource URI this instance permits in the current scope'
					);
					for (const waiter of waiters) waiter.reject(err);
				}
			}
			batchAdds.clear();

			// Emit one wakeup after re-acknowledgment following a close/disconnect OR if any update
			// arrived for an acknowledged URI while `subscribeResources` was settling.
			let earlyMatched = false;
			for (const uri of earlyUpdates) {
				if (ackSet.has(uri) && desired.has(uri)) {
					earlyMatched = true;
					break;
				}
			}
			if (isReconnect || earlyMatched) {
				scheduleNotify();
			}

			if (earlyClose) {
				active = undefined;
				if (!isAlive()) {
					dispose();
				} else if (desired.size > 0) {
					scheduleReconnect(earlyClose.graceful);
				}
			}
		} finally {
			if (myGen === generation) {
				inFlight = false;
				inFlightUris.clear();
				inFlightWaiters = undefined;
				if (isAlive() && (syncDirty || pendingAdds.size > 0)) {
					scheduleSync();
				}
			}
		}
	}

	function dispose(): void {
		if (disposed) return;
		disposed = true;
		generation++;
		clearTimers();
		stopActiveAndInFlight();
		desired.clear();
		confirmed.clear();
		rejectAllPending(pendingAdds, goneError());
		options.onDispose?.();
	}

	function recheck(): boolean {
		if (!isAlive()) {
			dispose();
			return false;
		}
		return true;
	}

	return {
		async subscribe(uri: string): Promise<void> {
			if (!isAlive()) {
				dispose();
				throw goneError();
			}
			const blocked = options.refusal();
			if (blocked) {
				throw unavailableError(
					blocked.error?.message ?? 'This mounted view cannot subscribe to resources',
					blocked.error?.suggestion ?? 'Enable views = true for this mounted instance'
				);
			}
			if (
				!options.isReady() ||
				!options.supportsSubscribe() ||
				!options.getTransport()?.subscribeResources
			) {
				throw unavailableError(
					`'${options.instance}' does not advertise resource subscriptions`,
					'Enable resourceSubscriptions on the mounted server'
				);
			}
			if (!validWatchUri(uri)) {
				throw refused(
					'A mounted view watches only valid non-skill:// resource URIs',
					'Pass an absolute resource URI (never skill://)'
				);
			}
			if (
				confirmed.has(uri) &&
				desired.has(uri) &&
				!pendingAdds.has(uri) &&
				active !== undefined &&
				!inFlight &&
				!syncDirty &&
				syncTimer === undefined &&
				!syncMicrotaskQueued
			) {
				return;
			}
			if (inFlight && inFlightUris.has(uri) && desired.has(uri) && inFlightWaiters) {
				return new Promise<void>((resolve, reject) => {
					const list = inFlightWaiters?.get(uri);
					if (list) list.push({ resolve, reject });
					else inFlightWaiters?.set(uri, [{ resolve, reject }]);
				});
			}
			if (!desired.has(uri) && desired.size >= SLOT_MAX_WATCHED_URIS) {
				throw refused(
					`A mounted view watches at most ${SLOT_MAX_WATCHED_URIS} resource URIs at once`,
					'Unsubscribe from an unused URI before subscribing to another'
				);
			}
			desired.add(uri);
			syncDirty = true;
			return new Promise<void>((resolve, reject) => {
				const list = pendingAdds.get(uri);
				if (list) list.push({ resolve, reject });
				else pendingAdds.set(uri, [{ resolve, reject }]);
				scheduleSync();
			});
		},

		async unsubscribe(uri: string): Promise<void> {
			if (!isAlive()) {
				dispose();
				throw goneError();
			}
			if (typeof uri !== 'string' || uri.length === 0 || uri.length > URI_MAX_LENGTH) {
				throw refused(
					'A mounted view unsubscribes by resource URI',
					'Pass the subscribed resource URI string'
				);
			}
			const hadUri = desired.delete(uri);
			confirmed.delete(uri);
			const cancelled = refused(
				'Subscription was cancelled before acknowledgment',
				'Subscribe again if you still want updates'
			);
			const pending = pendingAdds.get(uri);
			if (pending) {
				pendingAdds.delete(uri);
				for (const waiter of pending) waiter.reject(cancelled);
			}
			const inFlightList = inFlightWaiters?.get(uri);
			if (inFlightList) {
				inFlightWaiters?.delete(uri);
				for (const waiter of inFlightList) waiter.reject(cancelled);
			}
			if (desired.size === 0) {
				generation++;
				if (syncTimer !== undefined) {
					clearTimeout(syncTimer);
					syncTimer = undefined;
				}
				syncMicrotaskQueued = false;
				syncDirty = false;
				if (reconnectTimer !== undefined) {
					clearTimeout(reconnectTimer);
					reconnectTimer = undefined;
				}
				stopActiveAndInFlight();
				confirmed.clear();
				return;
			}
			if (hadUri) {
				syncDirty = true;
				scheduleSync();
			}
		},

		recheck,
		dispose,
	};
}
