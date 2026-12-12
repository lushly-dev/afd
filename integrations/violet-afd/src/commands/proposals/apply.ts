import {
	ChangePreviewError,
	NodeNotFoundError,
	analyzeChangeImpact,
	impactsEqual,
} from '@lushly-dev/violet-core/analysis';
import { addToken, overrideToken, resetToken, subtractToken } from '@lushly-dev/violet-core/engine';
import { ProposalStatusSchema } from '@lushly-dev/violet-core/types';
import { z } from 'zod';
import { type CommandResult, failure, success } from '../../types/command-result.js';
import { CHANGES_APPROVE_SCOPE, checkApproveWriteSeparation } from '../call-scope.js';
import { contextId, contextNow, mutationStamp } from '../context-sources.js';
import { resolveBoundScope, scopedSuggestion } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';
import { callerKeyOf, proposalNotFound } from './shared.js';

const InputSchema = z.object({
	id: z.string().min(1).describe('Proposal id to approve and apply'),
});

const OutputSchema = z.object({
	id: z.string(),
	node: z.string(),
	status: ProposalStatusSchema,
	applied: z.number(),
	proposedBy: z.string(),
	approvedBy: z.string(),
	approvedAt: z.string(),
});

type Output = z.infer<typeof OutputSchema>;

/**
 * violet-proposal-apply: verify a proposal's stored whole-tree impact against the current tree
 * and apply all of its steps atomically in one transaction.
 *
 * Requires `changes:approve` (not covered by `write`), refuses the proposing key (even root),
 * refuses a bound approving key if the stored impact reaches outside its branch, and marks the
 * proposal `stale` (returning `CONFLICT`) if any node's effect differs from what was reviewed.
 */
