/**
 * SQLite proposal persistence helpers (Hosted Violet phase E2, #3633).
 *
 * Extracted from `sqlite.ts` to keep the SQLite store module focused and under size limits.
 */

import type Database from 'better-sqlite3';
import type {
	Proposal,
	ProposalListPage,
	ProposalListQuery,
	ProposalUpdate,
} from '../types/proposal.js';

interface ProposalRow {
	id: string;
	node_id: string;
	changes: string;
	reason: string | null;
	status: string;
	proposed_by: string;
	proposed_at: string;
	approved_by: string | null;
	approved_at: string | null;
	declined_by: string | null;
	declined_at: string | null;
	decline_reason: string | null;
	stale_at: string | null;
	revert_of: string | null;
	impact: string;
}

function rowToProposal(row: ProposalRow): Proposal {
	return {
		id: row.id,
		nodeId: row.node_id,
		changes: JSON.parse(row.changes),
		reason: row.reason,
		status: row.status as Proposal['status'],
		proposedBy: row.proposed_by,
		proposedAt: row.proposed_at,
		approvedBy: row.approved_by,
		approvedAt: row.approved_at,
		declinedBy: row.declined_by,
		declinedAt: row.declined_at,
		declineReason: row.decline_reason,
		staleAt: row.stale_at,
		revertOf: row.revert_of,
		impact: JSON.parse(row.impact),
	};
}

export function createSqliteProposal(db: Database.Database, proposal: Proposal): void {
	db.prepare(
		`INSERT INTO proposals (
			id, node_id, changes, reason, status, proposed_by, proposed_at,
			approved_by, approved_at, declined_by, declined_at, decline_reason,
			stale_at, revert_of, impact
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(
		proposal.id,
		proposal.nodeId,
		JSON.stringify(proposal.changes),
		proposal.reason,
		proposal.status,
		proposal.proposedBy,
		proposal.proposedAt,
		proposal.approvedBy,
		proposal.approvedAt,
		proposal.declinedBy,
		proposal.declinedAt,
		proposal.declineReason,
		proposal.staleAt,
		proposal.revertOf,
		JSON.stringify(proposal.impact),
	);
}

export function getSqliteProposal(db: Database.Database, id: string): Proposal | null {
	const row = db.prepare('SELECT * FROM proposals WHERE id = ?').get(id) as ProposalRow | undefined;
	return row ? rowToProposal(row) : null;
}

export function updateSqliteProposal(
	db: Database.Database,
	id: string,
	updates: ProposalUpdate,
): void {
	const setClauses: string[] = [];
	const values: unknown[] = [];
	if (updates.status !== undefined) {
		setClauses.push('status = ?');
		values.push(updates.status);
	}
	if (updates.approvedBy !== undefined) {
		setClauses.push('approved_by = ?');
		values.push(updates.approvedBy);
	}
	if (updates.approvedAt !== undefined) {
		setClauses.push('approved_at = ?');
		values.push(updates.approvedAt);
	}
	if (updates.declinedBy !== undefined) {
		setClauses.push('declined_by = ?');
		values.push(updates.declinedBy);
	}
	if (updates.declinedAt !== undefined) {
		setClauses.push('declined_at = ?');
		values.push(updates.declinedAt);
	}
	if (updates.declineReason !== undefined) {
		setClauses.push('decline_reason = ?');
		values.push(updates.declineReason);
	}
	if (updates.staleAt !== undefined) {
		setClauses.push('stale_at = ?');
		values.push(updates.staleAt);
	}
	if (setClauses.length === 0) return;
	values.push(id);
	db.prepare(`UPDATE proposals SET ${setClauses.join(', ')} WHERE id = ?`).run(...values);
}

export function listSqliteProposals(
	db: Database.Database,
	query?: ProposalListQuery,
): ProposalListPage {
	const conditions: string[] = [];
	const values: unknown[] = [];
	if (query?.status !== undefined) {
		conditions.push('status = ?');
		values.push(query.status);
	}
	if (query?.nodeIds !== undefined) {
		if (query.nodeIds.length === 0) {
			return { proposals: [], total: 0 };
		}
		conditions.push(`node_id IN (${query.nodeIds.map(() => '?').join(', ')})`);
		values.push(...query.nodeIds);
	}
	if (query?.proposedBy !== undefined) {
		conditions.push('proposed_by = ?');
		values.push(query.proposedBy);
	}
	const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
	const countRow = db
		.prepare(`SELECT COUNT(*) AS count FROM proposals ${where}`)
		.get(...values) as { count: number };
	const limit = query?.limit ?? 50;
	const offset = query?.offset ?? 0;
	const rows = db
		.prepare(`SELECT * FROM proposals ${where} ORDER BY proposed_at DESC, id DESC LIMIT ? OFFSET ?`)
		.all(...values, limit, offset) as ProposalRow[];
	return {
		proposals: rows.map(rowToProposal),
		total: countRow.count,
	};
}
