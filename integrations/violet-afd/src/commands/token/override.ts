import { checkCssTokenValue } from '@lushly-dev/violet-core/css';
import {
	InheritanceResolutionError,
	resolveNodeTokenMap,
	validateTokenId,
} from '@lushly-dev/violet-core/engine';
import { type ResolvedToken, TokenValueSchema } from '@lushly-dev/violet-core/types';
import { z } from 'zod';
import { ErrorCodes, failure, success } from '../../types/command-result.js';
import { contextId, contextNow } from '../context-sources.js';
import {
	collectRefs,
	resolveBoundScope,
	sanitizeResolutionError,
	scopedSuggestion,
} from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';
import { tokenIdSuggestion, unsafeValueSuggestion } from '../value-checks.js';
import { previousValue } from './previous-value.js';

/**
 * Input schema for violet-token-override command
 */
const InputSchema = z.object({
	nodeId: z.string().min(1),
	tokenId: z.string().min(1),
	value: TokenValueSchema,
	reason: z.string().optional(),
});

/**
 * Output schema for violet-token-override command
 */
const OutputSchema = z.object({
	nodeId: z.string(),
	tokenId: z.string(),
	oldValue: TokenValueSchema.optional(),
	newValue: TokenValueSchema,
	operationId: z.string(),
});

type Output = z.infer<typeof OutputSchema>;

/**
 * violet-token-override command
 *
 * Override an inherited token's value at a specific node.
 */
export const tokenOverrideCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-token-override',
	description: "Override an inherited token's value",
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

		// The token must exist (inherited, included, copied or added here); overriding an
		// unknown id would otherwise create a phantom token.
		let previous: ResolvedToken | undefined;
		try {
			previous = (await resolveNodeTokenMap(db, input.nodeId)).get(input.tokenId);
			if (!previous) {
				return failure({
					code: ErrorCodes.TOKEN_NOT_FOUND,
					message: `Token '${input.tokenId}' not found in node '${input.nodeId}' or its ancestors`,
					suggestion: scopedSuggestion(
						context.scope,
						'tokens:read',
						`Use 'violet-token-add' to create a new token, or 'violet-token-resolve' to see available tokens`,
						`Use 'violet-token-add' to create a new token, or check the token id and try again`,
					),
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

		// Refuse a value the token's type cannot hold safely (#1325)
		const unsafe = checkCssTokenValue(input.value, previous.metadata);
		if (unsafe) {
			return failure({
				code: ErrorCodes.INVALID_TOKEN_VALUE,
				message: `The value of '${input.tokenId}' ${unsafe}`,
				suggestion: unsafeValueSuggestion,
			});
		}

		// The old value is what the node resolved before, even when inherited (#90)
		const existingOps = await db.getOperations(input.nodeId);
		const hadOverride = existingOps.some(
			(op) => op.tokenId === input.tokenId && op.type === 'override',
		);
		const before = previousValue(input.nodeId, previous);

		// Create the operation
		const operationId = contextId(context);
		const now = contextNow(context);

		await db.appendOperation({
			id: operationId,
			nodeId: input.nodeId,
			type: 'override',
			tokenId: input.tokenId,
			value: JSON.stringify(input.value),
			metadata: null,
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
			eventType: 'token_updated',
			actor: actor || 'system',
			targetNode: input.nodeId,
			targetToken: input.tokenId,
			oldValue: before.oldValue,
			newValue: JSON.stringify(input.value),
			metadata: JSON.stringify({ reason: input.reason, ...before.metadata }),
		});

		return success(
			{
				nodeId: input.nodeId,
				tokenId: input.tokenId,
				oldValue: previous.value,
				newValue: input.value,
				operationId,
			},
			{
				reasoning: hadOverride
					? `Updated override for '${input.tokenId}' at '${input.nodeId}'`
					: `Created override for '${input.tokenId}' at '${input.nodeId}'`,
				sources: [
					{ type: 'node', id: input.nodeId, title: node.name },
					{ type: 'token', id: input.tokenId },
				],
			},
		);
	},

	examples: [
		{
			description: 'Override accent color for Xbox',
			input: {
				nodeId: 'xbox',
				tokenId: 'color.accent.primary',
				value: '#107C10',
				reason: 'Xbox brand requires green accent',
			},
		},
		{
			description: 'Override spacing for iOS',
			input: {
				nodeId: 'xbox-ios',
				tokenId: 'spacing.base',
				value: '4px',
				reason: 'iOS HIG requires tighter spacing',
			},
		},
	],
});