export const proposalApplyCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-proposal-apply',
	description:
		'Approve and atomically apply an open proposal after verifying its tree impact has not changed (requires changes:approve)',
	category: 'proposal',
	mutation: true,
	expose: VIOLET_EXPOSE,
	nodeScope: { mode: 'custom' },
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext): Promise<CommandResult<Output>> {
		const input = InputSchema.parse(rawInput);

		const separationRefusal = checkApproveWriteSeparation(context.scope);
		if (separationRefusal) return separationRefusal;

		const bound = await resolveBoundScope(context);
		const callerKey = callerKeyOf(context);
		const stamp = mutationStamp(context);

		return context.db.transaction(
			async () => {
				const proposal = await context.db.getProposal(input.id, { forUpdate: true });
				if (!proposal || (bound && !bound.liveIds.has(proposal.nodeId))) {
					return proposalNotFound(input.id, context);
				}

				if (proposal.status !== 'open') {
					return failure({
						code: 'CONFLICT',
						message: `Proposal '${proposal.id}' has status '${proposal.status}' and cannot be applied`,
						suggestion: scopedSuggestion(
							context.scope,
							'nodes:read',
							`Use 'violet-proposal-get' on '${proposal.id}' to inspect its status and who proposed it`,
							'Only open proposals can be applied',
						),
						retryable: false,
					});
				}

				if (proposal.proposedBy === callerKey) {
					return failure({
						code: 'FORBIDDEN',
						message: `Key '${callerKey}' proposed '${proposal.id}' and cannot approve its own proposal`,
						suggestion: `Approve '${proposal.id}' with another key that holds '${CHANGES_APPROVE_SCOPE}'`,
						retryable: false,
					});
				}

				// A bound approving key may only approve when the proposal's entire reach stays inside its branch
				if (bound && proposal.impact.nodes.some((entry) => !bound.liveIds.has(entry.id))) {
					return failure({
						code: 'FORBIDDEN',
						message: `Proposal '${proposal.id}' reaches nodes outside this key's branch`,
						suggestion:
							'Ask an approving key whose branch covers the full reach of this change (or an unbound approving key) to apply it',
						retryable: false,
					});
				}

				const now = contextNow(context);

				// Recompute whole-tree impact inside the transaction and compare node-by-node against stored impact
				let matches = false;
				try {
					const { report: currentImpact } = await analyzeChangeImpact(
						{ db: context.db, bound: null },
						{
							nodeId: proposal.nodeId,
							changes: proposal.changes,
							includeViolations: true,
						},
						stamp,
						{ allNodes: true },
					);
					matches = impactsEqual(proposal.impact, currentImpact);
				} catch (error) {
					if (error instanceof NodeNotFoundError || error instanceof ChangePreviewError) {
						matches = false;
					} else {
						throw error;
					}
				}

				if (!matches) {
					await context.db.updateProposal(proposal.id, {
						status: 'stale',
						staleAt: now,
					});
					await context.db.addAuditEvent({
						id: contextId(context),
						timestamp: now,
						eventType: 'proposal_stale',
						actor: callerKey,
						targetNode: proposal.nodeId,
						targetToken: null,
						oldValue: JSON.stringify({ status: 'open' }),
						newValue: JSON.stringify({ status: 'stale' }),
						metadata: JSON.stringify({ proposalId: proposal.id, proposedBy: proposal.proposedBy }),
					});
					return failure({
						code: 'CONFLICT',
						message: `Proposal '${proposal.id}' is stale: the tree changed since it was proposed, so applying it would produce a different effect than reviewed`,
						suggestion: scopedSuggestion(
							context.scope,
							'nodes:read',
							`Use 'violet-proposal-get' on '${proposal.id}' to see who proposed it so they can open a fresh proposal`,
							'Ask the author to submit a new proposal against the current tree',
						),
						retryable: false,
					});
				}

				// Apply every staged change in order inside the same transaction, stamping exact approvedAt
				// and callerKey as actor so proposal-revert can reliably match applied operations
				const applyScope = { db: context.db, bound: null };
				const applyStamp = { ...stamp, now: () => now, actor: callerKey };
				for (const change of proposal.changes) {
					switch (change.type) {
						case 'add':
							await addToken(applyScope, { nodeId: proposal.nodeId, ...change }, applyStamp);
							break;
						case 'override':
							await overrideToken(applyScope, { nodeId: proposal.nodeId, ...change }, applyStamp);
							break;
						case 'subtract':
							await subtractToken(applyScope, { nodeId: proposal.nodeId, ...change }, applyStamp);
							break;
						case 'reset':
							await resetToken(applyScope, { nodeId: proposal.nodeId, ...change }, applyStamp);
							break;
					}
				}

				await context.db.updateProposal(proposal.id, {
					status: 'applied',
					approvedBy: callerKey,
					approvedAt: now,
				});
				await context.db.addAuditEvent({
					id: contextId(context),
					timestamp: now,
					eventType: 'proposal_applied',
					actor: callerKey,
					targetNode: proposal.nodeId,
					targetToken: null,
					oldValue: JSON.stringify({ status: 'open' }),
					newValue: JSON.stringify({ status: 'applied', approvedBy: callerKey }),
					metadata: JSON.stringify({
						proposalId: proposal.id,
						proposedBy: proposal.proposedBy,
						applied: proposal.changes.length,
					}),
				});

				return success(
					{
						id: proposal.id,
						node: proposal.nodeId,
						status: 'applied' as const,
						applied: proposal.changes.length,
						proposedBy: proposal.proposedBy,
						approvedBy: callerKey,
						approvedAt: now,
					},
					{
						reasoning: `Applied proposal '${proposal.id}' on '${proposal.nodeId}' (${proposal.changes.length} change(s)), proposed by '${proposal.proposedBy}' and approved by '${callerKey}'`,
					},
				);
			},
			{ lockTree: true },
		);
	},

	examples: [
		{
			description: 'Approve and apply an open proposal',
			input: { id: 'prop_abc123' },
		},
	],
});
