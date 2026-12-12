import { ProposalStatusSchema } from '@lushly-dev/violet-core/types';
import { z } from 'zod';
import { success } from '../../types/command-result.js';
import { collectRefs, nodeNotFoundForScope, resolveBoundScope } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';
import { MAX_PROPOSAL_PAGE, ProposalSummaryItemSchema, toProposalSummaryItem } from './shared.js';

const InputSchema = z.object({
	status: ProposalStatusSchema.optional().describe(
		'Filter by status (open, applied, declined, stale)',
	),
	node: z.string().min(1).optional().describe('Filter by target node id'),
	proposedBy: z.string().min(1).optional().describe('Filter by proposing key id'),
	limit: z.number().int().min(1).max(MAX_PROPOSAL_PAGE).optional().default(50),
	offset: z.number().int().min(0).optional().default(0),
});

const OutputSchema = z.object({
	proposals: z.array(ProposalSummaryItemSchema),
	total: z.number(),
	offset: z.number(),
	limit: z.number(),
	hasMore: z.boolean(),
});

type Output = z.infer<typeof OutputSchema>;

/**
 * violet-proposal-list: list proposals a page at a time, filtered by status, node or proposer.
 * A bound key sees only proposals targeting nodes in its branch, totals included.
 */
export const proposalListCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-proposal-list',
	description: 'List change proposals a page at a time, filtered by status, node or proposer',
	category: 'proposal',
	mutation: false,
	expose: VIOLET_EXPOSE,
	nodeScope: {
		mode: 'custom',
		refs: (input) => collectRefs(input.node as string | undefined),
	},
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		const input = InputSchema.parse(rawInput);
		const bound = await resolveBoundScope(context);

		let nodeIds: string[] | undefined;
		if (input.node !== undefined) {
			const target = await context.db.getNode(input.node);
			if (!target || target.deletedAt) {
				return nodeNotFoundForScope(input.node, context.scope);
			}
			nodeIds = [input.node];
		} else if (bound) {
			nodeIds = [...bound.liveIds];
		}

		const page = await context.db.listProposals({
			status: input.status,
			nodeIds,
			proposedBy: input.proposedBy,
			limit: input.limit,
			offset: input.offset,
		});

		const proposals = page.proposals.map((proposal) => toProposalSummaryItem(proposal, bound));
		const end = input.offset + proposals.length;

		return success(
			{
				proposals,
				total: page.total,
				offset: input.offset,
				limit: input.limit,
				hasMore: end < page.total,
			},
			{
				reasoning: `${page.total} proposal(s) found; showing ${proposals.length > 0 ? `${input.offset + 1}–${end}` : 'none'}`,
			},
		);
	},

	examples: [
		{
			description: 'List open proposals on the shared base',
			input: { status: 'open', node: 'base' },
		},
		{
			description: 'List proposals opened by a specific key',
			input: { proposedBy: 'author-agent' },
		},
	],
});
