import {
	OverrideTokenInputSchema as InputSchema,
	type OverriddenToken as Output,
	OverriddenTokenSchema as OutputSchema,
	TokenDomainError,
	overrideToken,
} from '@lushly-dev/violet-core/engine';
import { ErrorCodes, success } from '../../types/command-result.js';
import { mutationStamp } from '../context-sources.js';
import {
	analysisFailure,
	collectRefs,
	resolveBoundScope,
	scopedSuggestion,
} from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';

/** A token the caller cannot list is not pointed at violet-token-resolve */
function tokenNotFoundFor(error: unknown, context: CommandContext): unknown {
	if (error instanceof TokenDomainError && error.code === ErrorCodes.TOKEN_NOT_FOUND) {
		return new TokenDomainError(
			error.code,
			error.message,
			scopedSuggestion(
				context.scope,
				'tokens:read',
				error.suggestion ?? '',
				`Use 'violet-token-add' to create a new token, or check the token id and try again`,
			),
		);
	}
	return error;
}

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
		const bound = await resolveBoundScope(context);
		try {
			const { change, node, replaced } = await overrideToken(
				{ ...context, bound },
				rawInput,
				mutationStamp(context),
			);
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
			return analysisFailure(tokenNotFoundFor(error, context), context, bound);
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
