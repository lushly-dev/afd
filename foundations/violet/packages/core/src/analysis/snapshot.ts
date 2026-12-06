/**
 * Recorded rule checks: the constraint issues open on a subtree at one moment, stored so trends can
 * show true history, issues fixed since included.
 */

import { z } from 'zod';
import {
	CheckCountsSchema,
	type CheckIssue,
	type CheckSnapshot,
	CheckSnapshotSchema,
} from '../types/snapshot.js';
import { type AnalysisScope, boundRootOrInput } from './scope.js';
import { analyzeViolations } from './violations.js';

/** A stored snapshot, without its issue list, and how it differs from the one before */
export const CheckSnapshotRecordSchema = z.object({
	/** The stored snapshot, without its issue list */
	snapshot: CheckSnapshotSchema.omit({ issues: true }),
	/** Against the previous snapshot of the same subtree, when there is one */
	change: z
		.object({
			previousAt: z.string(),
			previous: CheckCountsSchema,
			/** Issues open now that were not open then */
			introduced: z.number(),
			/** Issues open then that are not open now */
			fixed: z.number(),
		})
		.nullable(),
});

export type CheckSnapshotRecord = z.infer<typeof CheckSnapshotRecordSchema>;

/** Where and when to record a check, and what to stamp it with */
export interface RecordCheckSnapshotInput {
	/** The subtree to check; every tree when omitted, or the bound node for a bound caller */
	rootId?: string;
	/** When the check was taken, as an ISO timestamp */
	takenAt: string;
	/**
	 * The new snapshot's id, or a function that draws it. A function is called only once the rules
	 * are checked, so a refused request draws nothing from a host's id source.
	 */
	id: string | (() => string);
	/** Who recorded it */
	actor?: string | null;
}

/** One issue as a stable key, to tell snapshots apart */
export function issueKey(issue: CheckIssue): string {
	return `${issue.nodeId}\u0000${issue.tokenId}\u0000${issue.constraintId}\u0000${issue.code ?? ''}\u0000${issue.severity}`;
}

/** Issues in `next` that are not in `previous`, and the other way round */
export function compareIssues(
	previous: CheckIssue[],
	next: CheckIssue[],
): { introduced: number; fixed: number } {
	const before = new Set(previous.map(issueKey));
	const after = new Set(next.map(issueKey));
	return {
		introduced: [...after].filter((key) => !before.has(key)).length,
		fixed: [...before].filter((key) => !after.has(key)).length,
	};
}

/**
 * Check the rules on a subtree (or every tree) and store the result as a snapshot taken at
 * `takenAt`, which a demo seed may set in the past to build history. Throws `NodeNotFoundError`
 * when the root does not exist or lies outside a bound caller's subtree.
 */
export async function recordCheckSnapshot(
	scope: AnalysisScope,
	input: RecordCheckSnapshotInput,
): Promise<CheckSnapshotRecord> {
	const rootId = boundRootOrInput(scope.bound, input.rootId);
	const { checked, summary, violations } = await analyzeViolations(scope, { rootId });
	const snapshot: CheckSnapshot = {
		id: typeof input.id === 'function' ? input.id() : input.id,
		rootId: rootId ?? null,
		takenAt: input.takenAt,
		nodes: checked,
		counts: {
			total: summary.total,
			error: summary.errors,
			warning: summary.warnings,
			info: summary.infos,
		},
		issues: violations.map((violation) => ({
			nodeId: violation.nodeId,
			tokenId: violation.tokenId,
			constraintId: violation.constraintId,
			severity: violation.severity,
			...(violation.code ? { code: violation.code } : {}),
		})),
		actor: input.actor ?? null,
	};

	const [previous] = await scope.db.listCheckSnapshots({
		rootIds: [snapshot.rootId],
		until: input.takenAt,
		limit: 1,
	});
	await scope.db.addCheckSnapshot(snapshot);

	const { issues: _issues, ...stored } = snapshot;
	const change = previous
		? {
				previousAt: previous.takenAt,
				previous: previous.counts,
				...compareIssues(previous.issues, snapshot.issues),
			}
		: null;
	return { snapshot: stored, change };
}

/** One line on a recorded check, as `violet-analyze-snapshot` reasons */
export function describeCheckSnapshot(record: CheckSnapshotRecord): string {
	const { snapshot, change } = record;
	const scopeText = snapshot.rootId ? `'${snapshot.rootId}' and its descendants` : 'every tree';
	return `Recorded ${snapshot.counts.total} open rule issue(s) on ${scopeText} (${snapshot.nodes} node(s))${
		change
			? `; since ${change.previousAt}: ${change.introduced} new, ${change.fixed} fixed`
			: '; the first snapshot of this subtree'
	}`;
}
