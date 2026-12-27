/**
 * @fileoverview AFD-owned MCP resource subscription hub (`spec/resource-subscriptions.md`, RS1–RS5):
 * admission pipeline, slot accounting, per-caller audience filtering, revocation suppression,
 * epoch-second lifetime caps, and slow-reader backpressure coordination.
 */

import { type Actor, type Clock, systemClock } from '@lushly-dev/afd-core';
import { MAX_TIMER_MS } from '@lushly-dev/afd-core/internal/timer';
import { safeParse } from 'zod/v4/core';
import { type ContextField, contextFieldValues } from './context-fields.js';
import { issueMessage } from './issue-message.js';
import { credentialsActor } from './mcp-auth.js';
import type { Credentials } from './mcp-auth-rules.js';
import {
	assertValidNotificationUri,
	effectiveStreamLifetimeMs,
	isSkillSchemeUri,
	matchesAudienceDescriptor,
	type NormalizedSubscriptionConfig,
	principalQuotaKey,
	type ResourceAudienceSelector,
	type ResourceSubscriptionBusEvent,
	type ResourceSubscriptionCaller,
	type ResourceUpdateAudienceDescriptor,
	type ResourceUpdateOptions,
	resourceUriScheme,
	validateAudienceDescriptor,
	validateNotificationUri,
} from './resource-subscriptions-types.js';
import {
	checkEntries,
	type ResourceAuthorizer,
	type ResourceCaller,
	type ResourceProvider,
} from './resources.js';
import type { ScopeView } from './scope-view.js';

export type JsonRpcId = string | number;

/** Refusal returned by admission before a stream or subscription is opened. */
export type SubscriptionAdmissionRefusal =
	| {
			readonly kind: 'http-auth';
			readonly status: 401 | 403;
			readonly challenge?: string;
			readonly body: Record<string, unknown>;
	  }
	| {
			readonly kind: 'rpc-error';
			readonly code: -32602 | -32603 | -32600;
			readonly message: string;
			readonly data?: Record<string, unknown>;
	  };

/** Sink callbacks implemented by HTTP SSE or stdio transports to receive subscription events. */
export interface SubscriptionSink {
	/** Deliver one `notifications/resources/updated` for `uri`. */
	sendUpdate(uri: string): void;
	/** Terminate the subscription: `graceful=true` sends `SubscriptionsListenResult` when writable. */
	terminate(graceful: boolean): void;
}

export interface ListenAdmissionInput {
	readonly transport: 'http' | 'stdio';
	readonly id: JsonRpcId;
	readonly params: unknown;
	/** Scope view for protected HTTP (M6). */
	readonly view?: ScopeView;
	/** Credentials on HTTP when admitted by a host without `authConfigured` (Decision S2). */
	readonly credentials?: unknown;
	/** Whether bearer auth HTTP 401 challenges apply (as opposed to host-admitted non-bearer lane). */
	readonly bearerChallenge?: {
		readonly invalidTokenChallenge: string;
		readonly invalidTokenBody: Record<string, unknown>;
		readonly forbiddenChallenge: (missing: readonly string[]) => string;
		readonly forbiddenBody: (missing: readonly string[]) => Record<string, unknown>;
	};
	/** Trusted host-supplied context values (from `createContext`), winning over `_meta`. */
	readonly trustedValues?: Record<string, unknown>;
	/** Lazy loader for `createContext` values on protected HTTP, invoked only after Step 1 auth succeeds. */
	readonly resolveTrustedValues?: () => Promise<Record<string, unknown>>;
	/** Called when the subscription is admitted, to attach its transport sink. */
	readonly attachSink: (subscription: AdmittedSubscriptionHandle) => SubscriptionSink;
}

export interface AdmittedSubscriptionHandle {
	readonly id: JsonRpcId;
	readonly uris: readonly string[];
	readonly effectiveLifetimeMs?: number;
	readonly maxPendingEvents: number;
	/** Release this subscription's slot and timers (idempotent). */
	release(): void;
}

export type ListenAdmissionOutcome =
	| { readonly ok: true; readonly handle: AdmittedSubscriptionHandle }
	| { readonly ok: false; readonly refusal: SubscriptionAdmissionRefusal };

/** Per-connection legacy `2025-11-25` stdio subscription state. */
export interface LegacyStdioConnection {
	readonly uris: Map<string, ResourceSubscriptionCaller>;
	readonly sink: SubscriptionSink;
	closed: boolean;
}

