import {
	type HealthReport,
	HealthInputSchema as InputSchema,
	HealthReportSchema as OutputSchema,
	analyzeHealth,
	describeHealthReport,
} from '@lushly-dev/violet-core/analysis';
import { success } from '../../types/command-result.js';
import { contextMillis } from '../context-sources.js';
import { analysisFailure, collectRefs, coreScope, resolveBoundScope } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';

export {
	type HealthDeprecation,
	type HealthFlag,
	type HealthNode,
	compareTokenMaps,
} from '@lushly-dev/violet-core/analysis';

/**
 * violet-analyze-health command
 *
 * One report for "which products drift most, where do violations cluster, who
 * owns what, and which links are risky": per node, its own customizations by
 * category, drift against a baseline, violations by severity, owner, status and
 * coupling (mix-ins and copies), with flags for redundant overrides, sibling
 * borrows and deprecated nodes that still have children, and totals for each
 * node's subtree. Deprecated nodes also report their plan (sunset date and
 * replacement) and usage, with flags for a date without a replacement, a
 * replacement that is deprecated or gone, and a node kept past its sunset.
 */
export const analyzeHealthCommand = defineVioletCommand<typeof InputSchema, HealthReport>({
	name: 'violet-analyze-health',
	description:
		'Health report per node: customizations by category, drift against a baseline, violations, owner, status, deprecation plans, coupling and risk flags',
	category: 'analyze',
	mutation: false,
	expose: VIOLET_EXPOSE,
	nodeScope: {
		mode: 'custom',
		refs: (input) => {
			const baseline = input.baseline as string | undefined;
			return collectRefs(
				input.rootId as string | undefined,
				baseline && baseline !== 'parent' && baseline !== 'root' ? baseline : undefined,
			);
		},
	},
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		const bound = await resolveBoundScope(context);
		try {
			// The host's clock, so a deprecation's daysLeft agrees with what the app writes (#4228)
			const report = await analyzeHealth(coreScope(context, bound), rawInput, {
				now: contextMillis(context),
			});
			return success(report, { reasoning: describeHealthReport(report) });
		} catch (error) {
			return analysisFailure(error, context, bound);
		}
	},

	examples: [
		{
			description: 'Health of every node, drift against each parent',
			input: {},
		},
		{
			description: 'The office subtree ranked by drift from the root',
			input: { rootId: 'office', baseline: 'root', sort: 'drift' },
		},
		{
			description: 'How far every node strays from a reference product, without constraint checks',
			input: { baseline: 'office', includeViolations: false },
		},
	],
});
