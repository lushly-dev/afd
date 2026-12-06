import {
	TokenMatrixInputSchema as InputSchema,
	type TokenMatrixReport as Output,
	TokenMatrixReportSchema as OutputSchema,
	analyzeTokenMatrix,
	computeTokenMatrix as computeIn,
	countTokenMatrix as countIn,
	describeTokenMatrix,
} from '@lushly-dev/violet-core/analysis';
import type { Node } from '@lushly-dev/violet-core/types';
import { success } from '../../types/command-result.js';
import { analysisFailure, collectRefs, coreScope, resolveBoundScope } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';

export {
	MAX_MATRIX_NODES,
	MAX_MATRIX_PAGE_SIZE,
	type MatrixCell,
	MatrixCellSchema,
	type MatrixCellState,
	MatrixCellStateSchema,
	type MatrixGroupBy,
	MatrixGroupBySchema,
	type MatrixNode,
	type MatrixRow,
	type MatrixRowCounts,
	type MatrixSort,
	MatrixSortSchema,
	type TokenMatrix,
} from '@lushly-dev/violet-core/analysis';

type MatrixOptions = Parameters<typeof countIn>[2];

/**
 * Walk every column's chain and count each token × node cell, as the caller's bound key sees
 * them. Shared by violet-token-matrix, violet-node-graph (token trace), violet-token-compare and
 * violet-change-impact; the work is violet-core's `countTokenMatrix`.
 */
export async function countTokenMatrix(
	context: CommandContext,
	columns: Node[],
	options: MatrixOptions = {},
): ReturnType<typeof countIn> {
	const bound = await resolveBoundScope(context);
	return countIn(coreScope(context, bound), columns, options);
}

/**
 * Every row of a matrix with its cells described, for callers that compare
 * whole matrices (violet-token-compare, violet-change-impact).
 */
export async function computeTokenMatrix(
	context: CommandContext,
	columns: Node[],
	options: MatrixOptions = {},
): ReturnType<typeof computeIn> {
	const bound = await resolveBoundScope(context);
	return computeIn(coreScope(context, bound), columns, options);
}

/**
 * violet-token-matrix command
 *
 * Resolve tokens across many nodes at once and report, for every token × node
 * cell, the value and how it got there. Powers the Matrix view and answers
 * "what is this token everywhere?" in one call.
 */
export const tokensMatrixCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-token-matrix',
	description: 'Resolve tokens across many nodes and show how each value got there',
	category: 'token',
	mutation: false,
	expose: VIOLET_EXPOSE,
	nodeScope: {
		mode: 'custom',
		refs: (input) =>
			collectRefs(input.rootId as string | undefined, input.nodeIds as string[] | undefined),
	},
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		const bound = await resolveBoundScope(context);
		try {
			const report = await analyzeTokenMatrix(coreScope(context, bound), rawInput);
			return success(report, {
				reasoning: describeTokenMatrix(report, {
					summaryOnly: InputSchema.parse(rawInput).summaryOnly,
				}),
				sources: report.nodes.map((node) => ({ type: 'node', id: node.id, title: node.name })),
			});
		} catch (error) {
			return analysisFailure(error, context, bound);
		}
	},

	examples: [
		{
			description: 'Every token across every node',
			input: {},
		},
		{
			description: 'Color tokens across the xbox subtree',
			input: { rootId: 'xbox', filter: 'color.*' },
		},
		{
			description: 'Token counts per category, without rows, to load one category at a time',
			input: { groupBy: 'category', summaryOnly: true },
		},
		{
			description: 'The first 200 color tokens across every node; pass page.nextCursor for more',
			input: { category: 'color', limit: 200 },
		},
		{
			description: 'The page of 100 color tokens holding color.text.primary, for a link to it',
			input: { category: 'color', limit: 100, around: 'color.text.primary' },
		},
		{
			description: 'Rows grouped by category, token ids in reverse order within each group',
			input: { groupBy: 'category', sort: 'token-desc' },
		},
		{
			description: 'Only tokens that differ between three nodes, with constraint violations',
			input: {
				nodeIds: ['xbox-ios', 'xbox-android', 'xbox-ios-dark'],
				onlyVarying: true,
				includeViolations: true,
			},
		},
	],
});
