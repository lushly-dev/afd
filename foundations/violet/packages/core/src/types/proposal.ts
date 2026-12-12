import { z } from 'zod';
import type { ChangeImpactReport, ImpactChange } from '../analysis/impact.js';

/**
 * Lifecycle status of a change proposal (Hosted Violet phase E2, #3633).
 *
 * - open: waiting for approval or decline
 * - applied: verified against current tree impact and applied atomically
 * - declined: closed by an approving key or withdrawn by the proposing key
 * - stale: apply found the tree's impact had changed since the proposal was created
 */
export const ProposalStatusSchema = z.enum(['open', 'applied', 'declined', 'stale']);

export type ProposalStatus = z.infer<typeof ProposalStatusSchema>;

/** Stored proposal record, including the whole-tree impact computed at creation time. */
export interface Proposal {
	id: string;
	nodeId: string;
	changes: ImpactChange[];
	reason: string | null;
	status: ProposalStatus;
	proposedBy: string;
	proposedAt: string;
	approvedBy: string | null;
	approvedAt: string | null;
	declinedBy: string | null;
	declinedAt: string | null;
	declineReason: string | null;
	staleAt: string | null;
	revertOf: string | null;
	/** Whole-tree impact stored at proposal creation time for apply-time staleness checks */
	impact: ChangeImpactReport;
}

/** Partial update to a proposal's lifecycle state. */
export interface ProposalUpdate {
	status?: ProposalStatus;
	approvedBy?: string | null;
	approvedAt?: string | null;
	declinedBy?: string | null;
	declinedAt?: string | null;
	declineReason?: string | null;
	staleAt?: string | null;
}

/** Filtered, paged query over stored proposals, ordered newest first. */
export interface ProposalListQuery {
	status?: ProposalStatus;
	/** Restrict to proposals whose target node is in this set */
	nodeIds?: string[];
	proposedBy?: string;
	limit: number;
	offset: number;
}

/** One page of proposals plus the total matching count across all pages. */
export interface ProposalListPage {
	proposals: Proposal[];
	total: number;
}
