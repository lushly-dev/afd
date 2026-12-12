/**
 * Shared schemas and helpers for the `violet-proposal-*` commands (Hosted Violet phase E2, #3633).
 */

import {
	ChangeImpactReportSchema,
	type ChangePreviewError,
	type ImpactChange,
	ImpactChangeSchema,
	ImpactNodeSchema,
	ImpactPageSchema,
	type ResolvedBoundScope,
	scopeImpactReport,
} from '@lushly-dev/violet-core/analysis';
import { type Proposal, ProposalStatusSchema } from '@lushly-dev/violet-core/types';
import type { Database } from '@lushly-dev/violet-core/worker';
import { z } from 'zod';
import { type CommandResult, ErrorCodes, failure } from '../../types/command-result.js';
import { scopedSuggestion } from '../node-scope.js';
import type { CommandContext } from '../registry.js';
import { tokenChangeFailure } from '../token/change-failure.js';

/** Largest page `violet-proposal-list` returns; page through more with `offset`. */
export const MAX_PROPOSAL_PAGE = 200;

export const ImpactSummarySchema = ChangeImpactReportSchema.shape.summary;

export const ProposalSummaryItemSchema = z.object({
	id: z.string(),
	node: z.string(),
	status: ProposalStatusSchema,
	reason: z.string().nullable(),
	proposedBy: z.string(),
	proposedAt: z.string(),
	approvedBy: z.string().nullable().optional(),
	approvedAt: z.string().nullable().optional(),
	declinedBy: z.string().nullable().optional(),
	declinedAt: z.string().nullable().optional(),
	declineReason: z.string().nullable().optional(),
	staleAt: z.string().nullable().optional(),
	revertOf: z.string().nullable().optional(),
	summary: ImpactSummarySchema,
});

export type ProposalSummaryItem = z.infer<typeof ProposalSummaryItemSchema>;

export const ProposalDetailOutputSchema = z.object({
	id: z.string(),
	node: z.string(),
	status: ProposalStatusSchema,
	reason: z.string().nullable(),
	proposedBy: z.string(),
	proposedAt: z.string(),
	approvedBy: z.string().nullable().optional(),
	approvedAt: z.string().nullable().optional(),
	declinedBy: z.string().nullable().optional(),
	declinedAt: z.string().nullable().optional(),
	declineReason: z.string().nullable().optional(),
	staleAt: z.string().nullable().optional(),
	revertOf: z.string().nullable().optional(),
	changes: z.array(ImpactChangeSchema),
	impact: z.object({
		summary: ImpactSummarySchema,
		nodes: z.array(ImpactNodeSchema),
		page: ImpactPageSchema,
	}),
});

export type ProposalDetailOutput = z.infer<typeof ProposalDetailOutputSchema>;

/** Identity recorded as proposer/approver/decliner: the authenticated key id first, then actor. */
export function callerKeyOf(context: CommandContext): string {
	return context.scope?.key || context.actor || 'local';
}

/**
 * Canonical `NOT_FOUND` refusal for a missing proposal or one whose node lies outside a bound
 * key's branch. Identical word-for-word in both cases so another branch's proposals never leak.
 */
export function proposalNotFound(id: string, context: CommandContext): CommandResult<never> {
	return failure({
		code: 'NOT_FOUND',
		message: `Proposal '${id}' not found`,
		suggestion: scopedSuggestion(
			context.scope,
			'nodes:read',
			"Use 'violet-proposal-list' to see available proposals",
			'Check the proposal id and try again',
		),
		retryable: false,
	});
}

/** Build a proposal list item, cutting its impact summary to the caller's bound branch. */
export function toProposalSummaryItem(
	proposal: Proposal,
	bound: ResolvedBoundScope | null,
): ProposalSummaryItem {
	const scoped = scopeImpactReport(proposal.impact, bound);
	return {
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
		summary: scoped.summary,
	};
}

/** Redact `reset.toAncestor` if somehow outside a bound caller's visible scope. */
export function scopeChanges(
	changes: readonly ImpactChange[],
	bound: ResolvedBoundScope | null,
): ImpactChange[] {
	if (!bound) return [...changes];
	return changes.map((change) => {
		if (
			change.type === 'reset' &&
			change.toAncestor &&
			!bound.liveIds.has(change.toAncestor) &&
			!bound.ancestors.has(change.toAncestor)
		) {
			const { toAncestor: _hidden, ...rest } = change;
			return rest;
		}
		return change;
	});
}

/** Convert a `ChangePreviewError` into the matching CommandResult refusal. */
export function proposalPreviewFailure(
	error: ChangePreviewError,
	context: CommandContext,
	bound: ResolvedBoundScope | null,
): CommandResult<never> {
	const { change } = error;
	const refused = tokenChangeFailure(error.cause, change.type, context, bound).error;
	return failure({
		code: error.code,
		message: `Cannot propose ${change.type} '${change.tokenId}': ${refused?.message ?? error.cause.message}`,
		suggestion: refused?.suggestion,
	});
}

