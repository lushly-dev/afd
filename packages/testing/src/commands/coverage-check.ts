/**
 * @lushly-dev/afd-testing - Pure command-coverage checker for parsed scenarios
 *
 * Compares commands exercised across parsed scenario steps against an expected
 * command list, reporting covered, uncovered, and unknown commands, coverage
 * percentage, and per-command step counts. Browser-safe (zero Node imports).
 */

import type { Scenario } from '../types/scenario.js';

/** Per-command invocation metrics across a set of scenarios. */
export interface ScenarioCommandReference {
	/** Command name */
	command: string;
	/** Total number of steps invoking this command across all scenarios */
	stepCount: number;
	/** Number of distinct scenarios invoking this command */
	scenarioCount: number;
	/** Identifiers (job or sourcePath) of scenarios referencing this command */
	scenarios: string[];
	/** Whether at least one step expects failure (`expect.success === false`) */
	hasErrorTests: boolean;
}

/** Result of comparing scenario command coverage against an expected command list. */
export interface ScenarioCoverageCheckResult {
	/** Expected commands exercised by at least one scenario step (in expected order) */
	covered: string[];
	/** Expected commands not exercised by any scenario step (in expected order) */
	uncovered: string[];
	/** Commands referenced by scenario steps that are not in the expected command list (sorted) */
	unknown: string[];
	/** Percentage of expected commands covered (0–100, rounded to 2 decimal places; 100 if none expected) */
	coveragePercent: number;
	/** Total number of unique expected commands */
	totalExpected: number;
	/** Total number of scenarios analyzed */
	totalScenarios: number;
	/** Total number of steps analyzed across all scenarios */
	totalSteps: number;
	/** Per-command step counts for every command referenced across scenarios */
	stepCounts: Record<string, number>;
	/** Detailed breakdown per referenced command, sorted by stepCount desc then name asc */
	commands: ScenarioCommandReference[];
}

/**
 * Compare commands exercised across parsed scenarios against an expected command list.
 *
 * @param scenarios - Parsed scenarios to analyze
 * @param commands - Expected command names (duplicates and empty entries are ignored)
 * @returns Coverage report with covered, uncovered, unknown commands, percentage, and step counts
 *
 * @example
 * ```typescript
 * const report = checkScenarioCoverage(scenarios, ['todo-create', 'todo-list', 'todo-delete']);
 * if (report.uncovered.length > 0 || report.unknown.length > 0) {
 *   // fail CI
 * }
 * ```
 */
export function checkScenarioCoverage(
	scenarios: ReadonlyArray<Scenario>,
	commands: ReadonlyArray<string>
): ScenarioCoverageCheckResult {
	const expectedList: string[] = [];
	const expectedSet = new Set<string>();
	for (const raw of commands) {
		const trimmed = raw.trim();
		if (trimmed && !expectedSet.has(trimmed)) {
			expectedSet.add(trimmed);
			expectedList.push(trimmed);
		}
	}

	const refMap = new Map<string, ScenarioCommandReference>();
	let totalSteps = 0;

	for (const scenario of scenarios) {
		const steps = scenario.steps ?? [];
		totalSteps += steps.length;
		const label = scenario.sourcePath || scenario.job || scenario.name;
		const seenInScenario = new Set<string>();

		for (const step of steps) {
			const cmd = step.command;
			let entry = refMap.get(cmd);
			if (!entry) {
				entry = {
					command: cmd,
					stepCount: 0,
					scenarioCount: 0,
					scenarios: [],
					hasErrorTests: false,
				};
				refMap.set(cmd, entry);
			}
			entry.stepCount += 1;
			if (!seenInScenario.has(cmd)) {
				seenInScenario.add(cmd);
				entry.scenarioCount += 1;
				entry.scenarios.push(label);
			}
			if (step.expect?.success === false) {
				entry.hasErrorTests = true;
			}
		}
	}

	const covered: string[] = [];
	const uncovered: string[] = [];
	for (const cmd of expectedList) {
		if (refMap.has(cmd)) {
			covered.push(cmd);
		} else {
			uncovered.push(cmd);
		}
	}

	const unknown = Array.from(refMap.keys())
		.filter((cmd) => !expectedSet.has(cmd))
		.sort();

	const coveragePercent =
		expectedList.length === 0
			? 100
			: Math.round((covered.length / expectedList.length) * 10000) / 100;

	const stepCounts: Record<string, number> = {};
	for (const [cmd, info] of Array.from(refMap.entries()).sort(([a], [b]) => a.localeCompare(b))) {
		stepCounts[cmd] = info.stepCount;
	}

	const commandDetails = Array.from(refMap.values()).sort(
		(a, b) => b.stepCount - a.stepCount || a.command.localeCompare(b.command)
	);

	return {
		covered,
		uncovered,
		unknown,
		coveragePercent,
		totalExpected: expectedList.length,
		totalScenarios: scenarios.length,
		totalSteps,
		stepCounts,
		commands: commandDetails,
	};
}