export interface ResourceSubscriptionHubDeps {
	readonly serverInfo: { readonly name: string; readonly version: string };
	readonly config: NormalizedSubscriptionConfig;
	readonly provider: ResourceProvider;
	readonly contextFields: readonly ContextField[];
	readonly authConfigured: boolean;
	readonly authorize?: ResourceAuthorizer;
	readonly actor?: Actor;
	readonly clock?: Clock;
	readonly devMode: boolean;
	readonly onError?: (error: Error) => void;
}

interface ActiveSubscriber {
	readonly kind: 'modern-http' | 'modern-stdio' | 'legacy-stdio';
	readonly uris: Set<string>;
	readonly caller: ResourceSubscriptionCaller;
	/** Per-URI caller override for legacy stdio connections whose subscribes carry distinct `_meta`. */
	readonly legacyUriCallers?: Map<string, ResourceSubscriptionCaller>;
	readonly principalKey?: string;
	readonly sink: SubscriptionSink;
	timer?: ReturnType<typeof setTimeout>;
	/** Bounded queue of URIs waiting for a batched `authorize` re-check on protected HTTP (RS5). */
	readonly pendingAuthUris: string[];
	authInFlightCount: number;
	closed: boolean;
	readonly release: () => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Central AFD resource subscription manager shared across HTTP and stdio transports of one server.
 */
export class ResourceSubscriptionHub {
	readonly config: NormalizedSubscriptionConfig;
	readonly serverInfo: { readonly name: string; readonly version: string };
	private readonly provider: ResourceProvider;
	private readonly contextFields: readonly ContextField[];
	private readonly authConfigured: boolean;
	private readonly authorize?: ResourceAuthorizer;
	private readonly defaultActor?: Actor;
	private readonly clock: Clock;
	private readonly devMode: boolean;
	private readonly report: (error: unknown) => void;

	private openSlots = 0;
	private readonly principalSlots = new Map<string, number>();
	private readonly subscribers = new Set<ActiveSubscriber>();
	private readonly legacyConnections = new Map<LegacyStdioConnection, ActiveSubscriber>();
	private readonly busUnsubscribers: Array<() => void> = [];
	private disposed = false;

	constructor(deps: ResourceSubscriptionHubDeps) {
		this.config = deps.config;
		this.serverInfo = deps.serverInfo;
		this.provider = deps.provider;
		this.contextFields = deps.contextFields;
		this.authConfigured = deps.authConfigured;
		this.authorize = deps.authorize;
		this.defaultActor = deps.actor;
		this.clock = deps.clock ?? systemClock;
		this.devMode = deps.devMode;
		this.report = (error: unknown) => {
			try {
				const res: unknown = deps.onError?.(
					error instanceof Error ? error : new Error(String(error))
				);
				if (res instanceof Promise) res.catch(() => {});
			} catch {}
		};

		if (this.config.bus) {
			this.busUnsubscribers.push(
				this.config.bus.subscribe((event) => {
					if (!event || !validateNotificationUri(event.uri).ok) return;
					let validatedAudience: ResourceUpdateAudienceDescriptor | undefined;
					if (event.audience !== undefined) {
						try {
							validatedAudience = validateAudienceDescriptor(event.audience);
						} catch (error) {
							this.report(error);
							return;
						}
					}
					this.dispatchUpdate(event.uri, validatedAudience);
				})
			);
			if (this.config.bus.subscribeRevocations) {
				this.busUnsubscribers.push(
					this.config.bus.subscribeRevocations((selector) => {
						let validatedSelector: ResourceUpdateAudienceDescriptor;
						try {
							validatedSelector = validateAudienceDescriptor(selector);
						} catch (error) {
							this.report(error);
							return;
						}
						this.applyRevocation(validatedSelector);
					})
				);
			}
		}
	}

	/** Current occupied subscription slots across modern streams and legacy stdio URIs. */
	get activeSlotCount(): number {
		return this.openSlots;
	}

