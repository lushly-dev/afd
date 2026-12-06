import {
	TokenFileValidationInputSchema as InputSchema,
	type TokenFileValidation as Output,
	TokenFileValidationSchema as OutputSchema,
	describeTokenFileCheck,
	validateTokenFile,
} from '@lushly-dev/violet-core/engine';
import { success } from '../../types/command-result.js';
import { analysisFailure, collectRefs, coreScope, resolveBoundScope } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';

/**
 * violet-import-validate command
 *
 * Validate import content without committing changes.
 */
export const importValidateCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-import-validate',
	description: 'Validate import content and show diff without committing',
	category: 'import',
	mutation: false,
	expose: VIOLET_EXPOSE,
	nodeScope: { mode: 'subtree', refs: (input) => collectRefs(input.targetNode as string) },
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		const input = InputSchema.parse(rawInput);
		const bound = await resolveBoundScope(context);
		try {
			const check = await validateTokenFile(coreScope(context, bound), input);
			return success(check.report, { reasoning: describeTokenFileCheck(check) });
		} catch (error) {
			return analysisFailure(error, context, bound);
		}
	},

	examples: [
		{
			description: 'Validate JSON import',
			input: {
				content: '{"color": {"primary": {"value": "#0078D4"}}}',
				targetNode: 'global-base',
			},
		},
	],
});
