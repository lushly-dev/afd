import {
	TokenTreeExportInputSchema,
	TokenTreeExportSchema,
	byCodePoint,
	describeTokenTreeExport,
	exportTokenTree,
	fileNames,
} from '@lushly-dev/violet-core/engine';
import type { z } from 'zod';
import { success } from '../../types/command-result.js';
import { analysisFailure, collectRefs, coreScope, resolveBoundScope } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';

/** Code-point order and file names for node ids, shared with violet-export-record; violet-core's */
export { byCodePoint, fileNames };

const InputSchema = TokenTreeExportInputSchema;
const OutputSchema = TokenTreeExportSchema;

type Output = z.infer<typeof OutputSchema>;

/**
 * violet-export-tree command
 *
 * Write a tree as files, one per node, each holding only that node's own
 * operations and constraints: the inverse of violet-import-tree (#1322, #2330).
 * Reading the files back with violet-import-tree builds a tree that resolves and
 * validates the same, and exporting that tree again gives the same files. The work
 * is violet-core's `exportTokenTree`.
 */
export const exportTreeCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-export-tree',
	description:
		"Write a node tree as DTCG token files, one per node with only that node's own tokens and constraints (the inverse of violet-import-tree)",
	category: 'export',
	mutation: false,
	expose: VIOLET_EXPOSE,
	nodeScope: {
		mode: 'custom',
		refs: (input) => collectRefs(input.rootId as string | undefined),
	},
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		// Parse first, so the bound scope is resolved only for valid input
		const input = InputSchema.parse(rawInput);
		const bound = await resolveBoundScope(context);
		try {
			const result = await exportTokenTree(coreScope(context, bound), input);
			return success(result, { reasoning: describeTokenTreeExport(result) });
		} catch (error) {
			return analysisFailure(error, context, bound);
		}
	},

	examples: [
		{
			description: 'Write every tree as files',
			input: {},
		},
		{
			description: 'Write one subtree as files',
			input: { rootId: 'afd-site' },
		},
	],
});
