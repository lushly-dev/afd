import { checkCssTokenValue } from '@lushly-dev/violet-core/css';
import {
	InheritanceResolutionError,
	resolveAncestorTokenMap,
	validateTokenId,
} from '@lushly-dev/violet-core/engine';
import { TokenMetadataSchema, TokenValueSchema } from '@lushly-dev/violet-core/types';
import { z } from 'zod';
import { ErrorCodes, failure, success } from '../../types/command-result.js';
import { contextId, contextNow } from '../context-sources.js';
import { collectRefs, resolveBoundScope, sanitizeResolutionError } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';
import { tokenIdSuggestion, unsafeValueSuggestion } from '../value-checks.js';

/**
 * Input schema for violet-token-add command
 */
const InputSchema = z.object({
	nodeId: z.string().min(1),
	tokenId: z.string().min(1),
	value: TokenValueSchema,
	metadata: TokenMetadataSchema.optional(),
	reason: z.string().optional(),
});

/**
 * Output schema for violet-token-add command
 */
const OutputSchema = z.object({
	nodeId: z.string(),
	tokenId: z.string(),
	value: TokenValueSchema,
	operationId: z.string(),
});

type Output = z.infer<typeof OutputSchema>;

/**
 * violet-token-add command
 *
 * Add a new token to a node. The token must not exist in ancestors.
 */
export const tokenAddCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-token-add',
	description: 'Add a new token to a node',
	category: 'token',
	mutation: true,
	expose: VIOLET_EXPOSE,
	nodeScope: { mode: 'subtree', refs: (input) => collectRefs(input.nodeId as string) },
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		const { db, actor } = context;

		// Parse input to apply defaults
		const input = InputSchema.parse(rawInput);

		// Reject ids that could reach Object.prototype or break CSS/SCSS names (#1957)
		const tokenIdError = validateTokenId(input.tokenId);
		if (tokenIdError) {
			return failure({
				code: ErrorCodes.VALIDATION_ERROR,
				message: tokenIdError,
				suggestion: tokenIdSuggestion,
			});
		}

		// Refuse a value its type cannot hold safely, before it can reach an export (#1325)
		const unsafe = checkCssTokenValue(input.value, input.metadata);
		if (unsafe) {
			return failure({
				code: ErrorCodes.INVALID_TOKEN_VALUE,
				message: `The value of '${input.tokenId}' ${unsafe}`,
				suggestion: unsafeValueSuggestion,
			});
		}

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

		// Check if token already exists in this node's operations
		const existingOps = await db.getOperations(input.nodeId);
		const existingAdd = existingOps.find((op) => op.tokenId === input.tokenId && op.type === 'add');
		if (existingAdd) {
			return failure({
				code: ErrorCodes.TOKEN_ALREADY_EXISTS,
				message: `Token '${input.tokenId}' already exists at node '${input.nodeId}'`,
				suggestion: `Use 'violet-token-override' to change an existing token's value`,
			});
		}

		// The token must not already be provided by an ancestor: an add op for an id that
		// is already resolved is ignored by the resolver, so reject it instead of
		// silently doing nothing.
		try {
			const inherited = await resolveAncestorTokenMap(db, node.parentId);
			if (inherited.has(input.tokenId)) {
				return failure({
					code: ErrorCodes.TOKEN_ALREADY_EXISTS,
					message: `Token '${input.tokenId}' already exists in an ancestor of node '${input.nodeId}'`,
					suggestion: `Use 'violet-token-override' to change an inherited token's value`,
				});
			}
		} catch (error) {
			if (error instanceof InheritanceResolutionError) {
				const bound = await resolveBoundScope(context);
				return failure({
					code: ErrorCodes.CIRCULAR_REFERENCE,
					message: sanitizeResolutionError(error, bound),
					suggestion: 'Remove the copy or include that creates the loop, then try again',
				});
			}
			throw error;
		}

		// Create the operation
		const operationId = contextId(context);
		const now = contextNow(context);

		await db.appendOperation({
			id: operationId,
			nodeId: input.nodeId,
			type: 'add',
			tokenId: input.tokenId,
			value: JSON.stringify(input.value),
			metadata: input.metadata ? JSON.stringify(input.metadata) : null,
			fromNode: null,
			asTokenId: null,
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
			targetToken: input.tokenId,
			oldValue: null,
			newValue: JSON.stringify({
				value: input.value,
				metadata: input.metadata,
			}),
			metadata: JSON.stringify({ reason: input.reason }),
		});

		return success(
			{
				nodeId: input.nodeId,
				tokenId: input.tokenId,
				value: input.value,
				operationId,
			},
			{
				reasoning: `Added token '${input.tokenId}' to node '${input.nodeId}'`,
				sources: [
					{ type: 'node', id: input.nodeId, title: node.name },
					{ type: 'token', id: input.tokenId },
				],
			},
		);
	},

	examples: [
		{
			description: 'Add a color token',
			input: {
				nodeId: 'xbox',
				tokenId: 'color.xbox.green',
				value: '#107C10',
			},
		},
		{
			description: 'Add a spacing token',
			input: {
				nodeId: 'xbox',
				tokenId: 'spacing.controller.padding',
				value: '24px',
				reason: 'Larger padding for controller UI',
			},
		},
	],
});
