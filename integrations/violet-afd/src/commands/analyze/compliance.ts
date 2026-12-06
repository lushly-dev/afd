import {
	type ComplianceInput as Input,
	ComplianceInputSchema as InputSchema,
	type ComplianceReport as Output,
	ComplianceReportSchema as OutputSchema,
	analyzeCompliance,
	describeComplianceReport,
} from '@lushly-dev/violet-core/analysis';
import { type CommandResult, success } from '../../types/command-result.js';
import { analysisFailure, collectRefs, coreScope, resolveBoundScope } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';

// =============================================================================
// Handler
// =============================================================================

async function handler(rawInput: Input, context: CommandContext): Promise<CommandResult<Output>> {
	const bound = await resolveBoundScope(context);
	try {
		const report = await analyzeCompliance(coreScope(context, bound), rawInput);
		return success(report, { reasoning: describeComplianceReport(report) });
	} catch (error) {
		return analysisFailure(error, context, bound);
	}
}

// =============================================================================
// Command Definition
// =============================================================================

export const analyzeComplianceCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-analyze-compliance',
	description: 'Generate compliance report for a node',
	category: 'analyze',
	mutation: false,
	expose: VIOLET_EXPOSE,
	nodeScope: { mode: 'subtree', refs: (input) => collectRefs(input.nodeId as string) },
	inputSchema: InputSchema,
	outputSchema: OutputSchema,
	handler,
	examples: [
		{
			description: 'Get compliance report',
			input: { nodeId: 'xbox-ios' },
		},
		{
			description: 'Get detailed color compliance',
			input: { nodeId: 'xbox-ios', filter: 'color.*', format: 'detailed' },
		},
	],
});
