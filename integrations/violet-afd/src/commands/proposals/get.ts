import {
	MAX_IMPACT_NODE_PAGE,
	describeImpactSummary,
	scopeImpactReport,
} from '@lushly-dev/violet-core/analysis';
import { z } from 'zod';
import { success } from '../../types/command-result.js';
import { resolveBoundScope } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';
import {
	type ProposalDetailOutput,
	ProposalDetailOutputSchema,
	proposalNotFound,
	scopeChanges,
} from './shared.js';

const InputSchema = z.object({
	id: z.string().min(1).describe('Proposal id'),
	nodes: z
		.object({
			limit: z.number().int().min(1).max(MAX_IMPACT_NODE_PAGE).optional().default(50),
			offset: z.number().int().min(0).optional().default(0),
		})
		.optional()
		.describe('Pagination for per-node impact details (default limit 50, offset 0)'),
});

/**
 * violet-proposal-get: inspect one proposal, its status, who proposed and decided, and its
 * per-node impact a page at a time. A bound key sees only proposals on nodes in its branch, with
 * impact cut to its branch.
 */
export const proposalGetCommand = defineVioletCommand<typeof InputSchema, ProposalDetailOutput>({
	name: 'violet-proposal-get',
	description:
		'Get a proposal, its status, who proposed and decided it, and its per-node impact a page at a time',
	category: 'proposal',
	mutation: false,
	expose: VIOLET_EXPOSE,
	nodeScope: { mode: 'custom' },
	inputSchema: InputSchema,
	outputSchema: ProposalDetailOutputSchema,

	async handler(rawInput, context: CommandContext) {
		const input = InputSchema.parse(rawInput);
		const bound = await resolveBoundScope(context);

		const proposal = await context.db.getProposal(input.id);
		if (!proposal || (bound && !bound.liveIds.has(proposal.nodeId))) {
			return proposalNotFound(input.id, context);
		}

		const scoped = scopeImpactReport(proposal.impact, bound);
		const limit = input.nodes?.limit ?? 50;
		const offset = input.nodes?.offset ?? 0;
		const pageNodes = scoped.nodes.slice(offset, offset + limit);
		const total = scoped.nodes.length;

		return success(
			{
				id: proposal.id,
				node: proposal.nodeId,
				status: proposal.status,
				reason: proposal.reason,
				proposedBy: proposal.proposedBy,
				proposedAt: proposal.proposedAt,
				...(proposal.approvedBy ? { approvedBy: proposal.approvedBy } : {}),
				...(proposal.approvedAt ? { approvedAt: proposal.approvedAt } : {}),
				...(proposal.declinedBy ? { declinedBy: proposal.declinedBy } : {}),
				...(proposal.declinedAt ? { declinedAt: proposal.declinedAt } : {}),
				...(proposal.declineReason ? { declineReason: proposal.declineReason } : {}),
				...(proposal.staleAt ? { staleAt: proposal.staleAt } : {}),
				...(proposal.revertOf ? { revertOf: proposal.revertOf } : {}),
				changes: scopeChanges(proposal.changes, bound),
				impact: {
					summary: scoped.summary,
					nodes: pageNodes,
					page: {
						total,
						offset,
						limit,
						hasMore: offset + pageNodes.length < total,
					},
				},
			},
			{
				reasoning: `Proposal '${proposal.id}' (${proposal.status}) on '${proposal.nodeId}': ${describeImpactSummary(scoped.summary)}; showing ${pageNodes.length} of ${total} node(s)`,
			},
		);
	},

	examples: [
		{
			description: 'Read a proposal and the first 50 affected nodes',
			input: { id: 'prop_abc123', nodes: { limit: 50, offset: 0 } },
		},
	],
});
