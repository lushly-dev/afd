/**
 * @fileoverview The Hosted Violet scenarios of phase E2 (tag `e2`, #3633): proposals, protected
 * nodes, stale detection, declining/withdrawing, and reverting an applied proposal, run in-process
 * against `@lushly-dev/violet-afd`.
 *
 * The scenarios stay in the plan's folder, `docs/features/active/hosted-violet/scenarios/`, and are
 * read from there so the plan and this test cannot drift.
 */

import { createInProcessExecutor } from '@lushly-dev/afd-testing';
import { createMemoryDatabase } from '@lushly-dev/violet-core/engine';
import { createMemoryKeyStore } from '@lushly-dev/violet-core/keys';
import { beforeAll, describe, expect, it } from 'vitest';
import { initializeCore, registerKeyCommands } from '../src/index.js';
import {
	ROOT_KEY,
	phaseScenarios,
	runStep,
	summarizeFailures,
} from './hosted-scenarios.test-support.js';

const PHASE_TAG = 'e2';

describe(`Hosted Violet scenarios tagged ${PHASE_TAG}`, () => {
	beforeAll(() => {
		initializeCore();
		registerKeyCommands();
	});

	it('finds all four phase E2 change-review jobs', async () => {
		const names = (await phaseScenarios(PHASE_TAG)).map(({ file }) => file);
		expect(names).toEqual([
			'08-approve-a-shared-change.scenario.yaml',
			'09-refuse-a-stale-proposal.scenario.yaml',
			'10-decline-a-proposal.scenario.yaml',
			'11-put-a-change-back.scenario.yaml',
		]);
	});

	it('passes every step of each tagged scenario', async () => {
		for (const { file, scenario } of await phaseScenarios(PHASE_TAG)) {
			const db = createMemoryDatabase();
			const keys = createMemoryKeyStore();
			const executor = createInProcessExecutor({
				context: { scope: ROOT_KEY },
				handler: (command, input, context) =>
					runStep({ db, keys }, command, input ?? {}, context?.scope),
				stopOnFailure: false,
			});

			const result = await executor.execute(scenario);
			expect({ file, failures: summarizeFailures(result) }).toEqual({ file, failures: [] });
			expect(result.passedSteps).toBe(scenario.steps.length);
		}
	});

	it('always checks constraints on proposals even if includeViolations: false is supplied (#3633)', async () => {
		const db = createMemoryDatabase();
		const keys = createMemoryKeyStore();
		const author = { key: 'author', node: null, scopes: ['read', 'write'] };
		const approver = { key: 'approver', node: null, scopes: ['read', 'changes:approve'] };
		await runStep(
			{ db, keys },
			'violet-node-create',
			{ id: 'base', name: 'Base', parentId: null, type: 'root' },
			ROOT_KEY,
		);
		await runStep(
			{ db, keys },
			'violet-token-add',
			{ node: 'base', token: 'color.brand', value: '#112233' },
			ROOT_KEY,
		);
		const created = await runStep(
			{ db, keys },
			'violet-proposal-create',
			{
				node: 'base',
				reason: 'Try skipping violations',
				changes: [{ operation: 'override', token: 'color.brand', value: 'not-a-hex' }],
				includeViolations: false,
			},
			author,
		);
		expect(created.success).toBe(true);
		expect(
			(created.data as { impact: { summary: { violationsChecked: boolean } } }).impact.summary
				.violationsChecked,
		).toBe(true);
		await runStep(
			{ db, keys },
			'violet-constraint-set',
			{
				nodeId: 'base',
				constraints: [
					{
						id: 'hex-only',
						name: 'Hex color',
						applyTo: 'color.*',
						severity: 'error',
						config: { type: 'pattern', pattern: '^#[0-9a-fA-F]{6}$' },
					},
				],
			},
			ROOT_KEY,
		);
		const applyRes = await runStep(
			{ db, keys },
			'violet-proposal-apply',
			{ id: (created.data as { id: string }).id },
			approver,
		);
		expect(applyRes.success).toBe(false);
		expect(applyRes.error?.code).toBe('CONFLICT');
	});
});
