import {
	SubtractTokenInputSchema as InputSchema,
	type SubtractedToken as Output,
	SubtractedTokenSchema as OutputSchema,
	subtractToken,
} from '@lushly-dev/violet-core/engine';
import { success } from '../../types/command-result.js';
import { mutationStamp } from '../context-sources.js';
import { collectRefs, coreScope, resolveBoundScope } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';
import { tokenChangeFailure } from './change-failure.js';

/**
 * violet-token-subtract command
 *
 * Remove a token from a node (and its descendants).
 */
export const tokenSubtractCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-token-subtract',
	description: 'Remove a token from a node',
	category: 'token',
	mutation: true,
	expose: VIOLET_EXPOSE,
	nodeScope: { mode: 'subtree', refs: (input) => collectRefs(input.nodeId as string) },
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		const bound = await resolveBoundScope(context);
		try {
			const { change, node } = await subtractToken(
				coreScope(context, bound),
				rawInput,
				mutationStamp(context),
			);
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