	/**
	 * Publish a resource update notification (`spec/resource-subscriptions.md`, RS4).
	 * Validates `uri` and `options.audience` synchronously; throws on invalid input or function
	 * predicate with a custom multi-process bus.
	 */
	notifyResourceUpdated(uri: string, options?: ResourceUpdateOptions): void {
		assertValidNotificationUri(uri);
		const audience = options?.audience;
		if (audience !== undefined) {
			if (typeof audience === 'function') {
				if (this.config.bus) {
					throw new TypeError(
						'notifyResourceUpdated: function audience predicates are not permitted when a custom multi-process bus is configured; use a serializable ResourceUpdateAudienceDescriptor'
					);
				}
			} else {
				const validated = validateAudienceDescriptor(audience);
				if (this.disposed) return;
				if (this.config.bus) {
					const event: ResourceSubscriptionBusEvent = { uri, audience: validated };
					this.config.bus.publish(event);
					return;
				}
				this.dispatchUpdate(uri, validated);
				return;
			}
		}
		if (this.disposed) return;
		if (this.config.bus) {
			this.config.bus.publish({ uri });
			return;
		}
		this.dispatchUpdate(uri, audience);
	}

	/**
	 * Immediately revoke all matching open HTTP subscriptions (`spec/resource-subscriptions.md`, RS5).
	 * Enforces the exact same selector validation and custom-bus fail-closed rule as `audience`.
	 */
	revokeResourceSubscriptions(selector: ResourceAudienceSelector): void {
		if (typeof selector === 'function') {
			if (this.config.bus) {
				throw new TypeError(
					'revokeResourceSubscriptions: function selectors are not permitted when a custom multi-process bus is configured; use a serializable ResourceUpdateAudienceDescriptor'
				);
			}
			if (this.disposed) return;
			this.applyRevocation(selector);
			return;
		}
		const validated = validateAudienceDescriptor(selector);
		if (this.config.bus && !this.config.bus.publishRevocation) {
			throw new Error(
				'revokeResourceSubscriptions: custom bus must implement publishRevocation() and subscribeRevocations() so revocation propagates across processes'
			);
		}
		if (this.disposed) return;
		this.applyRevocation(validated);
		if (this.config.bus?.publishRevocation) {
			this.config.bus.publishRevocation(validated);
		}
	}

