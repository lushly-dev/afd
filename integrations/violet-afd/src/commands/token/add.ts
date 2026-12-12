import {
	AddTokenInputSchema as InputSchema,
	type AddedToken as Output,
	AddedTokenSchema as OutputSchema,
	addToken,
} from '@lushly-dev/violet-core/engine';
import { success } from '../../types/command-result.js';
import { mutationStamp } from '../context-sources.js';
import { analysisFailure } from '../node-scope.js';
import { defineProtectedTokenCommand } from '../proposals/protection.js';

/**
 * violet-token-add command
 *
 * Add a new token to a node. The token must not exist in ancestors.
 */
export const tokenAddCommand = defineProtectedTokenCommand<typeof InputSchema, Output>({
	name: 'violet-token-add',
	description: 'Add a new token to a node',
	inputSchema: InputSchema,
	outputSchema: OutputSchema,
	toChange: (input) => ({
		nodeId: input.nodeId,
		change: {
			type: 'add',
			tokenId: input.tokenId,
			value: input.value,
			...(input.metadata ? { metadata: input.metadata } : {}),
			...(input.reason !== undefined ? { reason: input.reason } : {}),
		},
	}),
	async execute(input, scope, bound, context) {
		try {
			const { change, node } = await addToken(scope, input, mutationStamp(context));
			return success(change, {
				reasoning: `Added token '${change.tokenId}' to node '${change.nodeId}'`,
				sources: [
					{ type: 'node', id: change.nodeId, title: node.name },
					{ type: 'token', id: change.tokenId },
				],
			});
		} catch (error) {
			return analysisFailure(error, context, bound);
		}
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
