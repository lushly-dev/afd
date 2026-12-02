import { z } from 'zod';
import { failure, success } from '../../types/command-result.js';
import { contextNow } from '../context-sources.js';
import type { CommandDefinition } from '../registry.js';
import { keyStoreOf } from './key-shared.js';

const InputSchema = z.object({
	id: z.string().min(1).describe('The id of the key to revoke'),
});

const OutputSchema = z.object({
	id: z.string(),
	revokedAt: z.string(),
	/** False when the key was already revoked; `revokedAt` is then the first revocation. */
	revokedNow: z.boolean(),
});

type Output = z.infer<typeof OutputSchema>;

/**
 * violet-key-revoke: mark a key revoked. The service refuses its next request. A revoked key stays
 * revoked; its replacement is a new key. Only the root key may call it.
 */
export const keyRevokeCommand: CommandDefinition<typeof InputSchema, Output> = {
	name: 'violet-key-revoke',
	description:
		'Revoke an API key so its next request is refused; a revoked key stays revoked (root key only)',
	category: 'system',
	mutation: true,
	access: 'root',
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context) {
		const input = InputSchema.parse(rawInput);
		const store = keyStoreOf(context, 'violet-key-revoke');
		if ('refusal' in store) return store.refusal;

		if (context.scope && input.id === context.scope.key) {
			return failure({
				code: 'CONFLICT',
				message: `Key '${input.id}' is the key making this call; revoking it would leave no key to manage keys`,
				suggestion:
					'Seed a new root key with the Violet CLI (violet apikeys create), then revoke this one with the new key',
				retryable: false,
			});
		}

		const revoked = await store.keys.revoke(input.id, contextNow(context));
		if (!revoked?.key.revokedAt) {
			return failure({
				code: 'NOT_FOUND',
				message: `No key has the id '${input.id}'`,
				suggestion: 'Use violet-key-list to see the key ids',
				retryable: false,
			});
		}

		const { key, revokedNow } = revoked;
		const revokedAt = key.revokedAt as string;
		return success(
			{ id: key.id, revokedAt, revokedNow },
			{
				reasoning: revokedNow
					? `Revoked key '${key.id}'. Its next request is refused.`
					: `Key '${key.id}' was already revoked at ${revokedAt}; nothing changed.`,
				warnings: revokedNow
					? undefined
					: [{ code: 'ALREADY_REVOKED', message: `Key '${key.id}' was already revoked` }],
			},
		);
	},

	examples: [{ description: 'Revoke a leaked key', input: { id: 'client-a-build' } }],
};
