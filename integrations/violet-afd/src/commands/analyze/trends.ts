import {
	TrendsInputSchema as InputSchema,
	type TrendsReport as Output,
	TrendsReportSchema as OutputSchema,
	analyzeTrends,
	describeTrendsReport,
} from '@lushly-dev/violet-core/analysis';
import { success } from '../../types/command-result.js';
import { contextMillis } from '../context-sources.js';
import { analysisFailure, collectRefs, coreScope, resolveBoundScope } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';

export { MAX_TREND_DAYS, type TrendDay, daysBetween } from '@lushly-dev/violet-core/analysis';

/**
 * violet-analyze-trends command
 *
 * "Is it getting better or worse?" for a node and its descendants: changes per
 * day from the audit log, and the rule issues open now spread over the days
 * their failing values were last set. The audit log records changes, not past
 * check results, so an issue fixed since then is not counted on earlier days;
 * rule checks recorded with `violet-analyze-snapshot` add that true history.
 */
export const analyzeTrendsCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-analyze-trends',
	description:
		'Changes per day, open rule issues by the day their value was set, and recorded rule checks, for a node and its descendants',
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
			// The host's clock, the one analyze.snapshot stamps checks with (#3932)
			const report = await analyzeTrends(coreScope(context, bound), rawInput, {
				now: contextMillis(context),
			});
			return success(report, { reasoning: describeTrendsReport(report) });
		} catch (error) {
			return analysisFailure(error, context, bound);
		}
	},

	examples: [
		{
			description: 'The last 90 days across the system',
			input: {},
		},
		{
			description: 'The xbox subtree over the last 4 weeks',
			input: { rootId: 'xbox', since: '4w' },
		},
	],
});