	/** Admit a modern `2026-07-28` `subscriptions/listen` request in exact RS2 order (1 to 4). */
	async admitListen(input: ListenAdmissionInput): Promise<ListenAdmissionOutcome> {
		if (this.disposed) {
			return {
				ok: false,
				refusal: { kind: 'rpc-error', code: -32603, message: 'Server is shutting down' },
			};
		}

		const isHttp = input.transport === 'http';
		const rawCredentials = isHttp ? (input.view?.credentials ?? input.credentials) : undefined;
		const credentials = isPlainObject(rawCredentials)
			? (rawCredentials as unknown as Credentials)
			: undefined;
		const hasUnbindableHostCredentials =
			isHttp &&
			rawCredentials !== undefined &&
			rawCredentials !== null &&
			credentials === undefined;
		const requireHttpAuth = isHttp && this.authConfigured;

		// Step 1: Protected HTTP authorization and immediate token expiry (RS2, RS3, RS5).
		let effectiveLifetime: number | undefined;
		if (isHttp) {
			if (requireHttpAuth && !credentials) {
				return {
					ok: false,
					refusal: {
						kind: 'rpc-error',
						code: -32600,
						message: 'This server requires a verified access token',
						data: { code: 'UNAUTHORIZED' },
					},
				};
			}
			const scopeDecision = input.view?.decideRequest();
			if (input.view && scopeDecision && scopeDecision !== 'proceed') {
				if (input.bearerChallenge) {
					return {
						ok: false,
						refusal: {
							kind: 'http-auth',
							status: 403,
							challenge: input.bearerChallenge.forbiddenChallenge(scopeDecision.forbidden),
							body: input.bearerChallenge.forbiddenBody(scopeDecision.forbidden),
						},
					};
				}
				const err = input.view.insufficientScope(scopeDecision.forbidden);
				return {
					ok: false,
					refusal: {
						kind: 'rpc-error',
						code: -32600,
						message: err.message,
						data: {
							code: err.code,
							suggestion: err.suggestion,
							scopes: err.details?.scopes ?? scopeDecision.forbidden,
						},
					},
				};
			}
			if (this.authorize) {
				if (!credentials) {
					return {
						ok: false,
						refusal: {
							kind: 'rpc-error',
							code: -32600,
							message: 'This server requires a verified access token',
							data: { code: 'UNAUTHORIZED' },
						},
					};
				}
				const authCheck = await this.runAuthorize(credentials);
				if (!authCheck.ok) return { ok: false, refusal: authCheck.refusal };
			}
			const lifetime = effectiveStreamLifetimeMs(
				this.clock.now(),
				this.config.maxStreamLifetimeMs,
				credentials?.expiresAt
			);
			if (!lifetime.admit) {
				if (input.bearerChallenge) {
					return {
						ok: false,
						refusal: {
							kind: 'http-auth',
							status: 401,
							challenge: input.bearerChallenge.invalidTokenChallenge,
							body: input.bearerChallenge.invalidTokenBody,
						},
					};
				}
				return {
					ok: false,
					refusal: {
						kind: 'rpc-error',
						code: -32602,
						message: 'Access token has expired',
					},
				};
			}
			effectiveLifetime = lifetime.effectiveLifetimeMs;
		}

		// Step 2: Request parameter, URI syntax, and declared context-field validation (-32602).
		if (!isPlainObject(input.params)) {
			return {
				ok: false,
				refusal: {
					kind: 'rpc-error',
					code: -32602,
					message: 'Invalid params: notifications.resourceSubscriptions is required',
				},
			};
		}
		const notifications = input.params.notifications;
		if (!isPlainObject(notifications)) {
			return {
				ok: false,
				refusal: {
					kind: 'rpc-error',
					code: -32602,
					message: 'Invalid params: notifications.resourceSubscriptions is required',
				},
			};
		}
		const rawUris = notifications.resourceSubscriptions;
		if (!Array.isArray(rawUris) || rawUris.length === 0) {
			return {
				ok: false,
				refusal: {
					kind: 'rpc-error',
					code: -32602,
					message: 'Invalid params: notifications.resourceSubscriptions must be a non-empty array',
				},
			};
		}
		if (rawUris.length > this.config.maxUrisPerSubscription) {
			return {
				ok: false,
				refusal: {
					kind: 'rpc-error',
					code: -32602,
					message: `Too many URIs in subscriptions/listen (maximum ${this.config.maxUrisPerSubscription})`,
				},
			};
		}
		for (const item of rawUris) {
			if (typeof item !== 'string' || resourceUriScheme(item) === undefined) {
				return {
					ok: false,
					refusal: {
						kind: 'rpc-error',
						code: -32602,
						message: `Invalid resource URI: ${String(item)}`,
					},
				};
			}
		}

		let trustedValues = input.trustedValues;
		if (trustedValues === undefined && input.resolveTrustedValues) {
			try {
				trustedValues = await input.resolveTrustedValues();
			} catch (error) {
				this.report(error);
				return {
					ok: false,
					refusal: {
						kind: 'rpc-error',
						code: -32603,
						message: this.devMode && error instanceof Error ? error.message : 'Internal error',
					},
				};
			}
		}

		const ctxResult = this.resolveCallerContext(input.params._meta, trustedValues, credentials);
		if (!ctxResult.ok) return { ok: false, refusal: ctxResult.refusal };
		const caller = ctxResult.caller;

		// Step 3: Per-URI admission & deduplication (exact strings; case-insensitive skill:// refusal).
		const deduped: string[] = [];
		const seen = new Set<string>();
		for (const uri of rawUris as string[]) {
			if (!seen.has(uri)) {
				seen.add(uri);
				deduped.push(uri);
			}
		}

		const admitted = await this.filterAuthorizedUris(deduped, caller, isHttp);
		if (!admitted.ok) return { ok: false, refusal: admitted.refusal };
		if (this.disposed) {
			return {
				ok: false,
				refusal: { kind: 'rpc-error', code: -32603, message: 'Server is shutting down' },
			};
		}
		if (admitted.uris.length === 0) {
			return {
				ok: false,
				refusal: {
					kind: 'rpc-error',
					code: -32602,
					message: 'No requested resource URIs were honored for subscription',
				},
			};
		}

		// Step 4: Capacity checks (-32603): unbindable credentials (RS5, M8) -> per-principal -> global.
		let principalKey: string | undefined;
		if (
			isHttp &&
			(this.authConfigured || credentials !== undefined || hasUnbindableHostCredentials)
		) {
			if (!credentials) {
				return {
					ok: false,
					refusal: { kind: 'rpc-error', code: -32603, message: 'Internal error' },
				};
			}
			principalKey = principalQuotaKey(credentials);
			if (!principalKey) {
				return {
					ok: false,
					refusal: { kind: 'rpc-error', code: -32603, message: 'Internal error' },
				};
			}
			const usedByPrincipal = this.principalSlots.get(principalKey) ?? 0;
			if (usedByPrincipal >= this.config.maxSubscriptionsPerPrincipal) {
				return {
					ok: false,
					refusal: {
						kind: 'rpc-error',
						code: -32603,
						message: 'Per-principal subscription limit reached',
					},
				};
			}
		}
		if (this.openSlots >= this.config.maxSubscriptions) {
			return {
				ok: false,
				refusal: { kind: 'rpc-error', code: -32603, message: 'Subscription limit reached' },
			};
		}

		// Reserve 1 slot for this stream.
		this.openSlots += 1;
		if (principalKey) {
			this.principalSlots.set(principalKey, (this.principalSlots.get(principalKey) ?? 0) + 1);
		}

		let released = false;
		let subscriber: ActiveSubscriber | undefined;
		const release = () => {
			if (released) return;
			released = true;
			if (subscriber) {
				subscriber.closed = true;
				if (subscriber.timer !== undefined) {
					clearTimeout(subscriber.timer);
					subscriber.timer = undefined;
				}
				this.subscribers.delete(subscriber);
			}
			this.openSlots = Math.max(0, this.openSlots - 1);
			if (principalKey) {
				const remaining = (this.principalSlots.get(principalKey) ?? 1) - 1;
				if (remaining <= 0) this.principalSlots.delete(principalKey);
				else this.principalSlots.set(principalKey, remaining);
			}
		};

		const handle: AdmittedSubscriptionHandle = {
			id: input.id,
			uris: admitted.uris,
			effectiveLifetimeMs: effectiveLifetime,
			maxPendingEvents: this.config.maxPendingEvents,
			release,
		};
		const sink = input.attachSink(handle);
		if (released) {
			return { ok: true, handle };
		}
		subscriber = {
			kind: isHttp ? 'modern-http' : 'modern-stdio',
			uris: new Set(admitted.uris),
			caller,
			principalKey,
			sink,
			pendingAuthUris: [],
			authInFlightCount: 0,
			closed: false,
			release,
		};
		this.subscribers.add(subscriber);

		if (isHttp && effectiveLifetime !== undefined) {
			const activeSub = subscriber;
			// Node `setTimeout` caps delays at MAX_TIMER_MS; longer lifetimes re-arm in chunks.
			const armLifetimeTimer = (remainingMs: number) => {
				const step = Math.min(remainingMs, MAX_TIMER_MS);
				activeSub.timer = setTimeout(() => {
					if (activeSub.closed) return;
					const nextRemaining = remainingMs - step;
					if (nextRemaining > 0) {
						armLifetimeTimer(nextRemaining);
						return;
					}
					release();
					activeSub.sink.terminate(true);
				}, step);
				activeSub.timer.unref?.();
			};
			armLifetimeTimer(effectiveLifetime);
		}

		return { ok: true, handle };
	}

