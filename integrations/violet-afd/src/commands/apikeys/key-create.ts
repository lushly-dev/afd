import { API_KEY_SCOPES, ROOT_SCOPE, hasWriteScope } from '@lushly-dev/violet-core/keys';
import type { AuditEvent } from '@lushly-dev/violet-core/types';
import { z } from 'zod';
import { type CommandResult, ErrorCodes, failure, success } from '../../types/command-result.js';
import { THEME_READ_SCOPE } from '../call-scope.js';
import { contextId, contextNow } from '../context-sources.js';

import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';
import { StoredKeySchema, auditKeySummary, auditKeyTarget, keyStoreOf } from './key-shared.js';
import { API_KEY_ID_PATTERN, BROAD_API_KEY_SCOPES, KNOWN_API_KEY_SCOPES } from './scopes.js';
import {
	type StoredApiKey,
	generateKeyToken,
	hashKeyToken,
	parseExplicitUtcTimestamp,
} from './store.js';

/** Most origins one key may list. */
export const MAX_KEY_ORIGINS = 20;

/** The largest rate limit the service's `api_keys.rate_limit` (a Postgres INTEGER) holds. */
export const MAX_KEY_RATE_LIMIT = 2_147_483_647;

const OriginSchema = z
	.string()
	.refine(
		isOrigin,
		'An origin is https://, a host and an optional port, written as a browser sends it (lowercase, no default port, no path or trailing slash), such as https://app.example; plain http only for localhost; no wildcards',
	);

const InputSchema = z.object({
	id: z
		.string()
		.regex(
			API_KEY_ID_PATTERN,
			'Use lowercase letters, digits, ".", "_" or "-" (at most 64), such as client-a-build',
		)
		.describe('Key id, never used twice, a revoked key included'),
	name: z.string().trim().min(1).max(200).describe('Who or what uses the key'),
	scopes: z
		.array(z.string())
		.min(1)
		.describe(
			`Scopes to grant: ${KNOWN_API_KEY_SCOPES.filter((scope) => scope !== ROOT_SCOPE).join(', ')}`,
		),
	node: z
		.string()
		.min(1)
		.nullable()
		.optional()
		.describe('The node the key is bound to; leave out for an unbound key'),
	origins: z
		.array(OriginSchema)
		.max(MAX_KEY_ORIGINS)
		.optional()
		.describe(
			"For a page's key (scopes ['theme:read'] and a node) only: the origins it may be used from, as a browser sends them, such as https://app.example",
		),
	rateLimit: z
		.number()
		.int()
		.positive()
		.max(MAX_KEY_RATE_LIMIT)
		.optional()
		.describe(
			"Requests per minute (the service defaults to 100); for a page's key, the ceiling over all its visitors together (default 6000), each of whom also has a per-address budget the operator sets",
		),
	expiresAt: z
		.string()
		.min(1)
		.optional()
		.describe(
			'Optional ISO-8601 expiry timestamp in the future; requests after this time are refused',
		),
});

const OutputSchema = StoredKeySchema.extend({
	/** Shown this once; store it in the consumer's secret store. */
	token: z.string(),
});

type Output = z.infer<typeof OutputSchema>;

/** Hosts a page's key may be used from over plain http: the machine's own. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** A DNS name or IPv4 address in the form a URL parser leaves it, or a bracketed IPv6 address. */
const ORIGIN_HOST =
	/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*|\[[0-9a-f:.]+\])$/;

/**
 * An origin exactly as a browser sends it in the `Origin` header, which the service compares as a
 * string: the URL parser's own serialization (lowercase scheme and host, punycode, no default port,
 * no path), https, or http on a loopback host. A wildcard, `null` or anything else is refused.
 */
export function isOrigin(value: string): boolean {
	if (value.includes('*')) return false;
	try {
		const url = new URL(value);
		if (url.origin !== value || !ORIGIN_HOST.test(url.hostname)) return false;
		return (
			url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))
		);
	} catch {
		return false;
	}
}

/** What a new key's holder should know: what is recorded but not enforced, and how far it reaches. */
function creationWarnings(key: StoredApiKey): { code: string; message: string }[] {
	const warnings: { code: string; message: string }[] = [];
	if (key.scopes.includes(THEME_READ_SCOPE)) {
		warnings.push({
			code: 'PAGE_KEY',
			message: `Every visitor of the page can read this token. It reads the resolved values of node '${key.node}' and the nodes under it, from ${key.origins.join(', ')} only; a request that does not name one of them as its Origin is refused. The origin check stops other sites' pages from using the key in their visitors' browsers; it is not authentication, since anything outside a browser can send any Origin`,
		});
	}
	if (key.node === null) {
		warnings.push({
			code: 'UNBOUND_KEY',
			message: 'The key is not bound to a node, so it reaches the whole tree',
		});
	}
	const broad = key.scopes.filter((scope) =>
		(BROAD_API_KEY_SCOPES as readonly string[]).includes(scope),
	);
	if (broad.length > 0) {
		warnings.push({
			code: 'BROAD_SCOPE',
			message: `Broad scope(s) ${broad.join(', ')}; prefer resource scopes such as tokens:read and export:read`,
		});
	}
	return warnings;
}