/** Find the prior local operation's reason on `tokenId` before `original` was applied, if any. */
async function priorLocalReason(
	db: Database,
	original: Proposal,
	tokenId: string,
): Promise<string | undefined> {
	const ops = (await db.getOperations(original.nodeId))
		.filter((op) => op.tokenId === tokenId)
		.sort((a, b) => a.sequence - b.sequence);
	const appliedCount = original.changes.filter((c) => c.tokenId === tokenId).length;
	let end = ops.length;
	let skipped = 0;
	for (let i = ops.length - 1; i >= 0 && skipped < appliedCount; i--) {
		const op = ops[i];
		if (
			op &&
			(original.approvedAt === null || op.createdAt === original.approvedAt) &&
			(original.approvedBy === null || op.author === original.approvedBy)
		) {
			end = i;
			skipped++;
		} else if (skipped > 0) {
			break;
		}
	}
	for (let i = end - 1; i >= 0; i--) {
		const op = ops[i];
		if (op && (op.type === 'add' || op.type === 'override')) {
			return op.reason ?? undefined;
		}
	}
	return undefined;
}

/**
 * Compute the inverse changes for an applied proposal (`violet-proposal-revert`).
 *
 * Supports `override` and `reset` proposals:
 * - If the target node had set the token itself (`add` or `override`), inverse is `override` with
 *   the earlier value and its prior local `reason` (if any, so ramp exceptions stay valid).
 * - If the target node had only inherited the token (`inherited`), inverse is `reset` (omitting
 *   `toAncestor` so it resets to the parent/inherited value without pinning).
 * - If the target node had a `reset`, inverse is `reset` (preserving `toAncestor` if visible).
 *
 * Refuses `add`, `subtract`, or overrides over live `copy`/`include` links with
 * `OPERATION_NOT_ALLOWED`, because proposals cannot carry `violet-token-remove` or restore
 * removed/dynamic edges automatically.
 */
export async function computeRevertChanges(
	db: Database,
	original: Proposal,
): Promise<{ changes: ImpactChange[] } | { refusal: CommandResult<never> }> {
	const unsupported = original.changes.find(
		(change) => change.type !== 'override' && change.type !== 'reset',
	);
	if (unsupported) {
		return {
			refusal: failure({
				code: ErrorCodes.OPERATION_NOT_ALLOWED,
				message: `Proposal '${original.id}' contains a '${unsupported.type}' operation on '${unsupported.tokenId}', which cannot be reverted automatically`,
				suggestion:
					"Only proposals of 'override' and 'reset' operations can be reverted with 'violet-proposal-revert'; propose the replacement change with 'violet-proposal-create' instead",
				retryable: false,
			}),
		};
	}

	const targetNode = original.impact.nodes.find((entry) => entry.id === original.nodeId);
	if (!targetNode) {
		return {
			refusal: failure({
				code: ErrorCodes.INTERNAL_ERROR,
				message: `Proposal '${original.id}' has no stored impact for target node '${original.nodeId}'`,
				suggestion: `Inspect proposal '${original.id}' with 'violet-proposal-get' and propose the replacement change with 'violet-proposal-create'`,
				retryable: false,
			}),
		};
	}

	// Deduplicate by tokenId in reverse order so multiple overrides on one token revert to the original `before`
	const seen = new Set<string>();
	const inverses: ImpactChange[] = [];
	for (let i = original.changes.length - 1; i >= 0; i--) {
		const change = original.changes[i];
		if (!change || seen.has(change.tokenId)) continue;
		seen.add(change.tokenId);

		const tokenImpact = targetNode.tokens.find((t) => t.tokenId === change.tokenId);
		if (!tokenImpact) {
			return {
				refusal: failure({
					code: ErrorCodes.OPERATION_NOT_ALLOWED,
					message: `Cannot determine prior state of token '${change.tokenId}' from proposal '${original.id}'`,
					suggestion: "Propose the desired value directly with 'violet-proposal-create'",
					retryable: false,
				}),
			};
		}

		const { before } = tokenImpact;
		if (before.state === 'add' || before.state === 'override') {
			const priorReason = await priorLocalReason(db, original, change.tokenId);
			inverses.push({
				type: 'override',
				tokenId: change.tokenId,
				value: before.value,
				...(priorReason ? { reason: priorReason } : {}),
			});
		} else if (before.state === 'inherited') {
			// Reset without pinning an override so later ancestor updates continue to flow through
			inverses.push({
				type: 'reset',
				tokenId: change.tokenId,
			});
		} else if (before.state === 'reset') {
			inverses.push({
				type: 'reset',
				tokenId: change.tokenId,
				...(before.fromNode ? { toAncestor: before.fromNode } : {}),
			});
		} else {
			return {
				refusal: failure({
					code: ErrorCodes.OPERATION_NOT_ALLOWED,
					message: `Token '${change.tokenId}' was '${before.state}' before proposal '${original.id}', which cannot be restored automatically by a proposal`,
					suggestion: "Propose the desired value directly with 'violet-proposal-create'",
					retryable: false,
				}),
			};
		}
	}

	return { changes: inverses };
}
