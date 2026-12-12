import {
	SubtractTokenInputSchema as InputSchema,
	type SubtractedToken as Output,
	SubtractedTokenSchema as OutputSchema,
	subtractToken,
} from '@lushly-dev/violet-core/engine';
import { success } from '../../types/command-result.js';
import { mutationStamp } from '../context-sources.js';
import { defineProtectedTokenCommand } from '../proposals/protection.js';
import { tokenChangeFailure } from './change-failure.js';

/**
 * violet-token-subtract command
 *
 * Remove a token from a node (and its descendants).
 */
export const tokenSubtractCommand = defineProtectedTokenCommand<typeof InputSchema, Output>({
	name: 'violet-token-subtract',
	description: 'Remove a token from a node',
	inputSchema: InputSchema,
	outputSchema: OutputSchema,
	toChange: (input) => ({
		nodeId: input.nodeId,
		change: { type: 'subtract', tokenId: input.tokenId },
	}),
	async execute(input, scope, bound, context) {
		try {
			const { change, node } = await subtractToken(scope, input, mutationStamp(context));
			return success(change, {
				reasoning: `Subtracted token '${change.tokenId}' from node '${change.nodeId}'`,
				sources: [
					{ type: 'node', id: change.nodeId, title: node.name },
					{ type: 'token', id: change.tokenId },
				],
			});
		} catch (error) {
			return tokenChangeFailure(error, 'subtract', context, bound);
		}
	},

	examples: [
		{
			description: 'Remove monospace font from gaming UI',
			input: {
				nodeId: 'xbox',
				tokenId: 'typography.code.monospace',
				reason: 'Xbox gaming UI has no code display',
			},
		},
	],
});