/**
 * The rules of a page's key (phase B3): `theme:read` alone, bound to a node, with at least one origin;
 * and origins on no other key, since the origin list is what makes a key safe to put in a page and
 * says nothing useful about a key kept out of one. Checked before the node is looked up.
 */
function pageKeyRefusal(
	scopes: readonly string[],
	node: string | null,
	origins: readonly string[],
): CommandResult<never> | null {
	const refuse = (message: string, suggestion: string) =>
		failure<never>({ code: ErrorCodes.VALIDATION_ERROR, message, suggestion, retryable: false });
	if (!scopes.includes(THEME_READ_SCOPE)) {
		return origins.length > 0
			? refuse(
					`Only a page's key, with the '${THEME_READ_SCOPE}' scope, lists origins`,
					`Leave out origins for a key kept in a secret store; for a page, make a key with scopes ['${THEME_READ_SCOPE}'], a node and its origins`,
				)
			: null;
	}
	if (scopes.length > 1) {
		return refuse(
			`A page's key carries '${THEME_READ_SCOPE}' alone, because every visitor of the page can read it; this one also asks for ${scopes
				.filter((scope) => scope !== THEME_READ_SCOPE)
				.join(', ')}`,
			`Make the page's key with scopes ['${THEME_READ_SCOPE}'], and a separate key, kept out of the page, for anything else`,
		);
	}
	if (node === null) {
		return refuse(
			`A page's key is bound to a node: unbound, it would read the resolved values of the whole tree`,
			"Set node to the page's node, the one whose themes the page switches between",
		);
	}
	if (origins.length === 0) {
		return refuse(
			`A page's key lists the origins it may be used from, and the service refuses it from any other`,
			'Set origins to the page origins that load the theme, such as ["https://app.example"]',
		);
	}
	return null;
}

/**
 * violet-key-create: make a key in the host's key store and return its token once. Only the root
 * key may call it, and it never makes another root key.
 */
