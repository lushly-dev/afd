/**
 * @fileoverview The Hosted Violet scenario of phase B3 (tag `b3`), the page's key, run in-process
 * against `@lushly-dev/violet-afd` with an in-memory key store.
 *
 * The scenario shows what the command layer decides for a key with the `theme:read` scope. What it
 * cannot show, the allowed origins and the limit of a key every visitor shares, are properties of the
 * HTTP request that the service checks before any command runs; the service's tests hold them
 * (`endpoints/violet-service/test/page-keys.test.ts`).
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

const PHASE_TAG = 'b3';

describe(`Hosted Violet scenarios tagged ${PHASE_TAG}`, () => {
	beforeAll(() => {
		initializeCore();
		registerKeyCommands();
	});

	it('finds the phase B3 scenario', async () => {
		const names = (await phaseScenarios(PHASE_TAG)).map(({ file }) => file);
		expect(names).toEqual(['06-a-key-for-a-page.scenario.yaml']);
	});

	it('passes every step of the tagged scenario', async () => {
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
