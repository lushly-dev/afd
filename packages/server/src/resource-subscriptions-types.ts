/**
 * @fileoverview Types, defaults, and pure specification rules for the `resource-subscriptions` 1.0
 * profile (`spec/resource-subscriptions.md`, RS1 to RS5).
 */

import type { Actor } from '@lushly-dev/afd-core';
import { isScopeToken } from './mcp-auth-resource.js';
import type { Credentials } from './mcp-auth-rules.js';
import { type ResourceCaller, resourceUriScheme } from './resources.js';

export { resourceUriScheme };

/** Maximum concurrent open subscription slots on a server by default (RS1). */
export const DEFAULT_MAX_SUBSCRIPTIONS = 256;

/** Maximum concurrent open HTTP subscription slots per authenticated principal by default (RS1). */
export const DEFAULT_MAX_SUBSCRIPTIONS_PER_PRINCIPAL = 16;

/** Maximum URIs accepted in one `subscriptions/listen` request by default (RS1). */
export const DEFAULT_MAX_URIS_PER_SUBSCRIPTION = 64;

/** Maximum lifetime of one HTTP `subscriptions/listen` stream in ms by default (15 min, RS1). */
export const DEFAULT_MAX_STREAM_LIFETIME_MS = 900_000;

/** Maximum pending notifications buffered per open stream before closing a slow reader (RS1). */
export const DEFAULT_MAX_PENDING_EVENTS = 64;

/**
 * Caller metadata passed to `canSubscribe` and audience predicates (`spec/resource-subscriptions.md`,
 * Terms & RS3).
 */
export interface ResourceSubscriptionCaller extends ResourceCaller {
	/** Actor mapped from `createContext` or M4's default actor mapping, when available. */
	readonly actor?: Actor;
	/**
	 * Validated declared context fields read from `params._meta` (`spec/context-fields.md`), with
	 * trusted host values winning over `_meta`. On protected HTTP, `canSubscribe` MUST verify that
	 * `credentials` authorize any claimed scope rather than trusting `_meta` alone.
	 */
	readonly contextFields?: Readonly<Record<string, unknown>>;
}

/**
 * Issuer-bound principal selector (`spec/resource-subscriptions.md`, RS4; RFC 7519 §4.1.2).
 * `issuer` is required; at least one of `subject` or `clientId` must be present and non-empty.
 */
export interface ResourceAudiencePrincipal {
	readonly issuer: string;
	readonly subject?: string;
	readonly clientId?: string;
}

/**
 * Serializable audience filter safe across multi-process event buses (`spec/resource-subscriptions.md`,
 * RS4). Validation fails closed on empty objects, empty arrays, unknown keys, or invalid entries.
 */
export interface ResourceUpdateAudienceDescriptor {
	readonly principals?: readonly ResourceAudiencePrincipal[];
	readonly scopes?: readonly string[];
}

/**
 * Audience selector accepted by `notifyResourceUpdated` and `revokeResourceSubscriptions` (RS4, RS5).
 * Function predicates are permitted only with the default in-process bus; passing one with a custom
 * multi-process bus throws synchronously (fail closed).
 */
export type ResourceAudienceSelector =
	| ResourceUpdateAudienceDescriptor
	| ((caller: ResourceSubscriptionCaller) => boolean);

/** Options for `notifyResourceUpdated(uri, options)` (RS4). */
export interface ResourceUpdateOptions {
	/**
	 * Optional audience filter when a URI's content varies per caller (`ResourceCaller`). Omit only
	 * for changes shared by every authorized reader of `uri`.
	 */
	readonly audience?: ResourceAudienceSelector;
}

/** Internal event envelope carried by a multi-process {@link ResourceSubscriptionBus} (RS4). */
export interface ResourceSubscriptionBusEvent {
	readonly uri: string;
	readonly audience?: ResourceUpdateAudienceDescriptor;
}

/**
 * Optional shared event bus for multi-process HTTP deployments (`spec/resource-subscriptions.md`,
 * RS4–RS5). `audience` stays strictly internal and is stripped before wire emission.
 *
 * `publish` MUST deliver to this process's own `subscribe` listener as well as peer processes
 * (loopback delivery), because when a bus is configured `notifyResourceUpdated` publishes through
 * the bus rather than dispatching locally. Deployments that call `revokeResourceSubscriptions`
 * MUST supply `publishRevocation` and `subscribeRevocations` as a pair; supplying only one fails
 * construction, and calling `revokeResourceSubscriptions` on a custom bus without them throws so
 * revocation never stays silently local.
 */
