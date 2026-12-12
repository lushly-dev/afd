import { formatPathForScope } from '@lushly-dev/violet-core/analysis';
import { findDependencyPath, validateTokenId } from '@lushly-dev/violet-core/engine';
import { z } from 'zod';
import { ErrorCodes, failure, success } from '../../types/command-result.js';
import { contextId, contextNow } from '../context-sources.js';
import { collectRefs, resolveBoundScope } from '../node-scope.js';
import { refuseIfProtectedCopy, withTreeWriteLock } from '../proposals/protection.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';
import { tokenIdSuggestion } from '../value-checks.js';
import { resolvePreviousValue } from './previous-value.js';

/**
 * Input schema for violet-token-copy command
 */
const InputSchema = z.object({
	nodeId: z.string().min(1),
	tokenId: z.string().min(1),
	fromNode: z.string().min(1),
	asTokenId: z.string().optional(), // Rename if copying to a different name
	reason: z.string().optional(),
});

/**
 * Output schema for violet-token-copy command
 */
const OutputSchema = z.object({
	nodeId: z.string(),
	tokenId: z.string(),
	fromNode: z.string(),
	fromTokenId: z.string(),
	operationId: z.string(),
});

type Output = z.infer<typeof OutputSchema>;

/**
 * violet-token-copy command
 *
 * Copy a token's value from another node (not necessarily an ancestor).
 */
export const tokenCopyCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-token-copy',
	description: "Copy a token's value from another node",
	category: 'token',
	mutation: true,
	expose: VIOLET_EXPOSE,
	nodeScope: {
		mode: 'subtree',
		refs: (input) => collectRefs(input.nodeId as string, input.fromNode as string),
	},
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		const { db, actor } = context;

		// Parse input to apply defaults
		const input = InputSchema.parse(rawInput);

		// Reject ids that could reach Object.prototype or break CSS/SCSS names (#1957)
		const targetTokenId = input.asTokenId ?? input.tokenId;
		const tokenIdError = validateTokenId(targetTokenId);
		if (tokenIdError) {
			return failure({
				code: ErrorCodes.VALIDATION_ERROR,
				message: tokenIdError,
				suggestion: tokenIdSuggestion,
			});
		}

		return withTreeWriteLock(context, async () => {
			// Verify target node exists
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

			// Verify source node exists
			const sourceNode = await db.getNode(input.fromNode);
			if (!sourceNode) {
				return failure({
					code: ErrorCodes.NODE_NOT_FOUND,
					message: `Source node '${input.fromNode}' not found`,
					suggestion: `Use 'violet-node-list' to see available nodes`,
				});
			}

			if (sourceNode.deletedAt) {
				return failure({
					code: ErrorCodes.NODE_NOT_FOUND,
					message: `Source node '${input.fromNode}' has been deleted`,
					suggestion: `Use 'violet-node-list' to see the nodes that are not deleted`,
				});
			}

			// A node resolves its copy sources through the same inheritance resolver it
			// is being resolved by, so copying from the node itself (under any token id)
			// is always self-referential.
			if (input.nodeId === input.fromNode) {
				return failure({
					code: ErrorCodes.VALIDATION_ERROR,
					message: `Cannot copy a token from node '${input.nodeId}' to itself`,
					suggestion:
						'Choose a different source node, or use violet-token-add or violet-token-override on this node',
				});
			}

			// Reject copies that would close a loop (e.g. A <- B then B <- A, or copying
			// from a descendant of the target). The source must not depend on the target
			// through parent, include, or existing copy relationships.
			const bound = await resolveBoundScope(context);
			const cyclePath = await findDependencyPath(db, input.fromNode, input.nodeId);
			if (cyclePath) {
				return failure({
					code: ErrorCodes.CIRCULAR_REFERENCE,
					message: `Copying from '${input.fromNode}' to '${input.nodeId}' would create a circular reference`,
					suggestion: `'${input.fromNode}' already depends on '${input.nodeId}' (${formatPathForScope(cyclePath, bound)})`,
				});
			}

			const protectedRefusal = await refuseIfProtectedCopy(context, bound, {
				nodeId: input.nodeId,
				tokenId: input.tokenId,
				fromNode: input.fromNode,
				...(input.asTokenId !== undefined ? { asTokenId: input.asTokenId } : {}),
			});
			if (protectedRefusal) return protectedRefusal;

			// The value the copy replaces, when the node already had the token (#90)
			const before = await resolvePreviousValue(db, input.nodeId, targetTokenId);

			// Create the operation
			const operationId = contextId(context);
			const now = contextNow(context);

			await db.appendOperation({
				id: operationId,
				nodeId: input.nodeId,
				type: 'copy',
				// For copy operations `tokenId` is the SOURCE token on `fromNode`; the id the
				// value lands under on this node is `asTokenId` (or `tokenId` when not renamed).
				// The resolver looks the source up by `tokenId` and stores it as `asTokenId`.
				tokenId: input.tokenId,
				value: null,
				metadata: null,
				fromNode: input.fromNode,
				asTokenId: input.asTokenId ?? null,
				toAncestor: null,
				reason: input.reason || null,
				author: actor || null,
				createdAt: now,
			});

			// Log audit event
			await db.addAuditEvent({
				id: contextId(context),
				timestamp: now,
				eventType: 'token_created',
				actor: actor || 'system',
				targetNode: input.nodeId,
				targetToken: targetTokenId,
				oldValue: before.oldValue,
				newValue: JSON.stringify({
					copy: true,
					fromNode: input.fromNode,
					fromTokenId: input.tokenId,
				}),
				metadata: JSON.stringify({ reason: input.reason, ...before.metadata }),
			});

			return success(
				{
					nodeId: input.nodeId,
					tokenId: targetTokenId,
					fromNode: input.fromNode,
					fromTokenId: input.tokenId,
					operationId,
				},
				{
					reasoning: `Copied '${input.tokenId}' from '${input.fromNode}' to '${
						input.nodeId
					}'${input.asTokenId ? ` as '${input.asTokenId}'` : ''}`,
					sources: [
						{ type: 'node', id: input.nodeId, title: node.name },
						{ type: 'node', id: input.fromNode, title: sourceNode.name },
						{ type: 'token', id: input.tokenId },
					],
				},
			);
		});
	},

	examples: [
		{
			description: 'Copy accent color from VS Code to Azure',
			input: {
				nodeId: 'azure',
				tokenId: 'color.accent.primary',
				fromNode: 'vscode',
				reason: 'Aligning Azure accent with VS Code',
			},
		},
		{
			description: 'Copy and rename',
			input: {
				nodeId: 'xbox',
				tokenId: 'color.brand.primary',
				fromNode: 'global-base',
				asTokenId: 'color.xbox.signature',
				reason: 'Creating Xbox-specific alias',
			},
		},
	],
});
