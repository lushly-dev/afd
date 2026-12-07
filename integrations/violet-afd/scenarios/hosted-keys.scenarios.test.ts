/**
 * @fileoverview The Hosted Violet scenarios of phase B1 (tag `b1`), run in-process against
 * `@lushly-dev/violet-afd` with an in-memory key store.
 *
 * The scenarios stay in the plan's folder, `docs/features/active/hosted-violet/scenarios/`, and are
 * read from there so the plan and this test cannot drift. They are written against the drafted
 * command names of issue #1781; the key commands have those names already, and the node commands
 * are mapped to today's names below. A step's `scope` is the call scope a host derives from the
 * caller's key; a step without one runs as the root key, as the files' headers say.
 */

import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	type CommandResult,
	type ScenarioResult,
	createInProcessExecutor,
	parseScenarioFile,
} from '@lushly-dev/afd-testing';
import { createMemoryDatabase } from '@lushly-dev/violet-core/engine';
import { createMemoryKeyStore } from '@lushly-dev/violet-core/keys';
import { beforeAll, describe, expect, it } from 'vitest';
import {
	type CallScope,
	type CommandContext,
	initializeCore,
	parseCallScope,
	registerKeyCommands,
	registry,
} from '../src/index.js';

const PLAN_SCENARIOS = fileURLToPath(
	new URL('../../../docs/features/active/hosted-violet/scenarios/', import.meta.url),
);
const PHASE_TAG = 'b1';
const ROOT_KEY: CallScope = { key: 'root', node: null, scopes: ['*'] };

/** Drafted names (#1781) the scenarios use for commands that exist today under another name. */
const DRAFTED_NAMES: Record<
	string,
	{ command: string; input: (input: Record<string, unknown>) => Record<string, unknown> }
> = {
	'violet-node-create': {
		command: 'violet-node-create',
		input: ({ parent, id, type, name }) => ({
			parentId: parent ?? null,
			id,
			name: name ?? id,
			...(type !== undefined ? { type } : {}),
		}),
	},
};

async function phaseScenarios() {
	const files = readdirSync(PLAN_SCENARIOS)
		.filter((name) => name.endsWith('.scenario.yaml'))
		.sort();
	const tagged = [];
	for (const file of files) {
		const parsed = await parseScenarioFile(join(PLAN_SCENARIOS, file));
		if (!parsed.success) throw new Error(`${file}: ${parsed.error}`);
		if (parsed.scenario.tags?.includes(PHASE_TAG)) tagged.push({ file, scenario: parsed.scenario });
	}
	return tagged;
}

function summarizeFailures(result: ScenarioResult) {
	return result.stepResults
		.filter((step) => step.outcome !== 'pass')
		.map((step) => ({
			step: step.stepId,
			command: step.command,
			error: step.error?.message,
			failed: step.assertions
				.filter((assertion) => !assertion.passed)
				.map((assertion) => ({
					path: assertion.path,
					expected: assertion.expected,
					actual: assertion.actual,
				})),
			got: step.commandResult?.success ? step.commandResult.data : step.commandResult?.error,
		}));
}

/** Run one step as its call scope, under today's name, and check the result's shape. */
async function runStep(
	stores: Pick<CommandContext, 'db' | 'keys'>,
	command: string,
	input: Record<string, unknown>,
	stepScope: unknown,
): Promise<CommandResult<unknown>> {
	const scope = parseCallScope(stepScope);
	if (!scope) throw new Error(`step scope ${JSON.stringify(stepScope)} is not a call scope`);
	const drafted = DRAFTED_NAMES[command];
	const name = drafted?.command ?? command;
	const result = (await registry.execute(name, drafted ? drafted.input(input) : input, {
		...stores,
		scope,
		actor: scope.key,
	})) as CommandResult<unknown>;
	const parsed = result.success ? registry.get(name)?.outputSchema.safeParse(result.data) : null;
	if (parsed && !parsed.success) {
		throw new Error(`${name} returned data its outputSchema rejects`);
	}
	return result;
}

describe(`Hosted Violet scenarios tagged ${PHASE_TAG}`, () => {
	beforeAll(() => {
		initializeCore();
		registerKeyCommands();
	});

	it('finds the list-and-revoke job', async () => {
		const names = (await phaseScenarios()).map(({ file }) => file);
		expect(names).toEqual(['02-list-and-revoke-keys.scenario.yaml']);
	});

	it('passes every step of each tagged scenario', async () => {
		for (const { file, scenario } of await phaseScenarios()) {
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