export interface ResourceSubscriptionBus {
	publish(event: ResourceSubscriptionBusEvent): void;
	subscribe(listener: (event: ResourceSubscriptionBusEvent) => void): () => void;
	publishRevocation?(selector: ResourceUpdateAudienceDescriptor): void;
	subscribeRevocations?(listener: (selector: ResourceUpdateAudienceDescriptor) => void): () => void;
}

/** Opt-in resource subscription configuration (`spec/resource-subscriptions.md`, RS1). */
export interface ResourceSubscriptionConfig {
	readonly enabled: true;
	/** Optional per-caller authorization check for a URI before acknowledging or subscribing. */
	canSubscribe?(uri: string, caller: ResourceSubscriptionCaller): boolean | Promise<boolean>;
	/** Cap on concurrent open subscription slots on this server (default: 256). */
	readonly maxSubscriptions?: number;
	/** Cap on concurrent open HTTP subscription slots per principal (default: 16). */
	readonly maxSubscriptionsPerPrincipal?: number;
	/** Maximum URIs in one `subscriptions/listen` request before deduplication (default: 64). */
	readonly maxUrisPerSubscription?: number;
	/** Maximum lifetime of one HTTP `subscriptions/listen` stream in ms (default: 900000). */
	readonly maxStreamLifetimeMs?: number;
	/** Maximum pending notifications queued per open stream before aborting (default: 64). */
	readonly maxPendingEvents?: number;
	/** Optional custom event bus for multi-process deployments (disables function predicates). */
	readonly bus?: ResourceSubscriptionBus;
}

/** Validated, normalized subscription bounds and hooks. */
export interface NormalizedSubscriptionConfig {
	readonly canSubscribe?: ResourceSubscriptionConfig['canSubscribe'];
	readonly maxSubscriptions: number;
	readonly maxSubscriptionsPerPrincipal: number;
	readonly maxUrisPerSubscription: number;
	readonly maxStreamLifetimeMs: number;
	readonly maxPendingEvents: number;
	readonly bus?: ResourceSubscriptionBus;
}

/** True when `uri` uses the `skill://` scheme (ASCII case-insensitive per RFC 3986 §3.1). */
export function isSkillSchemeUri(uri: string): boolean {
	return resourceUriScheme(uri)?.toLowerCase() === 'skill';
}

export type NotificationUriCheck =
	| { readonly ok: true }
	| { readonly ok: false; readonly reason: 'invalid-uri' | 'skill-uri-forbidden' };

/** Validate a URI for `notifyResourceUpdated` (RS4): R2 syntax + case-insensitive `skill://` refusal. */
export function validateNotificationUri(uri: unknown): NotificationUriCheck {
	if (typeof uri !== 'string') return { ok: false, reason: 'invalid-uri' };
	const scheme = resourceUriScheme(uri);
	if (scheme === undefined) return { ok: false, reason: 'invalid-uri' };
	if (scheme.toLowerCase() === 'skill') return { ok: false, reason: 'skill-uri-forbidden' };
	return { ok: true };
}

/** Fail-fast synchronous URI validation for `notifyResourceUpdated` (RS4). */
export function assertValidNotificationUri(uri: string): void {
	const check = validateNotificationUri(uri);
	if (!check.ok) {
		throw new Error(
			check.reason === 'skill-uri-forbidden'
				? `notifyResourceUpdated: skill:// URI "${uri}" is not subscribable`
				: `notifyResourceUpdated: "${String(uri)}" is not a valid absolute resource URI`
		);
	}
}

function checkPositiveInt(name: string, value: unknown, fallback: number): number {
	if (value === undefined) return fallback;
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
		throw new RangeError(`resourceSubscriptions.${name} must be a positive integer`);
	}
	return value;
}

/**
 * Validate subscription configuration at server construction (`spec/resource-subscriptions.md`, RS1).
 *
 * @throws Error when subscriptions are enabled without a `ResourceProvider` or any bound is invalid
 */
