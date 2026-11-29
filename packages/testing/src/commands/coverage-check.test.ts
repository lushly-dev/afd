/**
 * @lushly-dev/afd-testing - Unit tests for checkScenarioCoverage
 */

import { describe, expect, it } from 'vitest';
import type { Scenario } from '../types/scenario.js';
import { checkScenarioCoverage } from './coverage-check.js';

function makeScenario(
	job: string,
	steps: Array<{ command: string; success?: boolean }>,
	sourcePath?: string
): Scenario {
	return {
		name: job,
		description: `Scenario for ${job}`,
		job,
		tags: [],
		...(sourcePath ? { sourcePath } : {}),
		steps: steps.map((s) => ({
			command: s.command,
			expect: { success: s.success ?? true },
		})),
	};
}

describe('checkScenarioCoverage', () => {
	it('reports covered, uncovered, unknown commands, percentage, and step counts', () => {
		const scenarios = [
			makeScenario(
				'capture-flow',
				[
					{ command: 'ideas-capture' },
					{ command: 'ideas-capture' },
					{ command: 'ideas-find' },
					{ command: 'ideas-find', success: false },
				],
				'scenarios/01-capture.scenario.yaml'
			),
			makeScenario(
				'review-flow',
				[{ command: 'ideas-find' }, { command: 'ideas-legacy-removed' }],
				'scenarios/02-review.scenario.yaml'
			),
		];

		const report = checkScenarioCoverage(scenarios, [
			'ideas-capture',
			'ideas-find',
			'ideas-export',
		]);

		expect(report.covered).toEqual(['ideas-capture', 'ideas-find']);
		expect(report.uncovered).toEqual(['ideas-export']);
		expect(report.unknown).toEqual(['ideas-legacy-removed']);
		expect(report.coveragePercent).toBe(66.67);
		expect(report.totalExpected).toBe(3);
		expect(report.totalScenarios).toBe(2);
		expect(report.totalSteps).toBe(6);
		expect(report.stepCounts).toEqual({
			'ideas-capture': 2,
			'ideas-find': 3,
			'ideas-legacy-removed': 1,
		});

		const findEntry = report.commands.find((c) => c.command === 'ideas-find');
		expect(findEntry).toEqual({
			command: 'ideas-find',
			stepCount: 3,
			scenarioCount: 2,
			scenarios: ['scenarios/01-capture.scenario.yaml', 'scenarios/02-review.scenario.yaml'],
			hasErrorTests: true,
		});

		const captureEntry = report.commands.find((c) => c.command === 'ideas-capture');
		expect(captureEntry?.hasErrorTests).toBe(false);
	});

	it('deduplicates and trims expected commands and handles 100% / 0% / empty lists', () => {
		const scenarios = [
			makeScenario('basic', [{ command: 'todo-create' }, { command: 'todo-list' }]),
		];

		const full = checkScenarioCoverage(scenarios, [
			' todo-create ',
			'todo-list',
			'todo-create',
			'',
		]);
		expect(full.covered).toEqual(['todo-create', 'todo-list']);
		expect(full.uncovered).toEqual([]);
		expect(full.unknown).toEqual([]);
		expect(full.coveragePercent).toBe(100);
		expect(full.totalExpected).toBe(2);

		const zero = checkScenarioCoverage([], ['todo-create', 'todo-list']);
		expect(zero.covered).toEqual([]);
		expect(zero.uncovered).toEqual(['todo-create', 'todo-list']);
		expect(zero.unknown).toEqual([]);
		expect(zero.coveragePercent).toBe(0);
		expect(zero.totalSteps).toBe(0);

		const noExpected = checkScenarioCoverage(scenarios, []);
		expect(noExpected.covered).toEqual([]);
		expect(noExpected.uncovered).toEqual([]);
		expect(noExpected.unknown).toEqual(['todo-create', 'todo-list']);
		expect(noExpected.coveragePercent).toBe(100);
		expect(noExpected.totalExpected).toBe(0);
	});
});
