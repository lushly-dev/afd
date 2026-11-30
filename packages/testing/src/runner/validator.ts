/**
 * @fileoverview Scenario validation without execution
 *
 * Validates scenario structure, step references, and fixtures
 * for CI/CD pre-flight checks without running commands.
 */

import { dirname } from 'node:path';
import { findExpectationProblems } from '../types/matchers.js';
import type { Scenario } from '../types/scenario.js';
import { UNSUPPORTED_SCENARIO_FIELDS } from '../types/scenario.js';
import { loadFixture } from './fixture-loader.js';

/**
 * Validation result from validateScenario.
 */
export interface ScenarioValidationResult {
	/** Whether scenario is valid */
	valid: boolean;

	/** Validation errors (if any) */
	errors: string[];

	/** Validation warnings (if any) */
	warnings: string[];

	/** Scenario metadata */
	metadata: {
		name: string;
		job: string;
		stepCount: number;
		hasFixture: boolean;
		tags: string[];
	};
}

/**
 * Validate a scenario without executing it.
 * Useful for CI/CD validation and pre-flight checks.
 *
 * @param scenario - The scenario to validate
 * @param options - Validation options
 * @returns Validation result
 *
 * @example
 * ```typescript
 * const result = await validateScenario(scenario, {
 *   basePath: './scenarios',
 *   checkFixtures: true,
 * });
 * if (!result.valid) {
 *   console.error('Validation failed:', result.errors);
 * }
 * ```
 */
export async function validateScenario(
	scenario: Scenario,
	options: { basePath?: string; checkFixtures?: boolean } = {}
): Promise<ScenarioValidationResult> {
	const errors: string[] = [];
	const warnings: string[] = [];

	// Basic structural validation
	if (!scenario.name) {
		errors.push('Missing required field: name');
	}

	if (!scenario.job) {
		errors.push('Missing required field: job');
	}

	if (!scenario.steps || scenario.steps.length === 0) {
		errors.push('Scenario must have at least one step');
	}

	const declared: Record<string, unknown> = {
		verify: scenario.verify,
		isolation: scenario.isolation,
		dependsOn: scenario.dependsOn,
	};
	for (const [field, message] of Object.entries(UNSUPPORTED_SCENARIO_FIELDS)) {
		if (declared[field] !== undefined) {
			errors.push(message);
		}
	}

	if (scenario.clock !== undefined) {
		const validClock =
			typeof scenario.clock === 'number'
				? Number.isFinite(scenario.clock)
				: typeof scenario.clock === 'string' &&
					scenario.clock.trim() !== '' &&
					Number.isFinite(Date.parse(scenario.clock));
		if (!validClock) {
			errors.push("'clock' must be a valid ISO timestamp string or finite epoch milliseconds");
		}
	}

	const validActorKinds = new Set(['human', 'agent', 'service', 'script', 'test']);

	// Validate each step
	for (const [index, step] of (scenario.steps ?? []).entries()) {
		const stepNum = index + 1;

		if (!step.command) {
			errors.push(`Step ${stepNum}: Missing required field 'command'`);
		}

		if (step.actor !== undefined) {
			const validActor =
				typeof step.actor === 'string'
					? validActorKinds.has(step.actor)
					: typeof step.actor === 'object' &&
						step.actor !== null &&
						!Array.isArray(step.actor) &&
						validActorKinds.has(step.actor.kind) &&
						(step.actor.id === undefined || typeof step.actor.id === 'string') &&
						(step.actor.label === undefined || typeof step.actor.label === 'string') &&
						(step.actor.onBehalfOf === undefined || typeof step.actor.onBehalfOf === 'string');
			if (!validActor) {
				errors.push(`Step ${stepNum}: 'actor' must be a valid ActorKind or Actor object`);
			}
		}

		if (
			step.meta !== undefined &&
			(typeof step.meta !== 'object' || step.meta === null || Array.isArray(step.meta))
		) {
			errors.push(`Step ${stepNum}: 'meta' must be an object`);
		}

		if (
			step.advanceClockMs !== undefined &&
			!(
				typeof step.advanceClockMs === 'number' &&
				Number.isFinite(step.advanceClockMs) &&
				step.advanceClockMs >= 0
			)
		) {
			errors.push(`Step ${stepNum}: 'advanceClockMs' must be a non-negative number`);
		}

		if (!step.expect) {
			warnings.push(`Step ${stepNum}: Missing 'expect' - step result won't be validated`);
		} else {
			for (const problem of findExpectationProblems(step.expect, { allowStepReferences: true })) {
				errors.push(`Step ${stepNum}: ${problem}`);
			}
		}

		if (step.follow) {
			if (step.expect?.success !== false) {
				errors.push(
					`Step ${stepNum} 'follow' needs a refusal to follow: set 'expect.success' to false`
				);
			}
			for (const [field, expectation] of [
				['follow.expect', step.follow.expect],
				['follow.retry', step.follow.retry],
			] as const) {
				for (const problem of expectation
					? findExpectationProblems(expectation, { allowStepReferences: true })
					: []) {
					errors.push(`Step ${stepNum} '${field}': ${problem}`);
				}
			}
		}

		// Check for invalid step references across input, meta, actor, scope, expect and follow blocks
		const serialized = JSON.stringify([
			step.input,
			step.meta,
			step.actor,
			step.scope,
			step.expect,
			step.follow?.input,
			step.follow?.expect,
			step.follow?.retry,
		]);
		const refs = serialized.match(/\$\{\{\s*steps\[(\d+)\]/g);
		if (refs) {
			for (const ref of refs) {
				const match = ref.match(/steps\[(\d+)\]/);
				if (match?.[1]) {
					const refIndex = parseInt(match[1], 10);
					if (refIndex >= index) {
						errors.push(
							`Step ${stepNum}: Invalid reference to step ${refIndex} (can only reference earlier steps)`
						);
					}
				}
			}
		}
	}

	// Validate fixture if present and checkFixtures is enabled
	if (scenario.fixture && options.checkFixtures !== false) {
		const fixtureResult = await loadFixture(scenario.fixture, {
			basePath: scenario.sourcePath ? dirname(scenario.sourcePath) : options.basePath,
		});

		if (!fixtureResult.success) {
			errors.push(`Fixture error: ${fixtureResult.error}`);
		}
	}

	return {
		valid: errors.length === 0,
		errors,
		warnings,
		metadata: {
			name: scenario.name,
			job: scenario.job,
			stepCount: scenario.steps?.length ?? 0,
			hasFixture: !!scenario.fixture,
			tags: scenario.tags ?? [],
		},
	};
}