export const keyCreateCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-key-create',
	description:
		'Make an API key in the key store, optionally bound to a node, and return its token once (root key only)',
	category: 'system',
	mutation: true,
	expose: VIOLET_EXPOSE,
	access: 'root',
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context) {
		const input = InputSchema.parse(rawInput);
		const store = keyStoreOf(context, 'violet-key-create');
		if ('refusal' in store) return store.refusal;

		if (store.keys.activeRootKeyIds) {
			const activeRoots = await store.keys.activeRootKeyIds();
			if (activeRoots.length > 1) {
				return failure({
					code: 'CONFLICT',
					message: `Ambiguous root keys: ${activeRoots.length} active root ('${ROOT_SCOPE}') keys exist (${activeRoots.join(', ')}); key creation is refused until one active root key remains`,
					suggestion:
						'Use violet-key-list to inspect active root keys and violet-key-revoke to revoke all but one root key',
					retryable: false,
				});
			}
		}

		const scopes = [...new Set(input.scopes)];
		if (scopes.includes(ROOT_SCOPE)) {
			return failure({
				code: ErrorCodes.VALIDATION_ERROR,
				message: `No command makes a key with the '${ROOT_SCOPE}' scope: there is one root key, seeded with the deployment`,
				suggestion:
					'Grant the scopes the key needs, such as tokens:read or read; a deployment root key is made offline with the Violet CLI (violet apikeys create) and seeded',
				retryable: false,
			});
		}
		const unknown = scopes.filter((scope) => !KNOWN_API_KEY_SCOPES.includes(scope));
		if (unknown.length > 0) {
			return failure({
				code: ErrorCodes.VALIDATION_ERROR,
				message: `Unknown scope(s): ${unknown.join(', ')}`,
				suggestion: `Use ${KNOWN_API_KEY_SCOPES.filter((scope) => scope !== ROOT_SCOPE).join(', ')}`,
				retryable: false,
			});
		}

		const pageKey = pageKeyRefusal(scopes, input.node ?? null, input.origins ?? []);
		if (pageKey) return pageKey;

		if (scopes.includes(API_KEY_SCOPES.changesApprove) && hasWriteScope(scopes)) {
			return failure({
				code: ErrorCodes.VALIDATION_ERROR,
				message: `A key cannot hold '${API_KEY_SCOPES.changesApprove}' together with a write scope`,
				suggestion: `Make separate keys: one with write scopes to propose changes, and another with '${API_KEY_SCOPES.changesApprove}' to approve them`,
				retryable: false,
			});
		}

		const node = input.node ?? null;
		const target = node === null ? null : await context.db.getNode(node);
		if (node !== null && (!target || target.deletedAt)) {
			return failure({
				code: ErrorCodes.NODE_NOT_FOUND,
				message: `Node '${node}' not found`,
				suggestion: 'Use violet-node-list to see the node ids a key can be bound to',
				retryable: false,
			});
		}

		const now = contextNow(context);
		let expiresAt: string | undefined;
		if (input.expiresAt !== undefined) {
			const canonical = parseExplicitUtcTimestamp(input.expiresAt);
			if (!canonical) {
				return failure({
					code: ErrorCodes.VALIDATION_ERROR,
					message: `Invalid expiresAt '${input.expiresAt}': must be an ISO-8601 timestamp with an explicit timezone`,
					suggestion:
						'Pass a valid ISO-8601 timestamp with a timezone in the future (such as 2027-01-01T00:00:00Z), or omit expiresAt for a key that does not expire',
					retryable: false,
				});
			}
			const parsedExpiry = Date.parse(canonical);
			const nowMs = Date.parse(now);
			if (parsedExpiry <= nowMs) {
				return failure({
					code: ErrorCodes.VALIDATION_ERROR,
					message: 'expiresAt must be in the future',
					suggestion:
						'Pass an ISO-8601 timestamp later than the current time, or omit expiresAt for a key that does not expire',
					retryable: false,
				});
			}
			expiresAt = canonical;
		}

		const token = generateKeyToken();
		const key: StoredApiKey = {
			id: input.id,
			name: input.name,
			scopes,
			node,
			origins: [...new Set(input.origins ?? [])],
			createdAt: now,
			...(expiresAt !== undefined ? { expiresAt } : {}),
			...(input.rateLimit !== undefined ? { rateLimit: input.rateLimit } : {}),
		};

		// Attribute lifecycle events to the authorized scope's key first; never store token or hash (#3819)
		const auditEvent: AuditEvent = {
			id: contextId(context),
			timestamp: key.createdAt,
			eventType: 'api_key_created',
			actor: context.scope?.key || context.actor || 'system',
			targetNode: auditKeyTarget(key.id),
			targetToken: null,
			oldValue: null,
			newValue: JSON.stringify(auditKeySummary(key)),
			metadata: JSON.stringify({
				keyId: key.id,
				name: key.name,
				scopes: [...key.scopes],
				node: key.node,
				origins: [...key.origins],
				...(key.rateLimit !== undefined ? { rateLimit: key.rateLimit } : {}),
				...(key.expiresAt !== undefined ? { expiresAt: key.expiresAt } : {}),
			}),
		};

		const tokenHash = await hashKeyToken(token);
		let outcome: 'created' | 'exists';
		if (store.keys.insertWithAudit) {
			outcome = await store.keys.insertWithAudit(key, tokenHash, auditEvent);
		} else {
			outcome = await store.keys.insert(key, tokenHash);
			if (outcome === 'created') {
				try {
					await context.db.addAuditEvent(auditEvent);
				} catch (error) {
					await store.keys.rollbackInsert?.(key.id);
					throw error;
				}
			}
		}

		if (outcome === 'exists') {
			return failure({
				code: 'ALREADY_EXISTS',
				message: `Key id '${input.id}' is taken; key ids are never used twice, a revoked key's included`,
				suggestion: 'Choose another id; violet-key-list shows the ids in use',
				retryable: false,
			});
		}

		// Guard against a concurrent violet-node-delete that committed deletedAt before revoking keys:
		// if the bound node is no longer live after insert, revoke this key immediately and refuse.
		if (node !== null) {
			const recheck = await context.db.getNode(node);
			if (!recheck || recheck.deletedAt) {
				await store.keys.revoke(key.id, contextNow(context));
				return failure({
					code: ErrorCodes.NODE_NOT_FOUND,
					message: `Node '${node}' not found`,
					suggestion: 'Use violet-node-list to see the node ids a key can be bound to',
					retryable: false,
				});
			}
		}

		return success(
			{ ...key, token },
			{
				reasoning: `Made key '${key.id}'${node ? ` bound to node '${node}'` : ', unbound'} with ${scopes.join(', ')}. The token is shown this once and is not stored; ${scopes.includes(THEME_READ_SCOPE) ? 'put it in the page that loads the theme, where every visitor can read it' : "put it in the consumer's secret store now"}.`,
				warnings: creationWarnings(key),
			},
		);
	},

	examples: [
		{
			description: "A build key for one client's branch",
			input: {
				id: 'client-a-build',
				name: 'Client A build',
				node: 'client-a',
				scopes: ['tokens:read', 'export:read'],
			},
		},
		{
			description: "A page's key: reads the resolved themes of client A's branch from its site",
			input: {
				id: 'client-a-site',
				name: 'Client A site',
				node: 'client-a',
				scopes: ['theme:read'],
				origins: ['https://client-a.example'],
			},
		},
	],
});
