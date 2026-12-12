import { ProposalStatusSchema } from '@lushly-dev/violet-core/types';
import { z } from 'zod';
import { type CommandResult, failure, success } from '../../types/command-result.js';
import { CHANGES_APPROVE_SCOPE, parseCallScope, scopesAllow } from '../call-scope.js';
import { contextId, contextNow } from '../context-sources.js';
import { resolveBoundScope, scopedSuggestion } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { VIOLET_EXPOSE, defineVioletCommand } from '../registry.js';
import { callerKeyOf, proposalNotFound } from './shared.js';

const InputSchema = z.object({
	id: z.string().min(1).describe('Proposal id to decline or withdraw'),
	reason: z.string().trim().min(1).max(1000).describe('Why the proposal is declined or withdrawn'),
});

const OutputSchema = z.object({
	id: z.string(),
	node: z.string(),
	status: ProposalStatusSchema,
	declinedBy: z.string(),
	declinedAt: z.string(),
	reason: z.string(),
});

type Output = z.infer<typeof OutputSchema>;

/**
 * violet-proposal-decline: close an open proposal with a reason. Allowed to a key with
 * `changes:approve`, or to the proposing key withdrawing its own proposal.
 */
export const proposalDeclineCommand = defineVioletCommand<typeof InputSchema, Output>({
	name: 'violet-proposal-decline',
	description:
		'Decline an open proposal with a reason (requires changes:approve, or the proposing key withdrawing its own)',
	category: 'proposal',
	mutation: true,
	expose: VIOLET_EXPOSE,
	nodeScope: { mode: 'custom' },
	inputSchema: InputSchema,
	outputSchema: OutputSchema,

	async handler(rawInput, context: CommandContext): Promise<CommandResult<Output>> {
		const input = InputSchema.parse(rawInput);
		const bound = await resolveBoundScope(context);
		const parsedScope = context.scope === undefined ? null : parseCallScope(context.scope);
		const callerKey = callerKeyOf(context);

		return context.db.transaction(async () => {
			// Check reachability first so a bound key gets NOT_FOUND for out-of-branch proposals (proposal 5.2)
			const proposal = await context.db.getProposal(input.id, { forUpdate: true });
			if (!proposal || (bound && !bound.liveIds.has(proposal.nodeId))) {
				return proposalNotFound(input.id, context);
			}

			// Either an approving key or the proposing key withdrawing its own proposal
			const canApprove =
				context.scope === undefined ||
				(parsedScope !== null && scopesAllow(parsedScope.scopes, CHANGES_APPROVE_SCOPE));
			const isProposer =
				context.scope === undefined ||
				(parsedScope !== null && proposal.proposedBy === parsedScope.key);

			if (!canApprove && !isProposer) {
				return failure({
					code: 'INSUFFICIENT_SCOPE',
					message: `Declining another key's proposal requires '${CHANGES_APPROVE_SCOPE}'`,
					suggestion: `Use a key with '${CHANGES_APPROVE_SCOPE}' to decline this proposal, or have the proposing key withdraw it`,
					retryable: false,
					details: { scopes: [CHANGES_APPROVE_SCOPE], bound: parsedScope?.node ?? null },
				});
			}

			if (proposal.status !== 'open') {
				return failure({
					code: 'CONFLICT',
					message: `Proposal '${proposal.id}' has status '${proposal.status}' and cannot be declined`,
					suggestion: scopedSuggestion(
						context.scope,
						'nodes:read',
						`Use 'violet-proposal-get' on '${proposal.id}' to inspect its current status`,
						'Only open proposals can be declined',
					),
					retryable: false,
				});
			}

			const now = contextNow(context);
			await context.db.updateProposal(proposal.id, {
				status: 'declined',
				declinedBy: callerKey,
				declinedAt: now,
				declineReason: input.reason,
			});
			await context.db.addAuditEvent({
				id: contextId(context),
				timestamp: now,
				eventType: 'proposal_declined',
				actor: callerKey,
				targetNode: proposal.nodeId,
				targetToken: null,
				oldValue: JSON.stringify({ status: 'open' }),
				newValue: JSON.stringify({
					status: 'declined',
					declinedBy: callerKey,
					reason: input.reason,
				}),
				metadata: JSON.stringify({
					proposalId: proposal.id,
					proposedBy: proposal.proposedBy,
					withdrawn: proposal.proposedBy === callerKey,
				}),
			});

			return success(
				{
					id: proposal.id,
					node: proposal.nodeId,
					status: 'declined' as const,
					declinedBy: callerKey,
					declinedAt: now,
					reason: input.reason,
				},
				{
					reasoning:
						proposal.proposedBy === callerKey
							? `Withdrew proposal '${proposal.id}': ${input.reason}`
							: `Declined proposal '${proposal.id}' as '${callerKey}': ${input.reason}`,
				},
			);
		});
	},

	examples: [
		{
			description: 'Decline a proposal with a reason',
			input: { id: 'prop_abc123', reason: 'Off brand' },
		},
	],
});
