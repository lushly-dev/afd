/**
 * @fileoverview The Hosted Violet scenarios of phase B2 (tag `b2`), run in-process against
 * `@lushly-dev/violet-afd` with an in-memory key store.
 *
 * The scenarios stay in the plan's folder, `docs/features/active/hosted-violet/scenarios/`, and are
 * read from there so the plan and this test cannot drift. They are written against the drafted
 * command names and shapes of issue #1781; the key commands have those names already, and the node,
 * token, audit and impact commands are mapped to today's names below after each result is checked
 * against its real `outputSchema`.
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

const PHASE_TAG = 'b2';

describe(`Hosted Violet scenarios tagged ${PHASE_TAG}`, () => {
	beforeAll(() => {
		initializeCore();
		registerKeyCommands();
	});

	it('finds all six phase B2 scenarios', async () => {
		const names = (await phaseScenarios(PHASE_TAG)).map(({ file }) => file);
		expect(names).toEqual([
			'01-bind-a-key-to-a-branch.scenario.yaml',
			'03-another-branch-does-not-exist.scenario.yaml',
			'04-lists-stay-in-my-branch.scenario.yaml',
			'05-inherited-values-still-resolve.scenario.yaml',
			'07-see-a-shared-change-first.scenario.yaml',
			'12-offboard-a-client.scenario.yaml',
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
});
