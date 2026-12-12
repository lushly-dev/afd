import {
	ChangePreviewError,
	ImpactChangeSchema,
	MAX_IMPACT_CHANGES,
	analyzeChangeImpact,
	describeImpactSummary,
	scopeImpactReport,
} from '@lushly-dev/violet-core/analysis';
import { type Proposal, ProposalStatusSchema } from '@lushly-dev/violet-core/types';
import { z } from 'zod';
import { success } from '../../types/command-result.js';
import { contextId, contextNow, mutationStamp } from '../context-sources.js';
import { analysisFailure, collectRefs, resolveBoundScope } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';
import { ImpactSummarySchema, callerKeyOf, proposalPreviewFailure } from './shared.js';

const InputSchema = z.object({
	node: z.string().min(1).describe('The node to apply the proposed token changes to'),
	changes: z
		.array(ImpactChangeSchema)
		.min(1)
		.max(MAX_IMPACT_CHANGES)
		.describe('Token operations to propose, in order (add, override, subtract, reset)'),
	reason: z
		.string()
		.trim()
		.min(1)
		.max(1000)
		.optional()
		.describe('Why this change is proposed, shown to the reviewer'),
});

const OutputSchema = z.object({
	id: z.string(),
	node: z.string(),
	status: ProposalStatusSchema,
	reason: z.string().nullable(),
	proposedBy: z.string(),
	proposedAt: z.string(),
	changes: z.array(ImpactChangeSchema),
	impact: z.object({
		summary: ImpactSummarySchema,
	}),
});

type Output = z.infer<typeof OutputSchema>;

/**
 * violet-proposal-create: stage a change set against a node, compute and store its whole-tree
 * impact, and open it for review by a second key with `changes:approve`.
 */
export const proposalCreateCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-proposal-create',
	description:
		'Propose token changes on a node, storing their full tree impact for review and approval by a second key',
	category: 'proposal',
	mutation: true,
	expose: VIOLET_EXPOSE,
	nodeScope: {
		mode: 'custom',
		refs: (input) => {
			const list =
				(input.changes as Array<{ type: string; toAncestor?: string }> | undefined) ?? [];
			return collectRefs(
				input.node as string,
				...list.map((change) => (change.type === 'reset' ? change.toAncestor : undefined)),
			);
		},
	},
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		const input = InputSchema.parse(rawInput);
		const bound = await resolveBoundScope(context);

		try {
			// Compute the whole-tree impact unbound (proposal 5.2) so apply-time staleness checks
			// cover every affected node and always include constraint violations; stage changes under
			// the caller's bound scope so staging errors never disclose out-of-branch dependency paths.
			const { report: fullImpact, node } = await analyzeChangeImpact(
				{ db: context.db, resolutionCache: context.resolutionCache, bound: null },
				{
					nodeId: input.node,
					changes: input.changes,
					includeViolations: true,
				},
				mutationStamp(context),
				{ allNodes: true, stagingBound: bound },
			);

			const now = contextNow(context);
			const proposedBy = callerKeyOf(context);
			const proposal: Proposal = {
				id: `prop_${contextId(context)}`,
				nodeId: input.node,
				changes: fullImpact.changes,
				reason: input.reason ?? null,
				status: 'open',
				proposedBy,
				proposedAt: now,
				approvedBy: null,
				approvedAt: null,
				declinedBy: null,
				declinedAt: null,
				declineReason: null,
				staleAt: null,
				revertOf: null,
				impact: fullImpact,
			};

			await context.db.transaction(async () => {
				await context.db.createProposal(proposal);
				await context.db.addAuditEvent({
					id: contextId(context),
					timestamp: now,
					eventType: 'proposal_created',
					actor: proposedBy,
					targetNode: proposal.nodeId,
					targetToken: null,
					oldValue: null,
					newValue: JSON.stringify({
						proposalId: proposal.id,
						status: proposal.status,
						changes: proposal.changes.length,
						reason: proposal.reason,
					}),
					metadata: JSON.stringify({
						proposalId: proposal.id,
						proposedBy,
						changes: proposal.changes.length,
					}),
				});
			});

			const visible = scopeImpactReport(fullImpact, bound);

			return success(
				{
					id: proposal.id,
					node: proposal.nodeId,
					status: proposal.status,
					reason: proposal.reason,
					proposedBy: proposal.proposedBy,
					proposedAt: proposal.proposedAt,
					changes: proposal.changes,
					impact: {
						summary: visible.summary,
					},
				},
				{
					reasoning: `Opened proposal '${proposal.id}' on '${proposal.nodeId}' with ${proposal.changes.length} change(s) (${describeImpactSummary(visible.summary)}). Nothing was applied yet.`,
					sources: [{ type: 'node', id: node.id, title: node.name }],
				},
			);
		} catch (error) {
			if (error instanceof ChangePreviewError) return proposalPreviewFailure(error, context, bound);
			return analysisFailure(error, context, bound);
		}
	},

	examples: [
		{
			description: 'Propose overriding the brand colour on a shared base node',
			input: {
				node: 'base',
				reason: 'Darker brand blue for contrast',
				changes: [{ type: 'override', tokenId: 'color.brand.primary', value: '#2244ee' }],
			},
		},
	],
});
