import {
	ViolationsInputSchema as InputSchema,
	type NodeViolation,
	ViolationsReportSchema as OutputSchema,
	type ViolationsReport,
	analyzeViolations,
	nodeViolations as nodeViolationsIn,
} from '@lushly-dev/violet-core/analysis';
import { success } from '../../types/command-result.js';
import { analysisFailure, collectRefs, coreScope, resolveBoundScope } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';

export { NodeViolationSchema } from '@lushly-dev/violet-core/analysis';
export type { NodeViolation };

/**
 * Violations on one node, each with where its failing value is set; null when
 * the node can't be resolved or validated (e.g. a copy/include cycle).
 */
export async function nodeViolations(
	context: CommandContext,
	node: { id: string; owner?: string | null },
	severity: NodeViolation['severity'] | undefined,
): Promise<NodeViolation[] | null> {
	const bound = await resolveBoundScope(context);
	return nodeViolationsIn(coreScope(context, bound), node, severity);
}

/**
 * violet-analyze-violations command
 *
 * Every constraint violation across a subtree in one list: which node, which
 * token and rule, the measured vs. required value, where the failing value is
 * set, and who owns the node. Answers "where are the problems?" without
 * checking nodes one at a time.
 */
export const analyzeViolationsCommand = defineVioletCommand<typeof InputSchema, ViolationsReport>({
	name: 'violet-analyze-violations',
	description:
		'List every constraint violation across a subtree, with the node, rule, values and owner',
	category: 'analyze',
	mutation: false,
	expose: VIOLET_EXPOSE,
	nodeScope: {
		mode: 'custom',
		refs: (input) => collectRefs(input.rootId as string | undefined),
	},
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		const bound = await resolveBoundScope(context);
		try {
			const { checked, ...report } = await analyzeViolations(coreScope(context, bound), rawInput);
			const { total, nodes, unresolved } = report.summary;
			return success(report, {
				reasoning: `${total} violation(s) on ${nodes} of ${checked} node(s)${unresolved.length > 0 ? `; ${unresolved.length} node(s) could not be checked` : ''}`,
			});
		} catch (error) {
			return analysisFailure(error, context, bound);
		}
	},

	examples: [
		{
			description: 'Every violation in the system',
			input: {},
		},
		{
			description: 'Errors only, within the office subtree',
			input: { rootId: 'office', severity: 'error' },
		},
	],
});
