import {
	ChangePreviewError,
	ChangeImpactInputSchema as InputSchema,
	type ChangeImpactReport as Output,
	ChangeImpactReportSchema as OutputSchema,
	type ResolvedBoundScope,
	analyzeChangeImpact,
	describeImpactSummary,
} from '@lushly-dev/violet-core/analysis';
import { type CommandResult, failure, success } from '../../types/command-result.js';
import { mutationStamp } from '../context-sources.js';
import { analysisFailure, collectRefs, coreScope, resolveBoundScope } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';
import { tokenChangeFailure } from '../token/change-failure.js';

/**
 * A change the preview could not stage, answered as its token change command would answer, with
 * the change named first.
 */
function previewFailure(
	error: ChangePreviewError,
	context: CommandContext,
	bound: ResolvedBoundScope | null,
): CommandResult<never> {
	const { change } = error;
	const refused = tokenChangeFailure(error.cause, change.type, context, bound).error;
	return failure({
		code: error.code,
		message: `Cannot preview ${change.type} '${change.tokenId}': ${refused?.message ?? error.cause.message}`,
		suggestion: refused?.suggestion,
	});
}

/**
 * violet-change-impact command
 *
 * Dry-run token operations on a node and report the effect across the graph:
 * per affected node, before → after, whether its own customization shields
 * it, how the change reaches it, and which constraint violations it would
 * introduce or resolve. Nothing is written: the changes are staged on a
 * read-only overlay of the database.
 */
export const changesImpactCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-change-impact',
	description:
		'Preview token changes on a node without writing them: who changes, who is shielded, and which rule violations appear or clear',
	category: 'analyze',
	mutation: false,
	expose: VIOLET_EXPOSE,
	nodeScope: {
		mode: 'custom',
		refs: (input) => {
			const list =
				(input.changes as Array<{ type: string; toAncestor?: string }> | undefined) ?? [];
			return collectRefs(
				input.nodeId as string,
				...list.map((c) => (c.type === 'reset' ? c.toAncestor : undefined)),
			);
		},
	},
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		// Parse input to apply defaults
		const input = InputSchema.parse(rawInput);
		const bound = await resolveBoundScope(context);
		try {
			const { report, node } = await analyzeChangeImpact(
				coreScope(context, bound),
				input,
				mutationStamp(context),
			);
			const pageNote = report.page
				? ` (showing ${report.nodes.length} of ${report.page.total} from offset ${report.page.offset}${report.page.hasMore ? ', more available' : ''})`
				: '';
			return success(report, {
				reasoning: `Previewed ${report.changes.length} change(s) on '${report.nodeId}' across ${report.summary.nodes} node(s)${pageNote}: ${describeImpactSummary(report.summary)}. Nothing was written.`,
				sources: [{ type: 'node', id: node.id, title: node.name }],
			});
		} catch (error) {
			if (error instanceof ChangePreviewError) return previewFailure(error, context, bound);
			return analysisFailure(error, context, bound);
		}
	},

	examples: [
		{
			description: 'What happens if the root accent colour changes?',
			input: {
				nodeId: 'global',
				changes: [{ type: 'override', tokenId: 'color.accent.primary', value: '#C50F1F' }],
			},
		},
		{
			description: 'Remove a token from a product, without checking rules',
			input: {
				nodeId: 'xbox',
				changes: [{ type: 'subtract', tokenId: 'color.focus' }],
				includeViolations: false,
			},
		},
		{
			description: 'Reset a theme customization back to the product value',
			input: {
				nodeId: 'xbox-dark',
				changes: [{ type: 'reset', tokenId: 'color.accent.primary', toAncestor: 'xbox' }],
			},
		},
	],
});
