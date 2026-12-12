import {
	OverrideTokenInputSchema as InputSchema,
	type OverriddenToken as Output,
	OverriddenTokenSchema as OutputSchema,
	overrideToken,
} from '@lushly-dev/violet-core/engine';
import { success } from '../../types/command-result.js';
import { mutationStamp } from '../context-sources.js';
import { defineProtectedTokenCommand } from '../proposals/protection.js';
import { tokenChangeFailure } from './change-failure.js';

/**
 * violet-token-override command
 *
 * Override an inherited token's value at a specific node.
 */
export const tokenOverrideCommand = defineProtectedTokenCommand<typeof InputSchema, Output>({
	name: 'violet-token-override',
	description: "Override an inherited token's value",
	inputSchema: InputSchema,
	outputSchema: OutputSchema,
	toChange: (input) => ({
		nodeId: input.nodeId,
		change: {
			type: 'override',
			tokenId: input.tokenId,
			value: input.value,
			...(input.reason !== undefined ? { reason: input.reason } : {}),
		},
	}),
	async execute(input, scope, bound, context) {
		try {
			const { change, node, replaced } = await overrideToken(scope, input, mutationStamp(context));
			return success(change, {
				reasoning: replaced
					? `Updated override for '${change.tokenId}' at '${change.nodeId}'`
					: `Created override for '${change.tokenId}' at '${change.nodeId}'`,
				sources: [
					{ type: 'node', id: change.nodeId, title: node.name },
					{ type: 'token', id: change.tokenId },
				],
			});
		} catch (error) {
			return tokenChangeFailure(error, 'override', context, bound);
		}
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