	/** Create per-connection state for a legacy `2025-11-25` stdio connection. */
	createLegacyStdioConnection(sink: SubscriptionSink): LegacyStdioConnection {
		const conn: LegacyStdioConnection = { uris: new Map(), sink, closed: false };
		return conn;
	}

	/** Release all slots held by a legacy `2025-11-25` stdio connection on close/EOF. */
	closeLegacyStdioConnection(conn: LegacyStdioConnection): void {
		if (conn.closed) return;
		conn.closed = true;
		const sub = this.legacyConnections.get(conn);
		if (sub) {
			this.legacyConnections.delete(conn);
			sub.closed = true;
			this.subscribers.delete(sub);
		}
		if (conn.uris.size > 0) {
			this.openSlots = Math.max(0, this.openSlots - conn.uris.size);
			conn.uris.clear();
		}
	}

	/** Handle legacy `2025-11-25` stdio `resources/subscribe` in exact RS2 order (1 to 4). */
	async admitLegacyStdioSubscribe(
		conn: LegacyStdioConnection,
		params: unknown,
		trustedValues?: Record<string, unknown>
	): Promise<
		| { ok: true; result: Record<string, never> }
		| { ok: false; refusal: SubscriptionAdmissionRefusal }
	> {
		if (this.disposed || conn.closed) {
			return {
				ok: false,
				refusal: { kind: 'rpc-error', code: -32603, message: 'Connection is closed' },
			};
		}
		const uri = isPlainObject(params) ? params.uri : undefined;
		if (typeof uri !== 'string') {
			return {
				ok: false,
				refusal: {
					kind: 'rpc-error',
					code: -32602,
					message: 'Invalid params: uri must be a string',
				},
			};
		}
		if (resourceUriScheme(uri) === undefined) {
			return {
				ok: false,
				refusal: {
					kind: 'rpc-error',
					code: -32602,
					message: 'Resource not found',
					data: { uri },
				},
			};
		}
		const meta = isPlainObject(params) ? params._meta : undefined;
		const ctxResult = this.resolveCallerContext(meta, trustedValues, undefined);
		if (!ctxResult.ok) {
			const ref = ctxResult.refusal;
			if (ref.kind === 'rpc-error') {
				return {
					ok: false,
					refusal: { ...ref, data: { ...ref.data, uri } },
				};
			}
			return { ok: false, refusal: ref };
		}
		const caller = ctxResult.caller;

		if (isSkillSchemeUri(uri)) {
			return {
				ok: false,
				refusal: {
					kind: 'rpc-error',
					code: -32602,
					message: 'Resource not found',
					data: { uri },
				},
			};
		}
		if (this.config.canSubscribe) {
			try {
				const allowed = await this.config.canSubscribe(uri, caller);
				if (allowed !== true) {
					return {
						ok: false,
						refusal: {
							kind: 'rpc-error',
							code: -32602,
							message: 'Resource not found',
							data: { uri },
						},
					};
				}
			} catch (error) {
				this.report(error);
				return {
					ok: false,
					refusal: {
						kind: 'rpc-error',
						code: -32602,
						message: 'Resource not found',
						data: { uri },
					},
				};
			}
		}

		if (this.disposed || conn.closed) {
			return {
				ok: false,
				refusal: { kind: 'rpc-error', code: -32603, message: 'Connection is closed' },
			};
		}

		// Step 3: idempotent re-subscribe BEFORE maxSubscriptions check (RS2).
		if (conn.uris.has(uri)) {
			conn.uris.set(uri, caller);
			return { ok: true, result: {} };
		}

		// Step 4: capacity check (1 slot per distinct legacy stdio URI).
		if (this.openSlots >= this.config.maxSubscriptions) {
			return {
				ok: false,
				refusal: { kind: 'rpc-error', code: -32603, message: 'Subscription limit reached' },
			};
		}
		conn.uris.set(uri, caller);
		this.openSlots += 1;

		let sub = this.legacyConnections.get(conn);
		if (!sub) {
			sub = {
				kind: 'legacy-stdio',
				uris: new Set([uri]),
				caller,
				legacyUriCallers: conn.uris,
				sink: conn.sink,
				pendingAuthUris: [],
				authInFlightCount: 0,
				closed: false,
				release: () => this.closeLegacyStdioConnection(conn),
			};
			this.legacyConnections.set(conn, sub);
			this.subscribers.add(sub);
		} else {
			sub.uris.add(uri);
		}
		return { ok: true, result: {} };
	}

