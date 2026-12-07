/**
 * Setting a node's constraints as a plain function of a store, with the checks a constraint list
 * must pass first. Throws `NodeNotFoundError` or `TokenDomainError` where `violet-constraint-set`
 * fails (a `ZodError` for malformed input passes through). Worker-safe: no Node built-ins.
 */

import { z } from 'zod';
import { type AnalysisScope, NodeNotFoundError, assertInBoundSubtree } from './analysis/scope.js';
import { checkPattern } from './constraints/pattern-safety.js';
import type { MutationStamp } from './token-mutations.js';
import { TokenDomainError } from './tokens.js';
import { type Constraint, ConstraintSchema } from './types/constraint.js';
import { ErrorCodes } from './types/error-codes.js';

/** Duplicate constraint ids in a list, deduplicated in encounter order */
export function findDuplicateConstraintIds(constraints: readonly Constraint[]): string[] {
	const seen = new Set<string>();
	const duplicates = new Set<string>();
	for (const constraint of constraints) {
		if (seen.has(constraint.id)) duplicates.add(constraint.id);
		seen.add(constraint.id);
	}
	return [...duplicates];
}

/**
 * Semantic checks beyond `ConstraintSchema`, shared by setting constraints and by tree import and
 * export: the first problem found, or null
 */
export function validateConstraintSemantics(
	constraints: readonly Constraint[],
): { message: string; suggestion: string } | null {
	// A reason says why a rule is switched off; on a rule that runs it would mislead (#1327)
	const reasonOnEnabled = constraints.filter((c) => c.enabled && c.disabledReason);
	if (reasonOnEnabled.length > 0) {
		return {
			message: `disabledReason is set on enabled constraint(s): ${reasonOnEnabled.map((c) => c.id).join(', ')}`,
			suggestion:
				'Set enabled: false beside disabledReason to switch the rule off, or drop disabledReason',
		};
	}

	// Reject pattern constraints whose regex is invalid or can backtrack catastrophically,
	// and validate ramp constraints with field-specific recovery suggestions.
	for (const constraint of constraints) {
		if (constraint.config.type === 'pattern') {
			const check = checkPattern(constraint.config.pattern, constraint.config.flags);
			if (!check.ok) {
				return {
					message: `Constraint '${constraint.id}' has an unusable pattern: ${check.reason}`,
					suggestion:
						'Use a valid, simple regular expression without nested quantifiers such as (a+)+',
				};
			}
			continue;
		}

		if (constraint.config.type === 'ramp') {
			if (constraint.config.ramp.trim().length === 0) {
				return {
					message: `Constraint '${constraint.id}' has an empty ramp glob`,
					suggestion:
						"Set 'ramp' to a non-empty glob matching Stage 1 ramp tokens, such as 'ref.space.*'",
				};
			}
			if (constraint.config.repeatThreshold < 2) {
				return {
					message: `Constraint '${constraint.id}' has repeatThreshold ${constraint.config.repeatThreshold}, which must be at least 2`,
					suggestion:
						"Set 'repeatThreshold' to an integer >= 2 (default: 2) so repeat warnings fire when two or more tokens share an off-ramp value",
				};
			}
			if (constraint.config.warnUneven !== undefined) {
				const { maxRatioSpread } = constraint.config.warnUneven;
				if (!Number.isFinite(maxRatioSpread) || maxRatioSpread <= 1) {
					return {
						message: `Constraint '${constraint.id}' has warnUneven.maxRatioSpread ${maxRatioSpread}, which must be greater than 1`,
						suggestion:
							"Set 'warnUneven.maxRatioSpread' to a number greater than 1 (for example, 1.5) so uneven ramp jumps are flagged relative to the smallest adjacent step ratio",
					};
				}
			}
		}
	}

	return null;
}

/** Input for setting a node's constraints: replace them, or with `merge` add and replace by id */
export const ConstraintSetInputSchema = z.object({
	nodeId: z.string().min(1),
	constraints: z.array(ConstraintSchema),
	merge: z.boolean().default(false),
});

export type ConstraintSetInput = z.input<typeof ConstraintSetInputSchema>;

/** What setting constraints did */
export interface ConstraintSetResult {
	nodeId: string;
	/** How many constraints the input gave */
	constraintsSet: number;
	/** How many the node has now */
	totalConstraints: number;
	merge: boolean;
}

/**
 * Set a node's constraints, as `violet-constraint-set` does: the list must have unique ids and pass
 * `validateConstraintSemantics`. The constraints and their audit event are written in one
 * transaction, drawing the audit event's id, then the time, from `stamp`. A bound caller
 * (`scope.bound`) is refused a node outside its branch exactly as a missing one.
 */
export async function setConstraints(
	scope: AnalysisScope,
	rawInput: ConstraintSetInput,
	stamp: MutationStamp,
): Promise<ConstraintSetResult> {
	const { db, bound } = scope;
	const input = ConstraintSetInputSchema.parse(rawInput);

	assertInBoundSubtree(bound, input.nodeId);
	if (!(await db.getNode(input.nodeId))) {
		throw new NodeNotFoundError(
			input.nodeId,
			`Node '${input.nodeId}' not found`,
			"Use 'violet node list' to see available nodes",
		);
	}

	const duplicateIds = findDuplicateConstraintIds(input.constraints);
	if (duplicateIds.length > 0) {
		throw new TokenDomainError(
			ErrorCodes.DUPLICATE_CONSTRAINT_ID,
			`Duplicate constraint IDs: ${duplicateIds.join(', ')}`,
			'Ensure each constraint has a unique ID',
		);
	}

	const semanticError = validateConstraintSemantics(input.constraints);
	if (semanticError) {
		throw new TokenDomainError(
			ErrorCodes.VALIDATION_ERROR,
			semanticError.message,
			semanticError.suggestion,
		);
	}

	// The constraints and their audit event are written together (#2329)
	let totalConstraints: number;
	try {
		totalConstraints = await db.transaction(async () => {
			const existing = await db.getConstraints(input.nodeId);
			let next: Constraint[];
			if (input.merge) {
				const byId = new Map(existing.map((c) => [c.id, c]));
				for (const constraint of input.constraints) byId.set(constraint.id, constraint);
				next = Array.from(byId.values());
			} else {
				next = input.constraints;
			}

			await db.setConstraints(input.nodeId, next);
			await db.addAuditEvent({
				id: stamp.id(),
				timestamp: stamp.now(),
				eventType: 'constraint_set',
				actor: stamp.actor || 'system',
				targetNode: input.nodeId,
				targetToken: null,
				oldValue: JSON.stringify(existing),
				newValue: JSON.stringify(next),
				metadata: JSON.stringify({
					merge: input.merge,
					constraintsSet: input.constraints.length,
					totalConstraints: next.length,
				}),
			});
			return next.length;
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new TokenDomainError(
			ErrorCodes.INTERNAL_ERROR,
			`Failed to save constraints and audit event on '${input.nodeId}': ${message}`,
			"Check database availability with 'system.doctor' and retry 'violet-constraint-set'",
			{ cause: error },
		);
	}

	return {
		nodeId: input.nodeId,
		constraintsSet: input.constraints.length,
		totalConstraints,
		merge: input.merge,
	};
}

/** What `setConstraints` did, as the command reports it */
export function describeConstraintSet(result: ConstraintSetResult): string {
	return result.merge
		? `Merged ${result.constraintsSet} constraints, total now ${result.totalConstraints}`
		: `Set ${result.totalConstraints} constraints on node '${result.nodeId}'`;
}
