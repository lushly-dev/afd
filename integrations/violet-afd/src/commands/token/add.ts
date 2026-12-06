import {
	AddTokenInputSchema as InputSchema,
	type AddedToken as Output,
	AddedTokenSchema as OutputSchema,
	addToken,
} from '@lushly-dev/violet-core/engine';
import { success } from '../../types/command-result.js';
import { mutationStamp } from '../context-sources.js';
import { analysisFailure, collectRefs, coreScope, resolveBoundScope } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';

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
		const bound = await resolveBoundScope(context);
		try {
			const { change, node } = await addToken(
				coreScope(context, bound),
				rawInput,
				mutationStamp(context),
			);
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
