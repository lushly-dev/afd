import { z } from 'zod';
import { ErrorCodes, failure, success } from '../../types/command-result.js';
import { revokeKeysForNodes } from '../apikeys/store.js';
import { contextId, contextNow } from '../context-sources.js';
import { collectRefs } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';

/**
 * Input schema for violet-node-delete command
 */
const InputSchema = z.object({
	id: z.string().min(1),
	reason: z.string().optional(),
	force: z.boolean().optional().default(false), // Force delete even if has children
});

/**
 * Output schema for violet-node-delete command
 */
const OutputSchema = z.object({
	id: z.string(),
	deletedAt: z.string(),
	cascade: z.boolean(),
	affectedNodes: z.array(z.string()).optional(),
	/** Ids of API keys bound to the deleted node or its deleted descendants that were revoked */
	revokedKeys: z.array(z.string()).optional(),
});

type Output = z.infer<typeof OutputSchema>;

/**
 * violet-node-delete command
 *
 * Soft-delete a node (marks as deleted, doesn't remove from database).
 */
export const nodeDeleteCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-node-delete',
	description: 'Delete a node from the design system tree (soft delete)',
	category: 'node',
	mutation: true,
	expose: VIOLET_EXPOSE,
	nodeScope: { mode: 'subtree', refs: (input) => collectRefs(input.id as string) },
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		const { db, actor } = context;

		// Parse input to apply defaults
		const input = InputSchema.parse(rawInput);

		const node = await db.getNode(input.id);

		if (!node) {
			return failure({
				code: ErrorCodes.NODE_NOT_FOUND,
				message: `Node '${input.id}' not found`,
				suggestion: `Use 'violet-node-list' to see available nodes`,
			});
		}

		if (node.deletedAt) {
			// Self-heal any bound keys left live by a prior interrupted delete before answering
			if (context.keys) {
				const priorDescendants = await db.getDescendants(input.id);
				await revokeKeysForNodes(
					context.keys,
					[input.id, ...priorDescendants.filter((d) => d.deletedAt).map((d) => d.id)],
					contextNow(context),
				);
			}
			return failure({
				code: ErrorCodes.NODE_NOT_FOUND,
				message: `Node '${input.id}' is already deleted`,
				suggestion: `The node was deleted at ${node.deletedAt}`,
			});
		}

		// Check for children
		const descendants = await db.getDescendants(input.id);
		const activeDescendants = descendants.filter((d) => !d.deletedAt);

		if (activeDescendants.length > 0 && !input.force) {
			return failure(
				{
					code: ErrorCodes.NODE_HAS_CHILDREN,
					message: `Node '${input.id}' has ${activeDescendants.length} child node(s)`,
					suggestion: 'Delete child nodes first, or use --force to cascade delete',
				},
				{
					warnings: [
						{
							code: 'HAS_CHILDREN',
							message: `Child nodes: ${activeDescendants.map((d) => d.id).join(', ')}`,
							severity: 'warning',
						},
					],
				},
			);
		}

		const now = contextNow(context);
		const affectedNodes: string[] = [
			input.id,
			...(input.force ? activeDescendants.map((d) => d.id) : []),
		];

		// Soft-delete the whole subtree atomically first so concurrent violet-key-create calls
		// see deletedAt before (or immediately after) insert, then revoke every bound key.
		// If key revocation fails transiently, restore deletedAt so retrying cannot stop at
		// "already deleted" with live keys still active.
		await db.transaction(async () => {
			for (const id of affectedNodes) {
				await db.updateNode(id, { deletedAt: now });
			}
		});

		let revokedKeys: string[] | undefined;
		if (context.keys) {
			try {
				revokedKeys = await revokeKeysForNodes(context.keys, affectedNodes, now);
			} catch (error) {
				try {
					await db.transaction(async () => {
						for (const id of affectedNodes) {
							await db.updateNode(id, { deletedAt: null });
						}
					});
				} catch {
					// If compensation also fails, a retry on the deleted node still sweeps bound keys above
				}
				throw error;
			}
		}

		// Log audit event
		await db.addAuditEvent({
			id: contextId(context),
			timestamp: now,
			eventType: 'node_deleted',
			actor: actor || 'system',
			targetNode: input.id,
			targetToken: null,
			oldValue: JSON.stringify(node),
			newValue: null,
			metadata: JSON.stringify({
				reason: input.reason,
				cascade: input.force,
				affectedNodes,
				...(revokedKeys && revokedKeys.length > 0 ? { revokedKeys } : {}),
			}),
		});

		const revokedNote =
			revokedKeys && revokedKeys.length > 0 ? `; revoked ${revokedKeys.length} bound key(s)` : '';

		return success(
			{
				id: input.id,
				deletedAt: now,
				cascade: input.force && activeDescendants.length > 0,
				affectedNodes: affectedNodes.length > 1 ? affectedNodes : undefined,
				...(revokedKeys !== undefined ? { revokedKeys } : {}),
			},
			{
				reasoning:
					affectedNodes.length > 1
						? `Deleted '${input.id}' and ${affectedNodes.length - 1} descendant(s)${revokedNote}`
						: `Deleted '${input.id}'${revokedNote}`,
				warnings:
					affectedNodes.length > 1
						? [
								{
									code: 'CASCADE_DELETE',
									message: `${affectedNodes.length - 1} descendant(s) were also deleted`,
									severity: 'warning',
								},
							]
						: undefined,
			},
		);
	},

	examples: [
		{
			description: 'Delete a node',
			input: {
				id: 'old-product',
				reason: 'No longer maintained',
			},
		},
		{
			description: 'Force delete with children',
			input: {
				id: 'deprecated-product',
				reason: 'Removing entire product line',
				force: true,
			},
		},
	],
});