	/** Handle legacy `2025-11-25` stdio `resources/unsubscribe` (RS2). */
	legacyStdioUnsubscribe(
		conn: LegacyStdioConnection,
		params: unknown
	):
		| { ok: true; result: Record<string, never> }
		| { ok: false; refusal: SubscriptionAdmissionRefusal } {
		const uri = isPlainObject(params) ? params.uri : undefined;
		if (typeof uri !== 'string') {
			return {
				ok: false,
				refusal: {
					kind: 'rpc-error',
					code: -32602,
					message: 'Invalid params: uri must be a string',
				},
			};
		}
		if (conn.uris.delete(uri)) {
			this.legacyConnections.get(conn)?.uris.delete(uri);
			this.openSlots = Math.max(0, this.openSlots - 1);
		}
		return { ok: true, result: {} };
	}

	/** Gracefully complete every active stream and unsubscribe from any custom bus. */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		for (const unsub of this.busUnsubscribers) {
			try {
				unsub();
			} catch (error) {
				this.report(error);
			}
		}
		this.busUnsubscribers.length = 0;

		const snapshot = [...this.subscribers];
		for (const sub of snapshot) {
			sub.release();
			sub.sink.terminate(true);
		}
		this.subscribers.clear();
		this.legacyConnections.clear();
		this.principalSlots.clear();
		this.openSlots = 0;
	}

	private async runAuthorize(
		credentials: Credentials
	): Promise<{ ok: true } | { ok: false; refusal: SubscriptionAdmissionRefusal }> {
		if (!this.authorize) return { ok: true };
		try {
			const decision = await this.authorize(credentials);
			if (!decision || typeof decision !== 'object') {
				throw new Error('authorize hook returned an invalid decision');
			}
			if (decision.ok === true) return { ok: true };
			if (
				decision.ok === false &&
				typeof decision.code === 'string' &&
				decision.code.length > 0 &&
				typeof decision.message === 'string' &&
				decision.message.length > 0
			) {
				return {
					ok: false,
					refusal: {
						kind: 'rpc-error',
						code: -32600,
						message: decision.message,
						data: { code: decision.code },
					},
				};
			}
			throw new Error('authorize hook returned an invalid decision');
		} catch (error) {
			this.report(error);
			return {
				ok: false,
				refusal: {
					kind: 'rpc-error',
					code: -32603,
					message: this.devMode && error instanceof Error ? error.message : 'Internal error',
				},
			};
		}
	}

