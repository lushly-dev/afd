import {
	ResetTokenInputSchema as InputSchema,
	type ResetToken as Output,
	ResetTokenSchema as OutputSchema,
	resetToken,
} from '@lushly-dev/violet-core/engine';
import { success } from '../../types/command-result.js';
import { mutationStamp } from '../context-sources.js';
import { analysisFailure, collectRefs } from '../node-scope.js';
import { runProtectedTokenMutation } from '../proposals/protection.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';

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
		const input = InputSchema.parse(rawInput);
		return runProtectedTokenMutation(
			context,
			input.nodeId,
			{
				type: 'reset',
				tokenId: input.tokenId,
				...(input.toAncestor !== undefined ? { toAncestor: input.toAncestor } : {}),
			},
			async (scope, bound) => {
				try {
					const { change, node } = await resetToken(scope, input, mutationStamp(context));
					return success(change, {
						reasoning: `Reset token '${change.tokenId}' at '${change.nodeId}' to value from '${change.toAncestor}'`,
						sources: [
							{ type: 'node', id: change.nodeId, title: node.name },
							{ type: 'token', id: change.tokenId },
						],
					});
				} catch (error) {
					return analysisFailure(error, context, bound);
				}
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
