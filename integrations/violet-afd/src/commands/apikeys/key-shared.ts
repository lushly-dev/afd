import { z } from 'zod';
import { type CommandResult, ErrorCodes, failure } from '../../types/command-result.js';
import type { CommandContext } from '../registry.js';
import type { KeyStore, StoredApiKey } from './store.js';

/** A stored key as the key commands return it: never a token or its hash. */
export const StoredKeySchema = z.object({
	id: z.string(),
	name: z.string(),
	scopes: z.array(z.string()),
	node: z.string().nullable(),
	origins: z.array(z.string()),
	rateLimit: z.number().optional(),
	createdAt: z.string(),
	expiresAt: z.string().optional(),
	lastUsedAt: z.string().optional(),
	revokedAt: z.string().optional(),
});

/**
 * Audit `targetNode` for API key lifecycle events (#3819). Prefixed with `key:` so key ids
 * (which are arbitrary slugs) cannot collide with token-tree node ids or leak into node/subtree
 * audit queries, following the non-node target convention in `webhooks/register.ts`.
 */
export function auditKeyTarget(keyId: string): string {
	return `key:${keyId}`;
}

/**
 * Safe allow-listed summary of a stored key for audit event payloads. Never includes a token or
 * its hash.
 */
export function auditKeySummary(key: StoredApiKey): Record<string, unknown> {
	return {
		id: key.id,
		name: key.name,
		scopes: [...key.scopes],
		node: key.node,
		origins: [...key.origins],
		...(key.rateLimit !== undefined ? { rateLimit: key.rateLimit } : {}),
		createdAt: key.createdAt,
		...(key.expiresAt !== undefined ? { expiresAt: key.expiresAt } : {}),
		...(key.revokedAt !== undefined ? { revokedAt: key.revokedAt } : {}),
	};
}

/** The context's key store, or the refusal for a host that keeps no keys. */
export function keyStoreOf(
	context: CommandContext,
	command: string,
): { keys: KeyStore } | { refusal: CommandResult<never> } {
	if (context.keys) return { keys: context.keys };
	return {
		refusal: failure<never>({
			code: ErrorCodes.NOT_IMPLEMENTED,
			message: `${command} needs a key store, and this host keeps no keys`,
			suggestion:
				'Run it where keys are kept: a hosted Violet service with a database. To make a deployment root key offline, use the Violet CLI (violet apikeys create)',
			retryable: false,
		}),
	};
}
