import {
	type DeviationsReport,
	DeviationsInputSchema as InputSchema,
	DeviationsReportSchema as OutputSchema,
	analyzeDeviations,
} from '@lushly-dev/violet-core/analysis';
import type { z } from 'zod';
import { type CommandResult, success } from '../../types/command-result.js';
import { analysisFailure, collectRefs, coreScope, resolveBoundScope } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';

type Input = z.input<typeof InputSchema>;
type Output = DeviationsReport;

// =============================================================================
// Handler
// =============================================================================

async function handler(rawInput: Input, context: CommandContext): Promise<CommandResult<Output>> {
	const bound = await resolveBoundScope(context);
	let report: Output;
	try {
		report = await analyzeDeviations(coreScope(context, bound), rawInput);
	} catch (error) {
		return analysisFailure(error, context, bound);
	}
	const { deviations, comparedTo, breakdown } = report;
	return success(report, {
		reasoning:
			comparedTo === report.nodeId
				? 'Root node has no ancestors to deviate from'
				: deviations.length === 0
					? `No deviations from '${comparedTo}'`
					: `Found ${deviations.length} deviations: ${breakdown.overrides} overrides, ${breakdown.subtractions} subtractions`,
	});
}

// =============================================================================
// Command Definition
// =============================================================================

export const analyzeDeviationsCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-analyze-deviations',
	description: 'List tokens that deviate from ancestor values',
	category: 'analyze',
	mutation: false,
	expose: VIOLET_EXPOSE,
	nodeScope: {
		mode: 'custom',
		refs: (input) => collectRefs(input.nodeId as string, input.fromAncestor as string | undefined),
	},
	inputSchema: InputSchema,
	outputSchema: OutputSchema,
	handler,
	examples: [
		{
			description: 'Find all deviations',
			input: { nodeId: 'xbox-ios' },
		},
		{
			description: 'Find color deviations from specific ancestor',
			input: { nodeId: 'xbox-ios', filter: 'color.*', fromAncestor: 'xbox' },
		},
	],
});
