import {
	ResolveInputSchema as InputSchema,
	ResolvedNodeTokensSchema as OutputSchema,
	type ResolvedNodeTokens,
	resolveNode,
} from '@lushly-dev/violet-core/analysis';
import { success } from '../../types/command-result.js';
import { isThemeOnlyScope } from '../call-scope.js';
import { analysisFailure, collectRefs, coreScope, resolveBoundScope } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';

type Output = ResolvedNodeTokens;

/**
 * violet-token-resolve command
 *
 * Get all resolved tokens for a node with full inheritance applied.
 */
export const tokensResolveCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-token-resolve',
	description: 'Get all resolved tokens for a node with inheritance',
	category: 'token',
	mutation: false,
	expose: VIOLET_EXPOSE,
	nodeScope: { mode: 'subtree', refs: (input) => collectRefs(input.nodeId as string) },
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		const bound = await resolveBoundScope(context);
		const themeOnly = isThemeOnlyScope(context.scope);
		let resolved: Output;
		let nodeName: string;
		try {
			const found = await resolveNode(coreScope(context, bound), rawInput, { themeOnly });
			resolved = found.resolved;
			nodeName = found.node.name;
		} catch (error) {
			return analysisFailure(error, context, bound);
		}

		if (themeOnly) {
			return success(resolved, {
				reasoning: `Resolved ${resolved.total} tokens for '${resolved.nodeId}'`,
			});
		}

		// Broken references don't fail resolve (it is how you find them); they are
		// flagged per token and as warnings. Exports refuse them.
		const broken = resolved.tokens.filter((t) => t.referenceError);
		return success(resolved, {
			reasoning: `Resolved ${resolved.total} tokens for '${resolved.nodeId}' through ${resolved.ancestryChain?.length ?? 0} ancestor(s)`,
			sources: [{ type: 'node', id: resolved.nodeId, title: nodeName }],
			warnings:
				broken.length > 0
					? broken.map((t) => ({
							code: t.referenceError?.code ?? 'TOKEN_REFERENCE_NOT_FOUND',
							message: t.referenceError?.message ?? `Token '${t.id}' has a broken reference`,
							severity: 'warning' as const,
						}))
					: undefined,
		});
	},

	examples: [
		{
			description: 'Get all tokens for a node',
			input: {
				nodeId: 'xbox-ios-dark',
			},
		},
		{
			description: 'Get only color tokens',
			input: {
				nodeId: 'xbox-ios-dark',
				filter: 'color.*',
			},
		},
		{
			description: 'Get tokens with lineage information',
			input: {
				nodeId: 'xbox-ios-dark',
				includeLineage: true,
			},
		},
	],
});
