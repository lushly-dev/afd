import { z } from 'zod';
import { ErrorCodes, failure, success } from '../../types/command-result.js';
import { contextId, contextNow } from '../context-sources.js';
import { collectRefs, resolveBoundScope } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';
import { resolvePreviousValue } from './previous-value.js';

/**
 * Input schema for violet-token-reset command
 */
const InputSchema = z.object({
	nodeId: z.string().min(1),
	tokenId: z.string().min(1),
	toAncestor: z.string().optional(), // Specific ancestor, defaults to parent
	reason: z.string().optional(),
});

/**
 * Output schema for violet-token-reset command
 */
const OutputSchema = z.object({
	nodeId: z.string(),
	tokenId: z.string(),
	toAncestor: z.string(),
	operationId: z.string(),
});

type Output = z.infer<typeof OutputSchema>;

/**
 * violet-token-reset command
 *
 * Reset a token to an ancestor's value, undoing local overrides.
 */
export const tokenResetCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-token-reset',
	description: "Reset a token to an ancestor's value",
	category: 'token',
	mutation: true,
	expose: VIOLET_EXPOSE,
	nodeScope: {
		mode: 'subtree',
		refs: (input) => collectRefs(input.nodeId as string, input.toAncestor as string | undefined),
	},
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		const { db, actor } = context;

		// Parse input to apply defaults
		const input = InputSchema.parse(rawInput);
		const bound = await resolveBoundScope(context);

		// Verify node exists
		const node = await db.getNode(input.nodeId);
		if (!node) {
			return failure({
				code: ErrorCodes.NODE_NOT_FOUND,
				message: `Node '${input.nodeId}' not found`,
				suggestion: `Use 'violet-node-list' to see available nodes`,
			});
		}

		if (node.deletedAt) {
			return failure({
				code: ErrorCodes.NODE_NOT_FOUND,
				message: `Node '${input.nodeId}' has been deleted`,
				suggestion: `Use 'violet-node-list' to see the nodes that are not deleted`,
			});
		}

		// A reset only lands on an ancestor of the node; anything else would be a
		// stored no-op (see the reset rules in resolver.ts)
		if (!node.parentId) {
			return failure({
				code: ErrorCodes.INVALID_PARENT,
				message: `'${input.nodeId}' is a root node, so it has no ancestor to reset to`,
				suggestion: `Use 'violet-token-override' or 'violet-token-subtract' to change a root's token`,
			});
		}
		let targetAncestor = input.toAncestor;
		if (targetAncestor) {
			const ancestryChain = await db.getAncestryChain(input.nodeId);
			if (!ancestryChain.includes(targetAncestor)) {
				const visibleAncestors = bound
					? ancestryChain.filter((id) => bound.liveIds.has(id))
					: ancestryChain;
				return failure({
					code: ErrorCodes.INVALID_PARENT,
					message: `'${targetAncestor}' is not an ancestor of '${input.nodeId}'`,
					suggestion:
						visibleAncestors.length > 0
							? `Valid ancestors: ${visibleAncestors.join(', ')}`
							: 'Omit toAncestor to reset to the inherited value',
				});
			}
		} else {
			// Default to parent
			targetAncestor = node.parentId;
		}

		// The value the reset replaces, even when inherited (#90)
		const before = await resolvePreviousValue(db, input.nodeId, input.tokenId);

		// Create the operation
		const operationId = contextId(context);
		const now = contextNow(context);

		await db.appendOperation({
			id: operationId,
			nodeId: input.nodeId,
			type: 'reset',
			tokenId: input.tokenId,
			value: null,
			metadata: null,
			fromNode: null,
			asTokenId: null,
			toAncestor: targetAncestor,
			reason: input.reason || null,
			author: actor || null,
			createdAt: now,
		});

		// Log audit event
		await db.addAuditEvent({
			id: contextId(context),
			timestamp: now,
			eventType: 'token_updated',
			actor: actor || 'system',
			targetNode: input.nodeId,
			targetToken: input.tokenId,
			oldValue: before.oldValue,
			newValue: JSON.stringify({ reset: true, toAncestor: targetAncestor }),
			metadata: JSON.stringify({ reason: input.reason, ...before.metadata }),
		});

		return success(
			{
				nodeId: input.nodeId,
				tokenId: input.tokenId,
				toAncestor: targetAncestor,
				operationId,
			},
			{
				reasoning: `Reset token '${input.tokenId}' at '${input.nodeId}' to value from '${targetAncestor}'`,
				sources: [
					{ type: 'node', id: input.nodeId, title: node.name },
					{ type: 'token', id: input.tokenId },
				],
			},
		);
	},

	examples: [
		{
			description: 'Reset to parent value',
			input: {
				nodeId: 'xbox-experimental',
				tokenId: 'color.accent.primary',
				reason: 'Experiment concluded, reverting',
			},
		},
		{
			description: 'Reset to specific ancestor',
			input: {
				nodeId: 'xbox-ios-dark',
				tokenId: 'spacing.base',
				toAncestor: 'global-base',
				reason: 'Re-aligning with brand guidelines',
			},
		},
	],
});
