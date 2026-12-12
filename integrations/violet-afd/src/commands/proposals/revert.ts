import {
	ChangePreviewError,
	ImpactChangeSchema,
	analyzeChangeImpact,
	describeImpactSummary,
	scopeImpactReport,
} from '@lushly-dev/violet-core/analysis';
import { type Proposal, ProposalStatusSchema } from '@lushly-dev/violet-core/types';
import { z } from 'zod';
import { failure, success } from '../../types/command-result.js';
import { contextId, contextNow, mutationStamp } from '../context-sources.js';
import { analysisFailure, resolveBoundScope, scopedSuggestion } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';
import {
	ImpactSummarySchema,
	callerKeyOf,
	computeRevertChanges,
	proposalNotFound,
	proposalPreviewFailure,
} from './shared.js';

const InputSchema = z.object({
	id: z.string().min(1).describe('Applied proposal id to propose reverting'),
	reason: z
		.string()
		.trim()
		.min(1)
		.max(1000)
		.optional()
		.describe('Why this applied proposal is being reverted'),
});

const OutputSchema = z.object({
	id: z.string(),
	node: z.string(),
	status: ProposalStatusSchema,
	revertOf: z.string(),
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
 * violet-proposal-revert: open a new proposal carrying the inverse of an applied proposal,
 * pointing at it via `revertOf`. The revert proposal is reviewed and applied like any other.
 */
export const proposalRevertCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-proposal-revert',
	description:
		'Propose the inverse of an applied proposal, creating a new open proposal for review and approval',
	category: 'proposal',
	mutation: true,
	expose: VIOLET_EXPOSE,
	nodeScope: { mode: 'custom' },
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext) {
		const input = InputSchema.parse(rawInput);
		const bound = await resolveBoundScope(context);

		const original = await context.db.getProposal(input.id);
		if (!original || (bound && !bound.liveIds.has(original.nodeId))) {
			return proposalNotFound(input.id, context);
		}

		if (original.status !== 'applied') {
			return failure({
				code: 'CONFLICT',
				message: `Proposal '${original.id}' has status '${original.status}' and was never applied`,
				suggestion:
					original.status === 'open'
						? `Use 'violet-proposal-decline' to withdraw open proposal '${original.id}' instead of reverting it`
						: scopedSuggestion(
								context.scope,
								'nodes:read',
								`Use 'violet-proposal-get' on '${original.id}' to inspect its status`,
								'Only applied proposals can be reverted',
							),
				retryable: false,
			});
		}

		const computed = await computeRevertChanges(context.db, original);
		if ('refusal' in computed) return computed.refusal;

		try {
			const { report: fullImpact, node } = await analyzeChangeImpact(
				{ db: context.db, resolutionCache: context.resolutionCache, bound: null },
				{
					nodeId: original.nodeId,
					changes: computed.changes,
					includeViolations: true,
				},
				mutationStamp(context),
				{ allNodes: true, stagingBound: bound },
			);

			const now = contextNow(context);
			const proposedBy = callerKeyOf(context);
			const proposal: Proposal = {
				id: `prop_${contextId(context)}`,
				nodeId: original.nodeId,
				changes: fullImpact.changes,
				reason: input.reason ?? `Revert proposal ${original.id}`,
				status: 'open',
				proposedBy,
				proposedAt: now,
				approvedBy: null,
				approvedAt: null,
				declinedBy: null,
				declinedAt: null,
				declineReason: null,
				staleAt: null,
				revertOf: original.id,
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
						revertOf: original.id,
						changes: proposal.changes.length,
						reason: proposal.reason,
					}),
					metadata: JSON.stringify({
						proposalId: proposal.id,
						proposedBy,
						revertOf: original.id,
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
					revertOf: original.id,
					reason: proposal.reason,
					proposedBy: proposal.proposedBy,
					proposedAt: proposal.proposedAt,
					changes: proposal.changes,
					impact: {
						summary: visible.summary,
					},
				},
				{
					reasoning: `Opened revert proposal '${proposal.id}' for '${original.id}' on '${proposal.nodeId}' (${describeImpactSummary(visible.summary)}). Nothing was applied yet.`,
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
			description: 'Propose reverting an applied proposal',
			input: { id: 'prop_abc123', reason: 'Failed contrast on client A' },
		},
	],
});