	private resolveCallerContext(
		meta: unknown,
		trustedValues: Record<string, unknown> | undefined,
		credentials: Credentials | undefined
	):
		| { ok: true; caller: ResourceSubscriptionCaller }
		| { ok: false; refusal: SubscriptionAdmissionRefusal } {
		const rawFields: Record<string, unknown> = {
			...contextFieldValues(this.contextFields, meta),
		};
		// Trusted host-supplied context values win over `_meta` (RS3, context-fields.md).
		if (trustedValues) {
			for (const field of this.contextFields) {
				if (Object.hasOwn(trustedValues, field.name) && trustedValues[field.name] !== undefined) {
					rawFields[field.name] = trustedValues[field.name];
				}
			}
		}

		const validatedFields: Record<string, unknown> = {};
		for (const field of this.contextFields) {
			const value = rawFields[field.name];
			if (value === undefined || value === null) {
				if (field.required) {
					return {
						ok: false,
						refusal: {
							kind: 'rpc-error',
							code: -32602,
							message: `Context field '${field.name}' (${field.meta}) is required`,
							data: { field: field.name, meta: field.meta },
						},
					};
				}
				continue;
			}
			try {
				const parsed = safeParse(field.schema, value, { reportInput: true });
				if (!parsed.success) {
					const detail = parsed.error.issues.map((i) => issueMessage(i)).join('; ');
					return {
						ok: false,
						refusal: {
							kind: 'rpc-error',
							code: -32602,
							message: `Context field '${field.name}' (${field.meta}) is not valid${detail ? `: ${detail}` : ''}`,
							data: { field: field.name, meta: field.meta },
						},
					};
				}
				validatedFields[field.name] = parsed.data;
			} catch (error) {
				this.report(error);
				return {
					ok: false,
					refusal: {
						kind: 'rpc-error',
						code: -32602,
						message: `Context field '${field.name}' (${field.meta}) is not valid`,
						data: { field: field.name, meta: field.meta },
					},
				};
			}
		}

		const trustedActor =
			trustedValues && isPlainObject(trustedValues.actor)
				? (trustedValues.actor as unknown as Actor)
				: undefined;
		const actor = trustedActor ?? (credentials ? credentialsActor(credentials) : this.defaultActor);

		const caller: ResourceSubscriptionCaller = Object.freeze({
			...(credentials ? { credentials } : {}),
			...(actor ? { actor } : {}),
			...(this.contextFields.length > 0 ? { contextFields: Object.freeze(validatedFields) } : {}),
		});
		return { ok: true, caller };
	}

	private async filterAuthorizedUris(
		uris: readonly string[],
		caller: ResourceSubscriptionCaller,
		isHttp: boolean
	): Promise<{ ok: true; uris: string[] } | { ok: false; refusal: SubscriptionAdmissionRefusal }> {
		const nonSkill = uris.filter((uri) => !isSkillSchemeUri(uri));
		if (nonSkill.length === 0) return { ok: true, uris: [] };

		if (this.config.canSubscribe) {
			const honored: string[] = [];
			for (const uri of nonSkill) {
				try {
					if ((await this.config.canSubscribe(uri, caller)) === true) {
						honored.push(uri);
					}
				} catch (error) {
					this.report(error);
				}
			}
			return { ok: true, uris: honored };
		}

		// Decision S2: fail closed to provider.list(caller) on HTTP whenever authConfigured || credentials.
		if (isHttp && (this.authConfigured || caller.credentials !== undefined)) {
			let listedUris: Set<string>;
			try {
				const resourceCaller: ResourceCaller = Object.freeze(
					caller.credentials ? { credentials: caller.credentials } : {}
				);
				const entries = this.provider.list(resourceCaller);
				checkEntries(entries);
				listedUris = new Set(entries.map((entry) => entry.uri));
			} catch (error) {
				this.report(error);
				return {
					ok: false,
					refusal: {
						kind: 'rpc-error',
						code: -32603,
						message: this.devMode && error instanceof Error ? error.message : 'Internal error',
					},
				};
			}
			return { ok: true, uris: nonSkill.filter((uri) => listedUris.has(uri)) };
		}

		// Unauthenticated HTTP or stdio without canSubscribe: all valid non-skill URIs admitted.
		return { ok: true, uris: nonSkill };
	}

