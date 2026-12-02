import { z } from 'zod';
import { type CommandResult, ErrorCodes, failure } from '../../types/command-result.js';
import type { CommandContext } from '../registry.js';
import type { KeyStore } from './store.js';

/** A stored key as the key commands return it: never a token or its hash. */
export const StoredKeySchema = z.object({
	id: z.string(),
	name: z.string(),
	scopes: z.array(z.string()),
	node: z.string().nullable(),
	origins: z.array(z.string()),
	rateLimit: z.number().optional(),
	createdAt: z.string(),
	lastUsedAt: z.string().optional(),
	revokedAt: z.string().optional(),
});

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
