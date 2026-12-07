import type { Database } from '@lushly-dev/violet-core';
import { daysUntil } from '@lushly-dev/violet-core/analysis';
import {
	type DeprecationPlan,
	TokenDomainError,
	checkDeprecationPlan as checkPlan,
} from '@lushly-dev/violet-core/engine';
import type { CommandError, Warning } from '../../types/command-result.js';

export type { DeprecationPlan };

/** An unusable plan stops the write; a doubtful one is stored with warnings */
export type PlanCheck = { error: CommandError } | { warnings: Warning[] };

export { daysUntil };

/**
 * Check the plan a node will have after a write (#117), as violet-core's `checkDeprecationPlan`
 * does, with its refusal as the command error. The replacement must be another node that exists.
 * A sunset date with no replacement, and a replacement that is itself deprecated, are allowed but
 * warned about: the same cases `violet-analyze-health` flags.
 */
export async function checkDeprecationPlan(
	db: Database,
	nodeId: string,
	plan: DeprecationPlan,
): Promise<PlanCheck> {
	try {
		return { warnings: await checkPlan(db, nodeId, plan) };
	} catch (error) {
		if (!(error instanceof TokenDomainError)) throw error;
		return {
			error: {
				code: error.code,
				message: error.message,
				...(error.suggestion ? { suggestion: error.suggestion } : {}),
			},
		};
	}
}