	private matchesSelector(
		sub: ActiveSubscriber,
		selector: ResourceAudienceSelector | undefined,
		uri?: string
	): boolean {
		if (selector === undefined) return true;
		const caller = (uri !== undefined && sub.legacyUriCallers?.get(uri)) || sub.caller;
		if (typeof selector === 'function') {
			try {
				return selector(caller) === true;
			} catch (error) {
				this.report(error);
				return false;
			}
		}
		return matchesAudienceDescriptor(selector, caller.credentials);
	}

	private isTokenExpired(sub: ActiveSubscriber): boolean {
		if (sub.kind !== 'modern-http') return false;
		const expiresAt = sub.caller.credentials?.expiresAt;
		if (expiresAt === undefined || expiresAt === null) return false;
		return typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)
			? true
			: expiresAt * 1000 <= this.clock.now();
	}

	private drainAuthorizedDeliveries(sub: ActiveSubscriber, creds: Credentials): void {
		if (sub.authInFlightCount > 0 || sub.closed) return;
		void (async () => {
			try {
				while (!sub.closed && sub.pendingAuthUris.length > 0) {
					const batch = sub.pendingAuthUris.splice(0);
					sub.authInFlightCount = batch.length;
					if (this.isTokenExpired(sub)) {
						sub.pendingAuthUris.length = 0;
						sub.release();
						sub.sink.terminate(true);
						return;
					}
					try {
						const decision = await this.authorize?.(creds);
						if (sub.closed) return;
						if (this.isTokenExpired(sub)) {
							sub.pendingAuthUris.length = 0;
							sub.release();
							sub.sink.terminate(true);
							return;
						}
						if (!decision || typeof decision !== 'object' || decision.ok !== true) {
							const validRefusal =
								decision &&
								typeof decision === 'object' &&
								decision.ok === false &&
								typeof decision.code === 'string' &&
								decision.code.length > 0 &&
								typeof decision.message === 'string' &&
								decision.message.length > 0;
							if (!validRefusal) {
								this.report(new Error('authorize hook returned an invalid decision'));
							}
							sub.pendingAuthUris.length = 0;
							sub.release();
							sub.sink.terminate(true);
							return;
						}
					} catch (error) {
						this.report(error);
						sub.pendingAuthUris.length = 0;
						sub.release();
						sub.sink.terminate(true);
						return;
					}
					for (const nextUri of batch) {
						if (sub.closed) return;
						sub.sink.sendUpdate(nextUri);
					}
					sub.authInFlightCount = 0;
				}
			} finally {
				sub.authInFlightCount = 0;
			}
		})();
	}

	private dispatchUpdate(uri: string, selector: ResourceAudienceSelector | undefined): void {
		const snapshot = [...this.subscribers];
		for (const sub of snapshot) {
			if (sub.closed || !sub.uris.has(uri)) continue;
			if (!this.matchesSelector(sub, selector, uri)) continue;

			// Post-expiry guard: never emit after credentials.expiresAt even before timer fires (RS5).
			if (this.isTokenExpired(sub)) {
				sub.pendingAuthUris.length = 0;
				sub.release();
				sub.sink.terminate(true);
				continue;
			}

			if (sub.kind === 'modern-http' && this.authorize && sub.caller.credentials) {
				// RS5 bounded undelivered queue: abort stream on overflow instead of growing unboundedly.
				if (sub.pendingAuthUris.length + sub.authInFlightCount >= this.config.maxPendingEvents) {
					sub.pendingAuthUris.length = 0;
					sub.release();
					sub.sink.terminate(false);
					continue;
				}
				sub.pendingAuthUris.push(uri);
				this.drainAuthorizedDeliveries(sub, sub.caller.credentials);
			} else {
				sub.sink.sendUpdate(uri);
			}
		}
	}

	private applyRevocation(selector: ResourceAudienceSelector): void {
		const snapshot = [...this.subscribers];
		for (const sub of snapshot) {
			if (sub.closed || sub.kind !== 'modern-http') continue;
			if (!this.matchesSelector(sub, selector)) continue;
			sub.release();
			sub.sink.terminate(true);
		}
	}
}
