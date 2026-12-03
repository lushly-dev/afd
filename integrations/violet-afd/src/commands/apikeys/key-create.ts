import type { AuditEvent } from '@lushly-dev/violet-core/types';
import { z } from 'zod';
import { ErrorCodes, failure, success } from '../../types/command-result.js';
import { ROOT_SCOPE } from '../call-scope.js';
import { contextId, contextNow } from '../context-sources.js';
import type { CommandDefinition } from '../registry.js';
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
	.refine(isOrigin, 'An origin is a scheme, host and optional port, such as https://example.com');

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
		.describe("For a page's key: the origins it may be used from"),
	rateLimit: z
		.number()
		.int()
		.positive()
		.max(MAX_KEY_RATE_LIMIT)
		.optional()
		.describe('Requests per minute (the service defaults to 100)'),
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

function isOrigin(value: string): boolean {
	try {
		const url = new URL(value);
		return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value;
	} catch {
		return false;
	}
}

/** What a new key's holder should know: what is recorded but not enforced, and how far it reaches. */
function creationWarnings(key: StoredApiKey): { code: string; message: string }[] {
	const warnings: { code: string; message: string }[] = [];
	if (key.origins.length > 0) {
		warnings.push({
			code: 'BINDING_NOT_ENFORCED',
			message:
				'The origins are recorded but not yet enforced: until page-key origin checks ship, the key may be called from any origin',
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
 * violet-key-create: make a key in the host's key store and return its token once. Only the root
 * key may call it, and it never makes another root key.
 */
export const keyCreateCommand: CommandDefinition<typeof InputSchema, Output> = {
	name: 'violet-key-create',
	description:
		'Make an API key in the key store, optionally bound to a node, and return its token once (root key only)',
	category: 'system',
	mutation: true,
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

		const node = input.node ?? null;
		const target = node === null ? null : await context.db.getNode(node);
		if (node !== null && (!target || target.deletedAt)) {
			return failure({
				code: ErrorCodes.NODE_NOT_FOUND,
				message: `Node '${node}' not found`,
				suggestion: 'Use node.list to see the node ids a key can be bound to',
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

		// Guard against a concurrent node.delete that committed deletedAt before revoking keys:
		// if the bound node is no longer live after insert, revoke this key immediately and refuse.
		if (node !== null) {
			const recheck = await context.db.getNode(node);
			if (!recheck || recheck.deletedAt) {
				await store.keys.revoke(key.id, contextNow(context));
				return failure({
					code: ErrorCodes.NODE_NOT_FOUND,
					message: `Node '${node}' not found`,
					suggestion: 'Use node.list to see the node ids a key can be bound to',
					retryable: false,
				});
			}
		}

		return success(
			{ ...key, token },
			{
				reasoning: `Made key '${key.id}'${node ? ` bound to node '${node}'` : ', unbound'} with ${scopes.join(', ')}. The token is shown this once and is not stored; put it in the consumer's secret store now.`,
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
	],
};