export function normalizeSubscriptionConfig(
	config: ResourceSubscriptionConfig | undefined,
	hasProvider: boolean
): NormalizedSubscriptionConfig | undefined {
	if (config === undefined) return undefined;
	if (!config || typeof config !== 'object' || Array.isArray(config)) {
		throw new TypeError('resourceSubscriptions must be an object with enabled: true');
	}
	if (config.enabled !== true) {
		throw new TypeError('resourceSubscriptions.enabled must be true when configured');
	}
	if (!hasProvider) {
		throw new Error(
			'resourceSubscriptions requires a ResourceProvider (skills-only servers cannot enable subscriptions)'
		);
	}
	if (config.canSubscribe !== undefined && typeof config.canSubscribe !== 'function') {
		throw new TypeError('resourceSubscriptions.canSubscribe must be a function');
	}
	if (config.bus !== undefined) {
		if (
			!config.bus ||
			typeof config.bus !== 'object' ||
			typeof config.bus.publish !== 'function' ||
			typeof config.bus.subscribe !== 'function'
		) {
			throw new TypeError('resourceSubscriptions.bus must provide publish() and subscribe()');
		}
		const hasPubRev = config.bus.publishRevocation !== undefined;
		const hasSubRev = config.bus.subscribeRevocations !== undefined;
		if (hasPubRev !== hasSubRev) {
			throw new TypeError(
				'resourceSubscriptions.bus must provide publishRevocation() and subscribeRevocations() together'
			);
		}
		if (
			hasPubRev &&
			(typeof config.bus.publishRevocation !== 'function' ||
				typeof config.bus.subscribeRevocations !== 'function')
		) {
			throw new TypeError(
				'resourceSubscriptions.bus.publishRevocation and subscribeRevocations must be functions'
			);
		}
	}
	return {
		canSubscribe: config.canSubscribe ? config.canSubscribe.bind(config) : undefined,
		maxSubscriptions: checkPositiveInt(
			'maxSubscriptions',
			config.maxSubscriptions,
			DEFAULT_MAX_SUBSCRIPTIONS
		),
		maxSubscriptionsPerPrincipal: checkPositiveInt(
			'maxSubscriptionsPerPrincipal',
			config.maxSubscriptionsPerPrincipal,
			DEFAULT_MAX_SUBSCRIPTIONS_PER_PRINCIPAL
		),
		maxUrisPerSubscription: checkPositiveInt(
			'maxUrisPerSubscription',
			config.maxUrisPerSubscription,
			DEFAULT_MAX_URIS_PER_SUBSCRIPTION
		),
		maxStreamLifetimeMs: checkPositiveInt(
			'maxStreamLifetimeMs',
			config.maxStreamLifetimeMs,
			DEFAULT_MAX_STREAM_LIFETIME_MS
		),
		maxPendingEvents: checkPositiveInt(
			'maxPendingEvents',
			config.maxPendingEvents,
			DEFAULT_MAX_PENDING_EVENTS
		),
		bus: config.bus,
	};
}

