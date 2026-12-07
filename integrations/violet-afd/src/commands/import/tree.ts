import {
	TokenTreeImportInputSchema as InputSchema,
	type TokenTreeImport as Output,
	TokenTreeImportSchema as OutputSchema,
	VIOLET_EXTENSION_KEY,
	describeTokenTreeImport,
	importTokenTree,
	nodeIdFromFileName,
} from '@lushly-dev/violet-core/engine';
import { success } from '../../types/command-result.js';
import { mutationStamp } from '../context-sources.js';
import { analysisFailure, coreScope, resolveBoundScope } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';

/** The extension key and a file's node id, shared with violet-export-tree; violet-core's */
export { VIOLET_EXTENSION_KEY, nodeIdFromFileName };

/**
 * violet-import-tree command
 *
 * Build a node tree from token files, one node per file. Each file names its
 * node and parent under `$extensions["dev.lushly.violet"]`, so a whole tree can
 * live in a repo and be exported in CI without a persistent database. The work
 * is violet-core's `importTokenTree`.
 */
export const importTreeCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-import-tree',
	description:
		'Create a node tree from DTCG token files (one node per file, each naming its parent)',
	category: 'import',
	mutation: true,
	expose: VIOLET_EXPOSE,
	nodeScope: { mode: 'custom' },
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		const input = InputSchema.parse(rawInput);
		const bound = await resolveBoundScope(context);
		try {
			const report = await importTokenTree(
				coreScope(context, bound),
				input,
				mutationStamp(context),
			);
			return success(report, { reasoning: describeTokenTreeImport(report) });
		} catch (error) {
			return analysisFailure(error, context, bound);
		}
	},

	examples: [
		{
			description: 'Build a base node and a dark theme that inherits from it',
			input: {
				files: [
					{
						name: 'base.tokens.json',
						content: '{"color": {"$type": "color", "bg": {"$value": "#FFFFFF"}}}',
					},
					{
						name: 'dark.tokens.json',
						content:
							'{"$extensions": {"dev.lushly.violet": {"parent": "base", "type": "theme"}}, "color": {"bg": {"$value": "#111111"}}}',
					},
				],
			},
		},
	],
});
