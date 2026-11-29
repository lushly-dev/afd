/**
 * @fileoverview Tests for `afd scenario validate --commands` and `afd scenario coverage`.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, describe, expect, it } from 'vitest';
import { registerScenarioCommand } from './scenario.js';
import {
	evaluateScenarioCoverage,
	evaluateScenarioValidation,
	loadExpectedCommands,
	parseFailUnder,
} from './scenario-coverage.js';

const tempDirs: string[] = [];
afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const SAMPLE_A = `
name: Flow A
description: Exercises create and list
job: flow-a
tags: [smoke]
steps:
  - command: todo-create
    input: { title: "Buy milk" }
    expect:
      success: true
      data: { id: { exists: true } }
  - command: todo-list
    expect:
      success: true
      data:
        items:
          - id: "\${{ steps[0].data.id }}"
`;

const SAMPLE_B = `
name: Flow B
description: Exercises delete failure and unknown command
job: flow-b
steps:
  - command: todo-delete
    input: { id: "missing" }
    expect:
      success: false
      error:
        code: NOT_FOUND
        details: { id: "missing" }
  - command: todo-ghost
    expect:
      success: true
`;

describe('loadExpectedCommands', () => {
	it('loads comma-separated lists, JSON files (array/commands/tools), and text files', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'afd-cli-cmds-'));
		tempDirs.push(dir);

		expect(await loadExpectedCommands('todo-create, todo-list, todo-create', dir)).toEqual([
			'todo-create',
			'todo-list',
		]);

		await writeFile(join(dir, 'array.json'), JSON.stringify(['a-one', 'a-two']));
		expect(await loadExpectedCommands('array.json', dir)).toEqual(['a-one', 'a-two']);

		await writeFile(
			join(dir, 'commands.json'),
			JSON.stringify({ commands: [{ name: 'b-one' }, { name: 'b-two' }] })
		);
		expect(await loadExpectedCommands('commands.json', dir)).toEqual(['b-one', 'b-two']);

		await writeFile(
			join(dir, 'tools.json'),
			JSON.stringify({ tools: [{ name: 'c-one' }, 'c-two'] })
		);
		expect(await loadExpectedCommands('tools.json', dir)).toEqual(['c-one', 'c-two']);

		await writeFile(
			join(dir, 'commands.txt'),
			'# Expected commands\ntodo-create\ntodo-list, todo-delete # inline comment\n\n'
		);
		expect(await loadExpectedCommands('commands.txt', dir)).toEqual([
			'todo-create',
			'todo-list',
			'todo-delete',
		]);

		await expect(loadExpectedCommands('./missing-commands.json', dir)).rejects.toThrow(
			/Commands file not found/
		);
	});
});

describe('parseFailUnder', () => {
	it('accepts numbers in [0, 100] and rejects invalid values', () => {
		expect(parseFailUnder('0')).toBe(0);
		expect(parseFailUnder('85.5')).toBe(85.5);
		expect(parseFailUnder('100')).toBe(100);
		expect(() => parseFailUnder('-1')).toThrow(/between 0 and 100/);
		expect(() => parseFailUnder('101')).toThrow(/between 0 and 100/);
		expect(() => parseFailUnder('abc')).toThrow(/between 0 and 100/);
	});
});

describe('evaluateScenarioValidation and evaluateScenarioCoverage', () => {
	it('validates scenarios and enforces --require-coverage against expected commands', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'afd-cli-validate-'));
		tempDirs.push(dir);
		await mkdir(join(dir, 'scenarios'), { recursive: true });
		await writeFile(join(dir, 'scenarios/a.scenario.yaml'), SAMPLE_A);
		await writeFile(join(dir, 'scenarios/b.scenario.yaml'), SAMPLE_B);

		const passing = await evaluateScenarioValidation('scenarios', {
			cwd: dir,
			expectedCommands: ['todo-create', 'todo-list', 'todo-delete', 'todo-ghost'],
			requireCoverage: true,
		});
		expect(passing.passed).toBe(true);
		expect(passing.validCount).toBe(2);
		expect(passing.coverage?.coveragePercent).toBe(100);

		const missingAndUnknown = await evaluateScenarioValidation('scenarios', {
			cwd: dir,
			expectedCommands: ['todo-create', 'todo-list', 'todo-delete', 'todo-update'],
			requireCoverage: true,
		});
		expect(missingAndUnknown.passed).toBe(false);
		expect(missingAndUnknown.coverage?.uncovered).toEqual(['todo-update']);
		expect(missingAndUnknown.coverage?.unknown).toEqual(['todo-ghost']);
		expect(missingAndUnknown.failureReasons.length).toBe(2);
	});

	it('evaluates coverage thresholds (--fail-under and --require-full)', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'afd-cli-coverage-'));
		tempDirs.push(dir);
		await mkdir(join(dir, 'scenarios'), { recursive: true });
		await writeFile(join(dir, 'scenarios/a.scenario.yaml'), SAMPLE_A);

		const metThreshold = await evaluateScenarioCoverage('scenarios', {
			cwd: dir,
			expectedCommands: ['todo-create', 'todo-list', 'todo-update', 'todo-delete'],
			failUnder: 50,
		});
		expect(metThreshold.passed).toBe(true);
		expect(metThreshold.coverage.coveragePercent).toBe(50);

		const belowThreshold = await evaluateScenarioCoverage('scenarios', {
			cwd: dir,
			expectedCommands: ['todo-create', 'todo-list', 'todo-update', 'todo-delete'],
			failUnder: 75,
		});
		expect(belowThreshold.passed).toBe(false);
		expect(belowThreshold.failureReasons[0]).toMatch(/below --fail-under 75%/);

		const requireFull = await evaluateScenarioCoverage('scenarios', {
			cwd: dir,
			expectedCommands: ['todo-create', 'todo-list', 'todo-update'],
			requireFull: true,
		});
		expect(requireFull.passed).toBe(false);
		expect(requireFull.failureReasons[0]).toMatch(/todo-update/);
	});

	it('registers validate --commands/--require-coverage and coverage subcommand on CLI', () => {
		const program = new Command();
		registerScenarioCommand(program);

		const scenarioCmd = program.commands.find((c) => c.name() === 'scenario');
		expect(scenarioCmd).toBeDefined();

		const validateCmd = scenarioCmd?.commands.find((c) => c.name() === 'validate');
		expect(validateCmd?.options.map((o) => o.long)).toEqual(
			expect.arrayContaining(['--commands', '--require-coverage', '--json'])
		);

		const coverageCmd = scenarioCmd?.commands.find((c) => c.name() === 'coverage');
		expect(coverageCmd?.options.map((o) => o.long)).toEqual(
			expect.arrayContaining(['--commands', '--server', '--json', '--fail-under', '--require-full'])
		);
	});

	it('leaves coverage.unknown empty when no expected command list is given, and fails strict coverage on discovery warnings', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'afd-cli-coverage-'));
		tempDirs.push(dir);
		await mkdir(join(dir, 'scenarios'), { recursive: true });
		await writeFile(join(dir, 'scenarios/a.scenario.yaml'), SAMPLE_A);

		const noExpected = await evaluateScenarioCoverage('scenarios', { cwd: dir });
		expect(noExpected.passed).toBe(true);
		expect(noExpected.hasExpectedCommands).toBe(false);
		expect(noExpected.coverage.unknown).toEqual([]);

		const incompleteDiscovery = await evaluateScenarioCoverage('scenarios', {
			cwd: dir,
			expectedCommands: ['todo-create', 'todo-list'],
			requireFull: true,
			discoveryWarnings: ['afd-discover truncated after 50 pages'],
		});
		expect(incompleteDiscovery.passed).toBe(false);
		expect(incompleteDiscovery.failureReasons[0]).toMatch(/discovery was incomplete/);
	});
});