const ALLOWED_DESCRIPTOR_KEYS = new Set(['principals', 'scopes']);
const ALLOWED_PRINCIPAL_KEYS = new Set(['issuer', 'subject', 'clientId']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/**
 * Strictly validate a {@link ResourceUpdateAudienceDescriptor} (`spec/resource-subscriptions.md`, RS4).
 * Fails closed on non-objects, empty objects, unrecognized keys, invalid principals, or invalid scopes.
 */
export function validateAudienceDescriptor(descriptor: unknown): ResourceUpdateAudienceDescriptor {
	if (!isPlainObject(descriptor)) {
		throw new TypeError('audience descriptor must be a plain object');
	}
	for (const key of Object.keys(descriptor)) {
		if (!ALLOWED_DESCRIPTOR_KEYS.has(key)) {
			throw new TypeError(`audience descriptor contains unrecognized key "${key}"`);
		}
	}
	const hasPrincipals = descriptor.principals !== undefined;
	const hasScopes = descriptor.scopes !== undefined;
	if (!hasPrincipals && !hasScopes) {
		throw new TypeError('audience descriptor must specify principals, scopes, or both');
	}

	let principals: ResourceAudiencePrincipal[] | undefined;
	if (hasPrincipals) {
		if (!Array.isArray(descriptor.principals) || descriptor.principals.length === 0) {
			throw new TypeError('audience.principals must be a non-empty array');
		}
		principals = [];
		for (let index = 0; index < descriptor.principals.length; index++) {
			const entry = descriptor.principals[index];
			if (!isPlainObject(entry)) {
				throw new TypeError(`audience.principals[${index}] must be a plain object`);
			}
			for (const key of Object.keys(entry)) {
				if (!ALLOWED_PRINCIPAL_KEYS.has(key)) {
					throw new TypeError(`audience.principals[${index}] contains unrecognized key "${key}"`);
				}
			}
			if (typeof entry.issuer !== 'string' || entry.issuer.length === 0) {
				throw new TypeError(`audience.principals[${index}].issuer must be a non-empty string`);
			}
			const hasSubject = entry.subject !== undefined;
			const hasClientId = entry.clientId !== undefined;
			if (!hasSubject && !hasClientId) {
				throw new TypeError(
					`audience.principals[${index}] must specify subject, clientId, or both`
				);
			}
			if (hasSubject && (typeof entry.subject !== 'string' || entry.subject.length === 0)) {
				throw new TypeError(`audience.principals[${index}].subject must be a non-empty string`);
			}
			if (hasClientId && (typeof entry.clientId !== 'string' || entry.clientId.length === 0)) {
				throw new TypeError(`audience.principals[${index}].clientId must be a non-empty string`);
			}
			principals.push({
				issuer: entry.issuer,
				...(hasSubject ? { subject: entry.subject as string } : {}),
				...(hasClientId ? { clientId: entry.clientId as string } : {}),
			});
		}
	}

	let scopes: string[] | undefined;
	if (hasScopes) {
		if (!Array.isArray(descriptor.scopes) || descriptor.scopes.length === 0) {
			throw new TypeError('audience.scopes must be a non-empty array');
		}
		scopes = [];
		for (let index = 0; index < descriptor.scopes.length; index++) {
			const scope = descriptor.scopes[index];
			if (typeof scope !== 'string' || !isScopeToken(scope)) {
				throw new TypeError(`audience.scopes[${index}] must be a valid OAuth scope token`);
			}
			scopes.push(scope);
		}
	}

	return {
		...(principals ? { principals } : {}),
		...(scopes ? { scopes } : {}),
	};
}

/**
 * Evaluate whether verified {@link Credentials} match a validated {@link ResourceUpdateAudienceDescriptor}
 * (`spec/resource-subscriptions.md`, RS4). Unauthenticated callers never match.
 */
export function matchesAudienceDescriptor(
	descriptor: ResourceUpdateAudienceDescriptor,
	credentials: Pick<Credentials, 'issuer' | 'subject' | 'clientId' | 'scopes'> | undefined | null
): boolean {
	if (!credentials) return false;
	if (descriptor.principals) {
		const matchedPrincipal = descriptor.principals.some(
			(entry) =>
				entry.issuer === credentials.issuer &&
				(entry.subject === undefined || entry.subject === credentials.subject) &&
				(entry.clientId === undefined || entry.clientId === credentials.clientId)
		);
		if (!matchedPrincipal) return false;
	}
	if (descriptor.scopes) {
		const held = new Set(credentials.scopes);
		if (!descriptor.scopes.every((scope) => held.has(scope))) return false;
	}
	return true;
}

export interface StreamLifetimeResult {
	readonly admit: boolean;
	readonly effectiveLifetimeMs: number;
}

/**
 * Compute effective HTTP stream lifetime in milliseconds from `nowMs` (ms), `maxStreamLifetimeMs` (ms),
 * and `expiresAtSec` (epoch seconds, M4) (`spec/resource-subscriptions.md`, RS5).
 */
export function effectiveStreamLifetimeMs(
	nowMs: number,
	maxStreamLifetimeMs: number,
	expiresAtSec: number | undefined | null
): StreamLifetimeResult {
	if (expiresAtSec === undefined || expiresAtSec === null) {
		return { admit: true, effectiveLifetimeMs: maxStreamLifetimeMs };
	}
	if (typeof expiresAtSec !== 'number' || !Number.isFinite(expiresAtSec)) {
		return { admit: false, effectiveLifetimeMs: 0 };
	}
	const remaining = expiresAtSec * 1000 - nowMs;
	if (remaining <= 0) {
		return { admit: false, effectiveLifetimeMs: 0 };
	}
	return { admit: true, effectiveLifetimeMs: Math.min(maxStreamLifetimeMs, remaining) };
}

/**
 * Per-principal quota key on protected/credentialed HTTP: exact `(issuer, subject, clientId)` tuple
 * (`spec/resource-subscriptions.md`, RS5). Returns `undefined` when credentials are unbindable (M8).
 */
export function principalQuotaKey(
	credentials: Pick<Credentials, 'issuer' | 'subject' | 'clientId'>
): string | undefined {
	if (
		typeof credentials.issuer !== 'string' ||
		credentials.issuer.length === 0 ||
		typeof credentials.subject !== 'string' ||
		credentials.subject.length === 0 ||
		typeof credentials.clientId !== 'string' ||
		credentials.clientId.length === 0
	) {
		return undefined;
	}
	return JSON.stringify([credentials.issuer, credentials.subject, credentials.clientId]);
}
