import { z } from 'zod';
import { ErrorCodes, failure, success } from '../../types/command-result.js';
import type { CommandDefinition } from '../registry.js';
import { VIOLET_EXPOSE } from '../registry.js';
import { StoredKeySchema, keyStoreOf } from './key-shared.js';

/** Largest page `violet-key-list` returns; page through more with `offset`. */
export const MAX_KEY_PAGE = 200;

const InputSchema = z.object({
	node: z
		.string()
		.min(1)
		.optional()
		.describe('Only keys bound to this node or to a node under it; leave out for every key'),
	limit: z.number().int().min(1).max(MAX_KEY_PAGE).optional().default(50),
	offset: z.number().int().min(0).optional().default(0),
});

const OutputSchema = z.object({
	keys: z.array(StoredKeySchema),
	total: z.number(),
	offset: z.number(),
	limit: z.number(),
	hasMore: z.boolean(),
});

type Output = z.infer<typeof OutputSchema>;

/**
 * violet-key-list: the stored keys, all or those bound to a node or under it, a page at a time.
 * Never returns a token or its hash. Only the root key may call it.
 */
export const keyListCommand: CommandDefinition<typeof InputSchema, Output> = {
	name: 'violet-key-list',
	description:
		'List API keys, all or those bound to a node or under it, a page at a time; never a token or hash (root key only)',
	category: 'system',
	mutation: false,
	expose: VIOLET_EXPOSE,
	access: 'root',
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context) {
		const input = InputSchema.parse(rawInput);
		const store = keyStoreOf(context, 'violet-key-list');
		if ('refusal' in store) return store.refusal;

		let nodes: string[] | undefined;
		if (input.node !== undefined) {
			const target = await context.db.getNode(input.node);
			if (!target || target.deletedAt) {
				return failure({
					code: ErrorCodes.NODE_NOT_FOUND,
					message: `Node '${input.node}' not found`,
					suggestion:
						'Use violet-node-list to see node ids, or call violet-key-list without node to see every key',
					retryable: false,
				});
			}
			const descendants = await context.db.getDescendants(input.node);
			nodes = [input.node, ...descendants.map((node) => node.id)];
		}

		const page = await store.keys.list({ nodes, limit: input.limit, offset: input.offset });
		// The store returns no token or hash; this keeps a store that did from passing one on
		const keys = page.keys.map((key) => StoredKeySchema.parse(key));
		const end = input.offset + keys.length;
		const where = input.node ? ` bound to '${input.node}' or under it` : '';
		const revoked = keys.filter((key) => key.revokedAt !== undefined).length;

		return success(
			{
				keys,
				total: page.total,
				offset: input.offset,
				limit: input.limit,
				hasMore: end < page.total,
			},
			{
				reasoning: `${page.total} key(s)${where}; showing ${keys.length > 0 ? `${input.offset + 1}–${end}` : 'none'}${revoked > 0 ? `, ${revoked} of them revoked` : ''}`,
			},
		);
	},

	examples: [
		{ description: 'Every key', input: {} },
		{ description: "The keys on one client's branch", input: { node: 'client-a' } },
	],
};
