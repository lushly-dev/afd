import {
	type CheckSnapshotRecord as Output,
	CheckSnapshotRecordSchema as OutputSchema,
	describeCheckSnapshot,
	recordCheckSnapshot as recordIn,
} from '@lushly-dev/violet-core/analysis';
import { z } from 'zod';
import { type CommandResult, success } from '../../types/command-result.js';
import { contextId, contextNow } from '../context-sources.js';
import {
	analysisFailure,
	boundRootOrInput,
	collectRefs,
	coreScope,
	resolveBoundScope,
} from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';

export { compareIssues, issueKey } from '@lushly-dev/violet-core/analysis';

/**
 * Input schema for violet-analyze-snapshot command
 */
const InputSchema = z.object({
	rootId: z.string().min(1).optional(), // Subtree to check; defaults to every tree
});

/**
 * Check the rules on a subtree (or every tree) and store the result as a
 * snapshot taken at `takenAt`. The demo seed passes a past time to build
 * history; the command always records now. The work is violet-core's
 * `recordCheckSnapshot`.
 */
export async function recordCheckSnapshot(
	context: CommandContext,
	rootId: string | undefined,
	takenAt: string,
): Promise<CommandResult<Output>> {
	const bound = await resolveBoundScope(context);
	try {
		const record = await recordIn(coreScope(context, bound), {
			rootId,
			takenAt,
			id: () => contextId(context),
			actor: context.actor ?? null,
		});
		return success(record, { reasoning: describeCheckSnapshot(record) });
	} catch (error) {
		return analysisFailure(error, context, bound);
	}
}

/**
 * violet-analyze-snapshot command
 *
 * Check the rules on a node and its descendants (or every tree) and store the
 * results, so `violet-analyze-trends` can show true rule-check history: what was open
 * on each day, issues fixed since included. Run it on a schedule (for example
 * a daily CI job running `violet snapshot`).
 */
export const analyzeSnapshotCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-analyze-snapshot',
	description:
		'Check the rules on a node and its descendants and store the results, for rule-check history in violet-analyze-trends',
	category: 'analyze',
	mutation: true,
	expose: VIOLET_EXPOSE,
	nodeScope: {
		mode: 'custom',
		refs: (input) => collectRefs(input.rootId as string | undefined),
	},
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		const input = InputSchema.parse(rawInput);
		const bound = await resolveBoundScope(context);
		return recordCheckSnapshot(context, boundRootOrInput(bound, input.rootId), contextNow(context));
	},

	examples: [
		{ description: 'Record the rule checks across every tree', input: {} },
		{ description: 'Record the rule checks for the xbox subtree', input: { rootId: 'xbox' } },
	],
});
