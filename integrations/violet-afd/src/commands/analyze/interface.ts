import {
	InterfaceCheckInputSchema as InputSchema,
	type InterfaceCheckReport,
	InterfaceCheckReportSchema as OutputSchema,
	checkInterface,
} from '@lushly-dev/violet-core/analysis';
import { success } from '../../types/command-result.js';
import { analysisFailure, collectRefs, coreScope, resolveBoundScope } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';

type Output = InterfaceCheckReport;

/**
 * violet-interface-check command
 *
 * Check that every token id of a component library's interface resolves in each
 * theme node, to a value its type can hold (#1323).
 */
export const interfaceCheckCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-interface-check',
	description:
		"Check that every token id of a component interface (such as violet-elements' tokens/interface.json) resolves in each theme node",
	category: 'analyze',
	mutation: false,
	expose: VIOLET_EXPOSE,
	nodeScope: {
		mode: 'custom',
		refs: (input) => collectRefs(input.nodes as string[] | undefined),
	},
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		const input = InputSchema.parse(rawInput);
		const ids = Object.keys(input.interface.tokens);
		const bound = await resolveBoundScope(context);
		let report: Output;
		try {
			report = await checkInterface(coreScope(context, bound), input);
		} catch (error) {
			return analysisFailure(error, context, bound);
		}
		const { complete, missing, invalid, leaked } = report;
		const nodeIds = report.nodes;
		return success(report, {
			reasoning: complete
				? `All ${ids.length} interface ids resolve in ${nodeIds.length} node(s)`
				: `${missing.length} missing, ${invalid.length} invalid and ${leaked.length} leaked across ${nodeIds.length} node(s), of ${ids.length} interface ids`,
			...(complete
				? {}
				: {
						suggestions: [
							"Add each missing id with 'violet-token-add' on the node the themes share, or with 'violet-token-override' in a theme that lacks it",
							"Fix each invalid value with 'violet-token-override' at the node that sets it (see violet-token-lineage)",
							...(leaked.length > 0
								? [
										'Replace leaked private-prefix or global-tier tokens in interface.json with purpose-named semantic tokens',
									]
								: []),
						],
					}),
		});
	},

	examples: [
		{
			description: 'Check every theme node against an interface',
			input: {
				interface: {
					contractVersion: 2,
					tokens: { 'color.surface.page': { property: '--color-surface-page', type: 'color' } },
				},
			},
		},
		{
			description: 'Check two nodes',
			input: {
				interface: { contractVersion: 2, tokens: { 'size.focus.width': { type: 'dimension' } } },
				nodes: ['example/light', 'example/dark'],
			},
		},
	],
});
