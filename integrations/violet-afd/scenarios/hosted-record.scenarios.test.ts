/**
 * @fileoverview The Hosted Violet scenario of phase E1 (tag `e1`, #3633): a hosted tree recorded
 * with `export.record`, run in-process against `@lushly-dev/violet-afd`.
 *
 * The scenario stays in the plan's folder, `docs/features/active/hosted-violet/scenarios/`, and is
 * read from there so the plan and this test cannot drift. It is written against the drafted
 * command names of issue #1781, mapped to today's names below. A step's `scope` is the call scope
 * a host derives from the caller's key; a step without one runs as the root key.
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
import { beforeAll, describe, expect, it } from 'vitest';
import {
	type CallScope,
	type CommandContext,
	createMemoryKeyStore,
	initializeCore,
	parseCallScope,
	registerKeyCommands,
	registry,
} from '../src/index.js';

const PLAN_SCENARIOS = fileURLToPath(
	new URL('../../../docs/features/active/hosted-violet/scenarios/', import.meta.url),
);
const PHASE_TAG = 'e1';
const ROOT_KEY: CallScope = { key: 'root', node: null, scopes: ['*'] };

interface DraftedAdapter {
	command: string;
	input: (input: Record<string, unknown>) => Record<string, unknown>;
	output?: (data: Record<string, unknown>) => Record<string, unknown>;
}

/** Drafted names (#1781) the scenarios use for commands that exist today under another name. */
/** Drafted names (#1781) the scenarios use for commands that exist today under another name. */
const DRAFTED_NAMES: Record<string, DraftedAdapter> = {
	'violet-node-create': {
		command: 'node.create',
		input: ({ parent, id, type, name }) => ({
			parentId: parent ?? null,
			id,
			name: name ?? id,
			...(type !== undefined ? { type } : {}),
		}),
	},
	'violet-token-add': {
		command: 'token.add',
		input: ({ node, token, value }) => ({ nodeId: node, tokenId: token, value }),
	},
	'violet-token-override': {
		command: 'token.override',
		input: ({ node, token, value }) => ({ nodeId: node, tokenId: token, value }),
	},
	'violet-token-subtract': {
		command: 'token.subtract',
		input: ({ node, token }) => ({ nodeId: node, tokenId: token }),
	},
	'violet-token-reset': {
		command: 'token.reset',
		input: ({ node, token, toAncestor }) => ({
			nodeId: node,
			tokenId: token,
			...(toAncestor !== undefined ? { toAncestor } : {}),
		}),
	},
	'violet-token-copy': {
		command: 'token.copy',
		input: ({ node, token, from, asTokenId }) => ({
			nodeId: node,
			tokenId: token,
			fromNode: from,
			...(asTokenId !== undefined ? { asTokenId } : {}),
		}),
	},
	'violet-tree-export': {
		command: 'export.tree',
		input: ({ node }) => (node !== undefined ? { rootId: node } : {}),
	},
	'violet-tree-record': {
		command: 'export.record',
		input: ({ node }) => (node !== undefined ? { rootId: node } : {}),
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

/** Map today's `node.list` name in error suggestions to the drafted `violet-node-list` name. */
function adaptErrorForDraftedNames(result: CommandResult<unknown>): CommandResult<unknown> {
	if (result.success || !result.error?.suggestion) return result;
	return {
		...result,
		error: {
			...result.error,
			suggestion: result.error.suggestion.replace(/\bnode\.list\b/g, 'violet-node-list'),
		},
	};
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
		throw new Error(`${name} returned data its outputSchema rejects: ${parsed.error.message}`);
	}
	if (!result.success) {
		return adaptErrorForDraftedNames(result);
	}
	if (drafted?.output && result.data && typeof result.data === 'object') {
		return {
			...result,
			data: drafted.output(result.data as Record<string, unknown>),
		};
	}
	return result;
}

describe(`Hosted Violet scenarios tagged ${PHASE_TAG}`, () => {
	beforeAll(() => {
		initializeCore();
		registerKeyCommands();
	});

	it('finds the record job', async () => {
		const names = (await phaseScenarios()).map(({ file }) => file);
		expect(names).toEqual(['13-keep-a-record-of-the-tree.scenario.yaml']);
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
