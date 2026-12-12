import {
	TokenFileImportInputSchema as InputSchema,
	type TokenFileImport as Output,
	TokenFileImportSchema as OutputSchema,
	describeTokenFileImport,
	importTokenFile,
} from '@lushly-dev/violet-core/engine';
import { success } from '../../types/command-result.js';
import { mutationStamp } from '../context-sources.js';
import { analysisFailure, collectRefs, coreScope, resolveBoundScope } from '../node-scope.js';
import { refuseIfProtectedJsonImport, withTreeWriteLock } from '../proposals/protection.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';

/**
 * violet-import-json command
 *
 * Import tokens from Style Dictionary or DTCG JSON.
 */
export const importJsonCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-import-json',
	description: 'Import tokens from Style Dictionary or DTCG JSON',
	category: 'import',
	mutation: true,
	expose: VIOLET_EXPOSE,
	nodeScope: { mode: 'subtree', refs: (input) => collectRefs(input.targetNode as string) },
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		const input = InputSchema.parse(rawInput);
		const run = async () => {
			const bound = await resolveBoundScope(context);
			const protectedRefusal = await refuseIfProtectedJsonImport(context, bound, input);
			if (protectedRefusal) return protectedRefusal;
			try {
				const report = await importTokenFile(
					coreScope(context, bound),
					input,
					mutationStamp(context),
				);
				return success(report, { reasoning: describeTokenFileImport(report) });
			} catch (error) {
				return analysisFailure(error, context, bound);
			}
		};
		return input.dryRun ? run() : withTreeWriteLock(context, run);
	},

	examples: [
		{
			description: 'Import tokens into a node',
			input: {
				content: '{"color": {"primary": {"value": "#0078D4"}}}',
				targetNode: 'global-base',
			},
		},
		{
			description: 'Import with merge (override existing)',
			input: {
				content: '{"color": {"primary": {"value": "#FF0000"}}}',
				targetNode: 'global-base',
				merge: true,
			},
		},
		{
			description: 'Dry run validation',
			input: {
				content: '{"color": {"primary": {"value": "#0078D4"}}}',
				targetNode: 'global-base',
				dryRun: true,
			},
		},
	],
});
