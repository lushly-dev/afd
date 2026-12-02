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
const PHASE_TAG = 'b2';
const ROOT_KEY: CallScope = { key: 'root', node: null, scopes: ['*'] };

interface DraftedAdapter {
	command: string;
	input: (input: Record<string, unknown>) => Record<string, unknown>;
	output?: (data: Record<string, unknown>) => Record<string, unknown>;
}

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
	'violet-node-get': {
		command: 'node.get',
		input: ({ node }) => ({ id: node }),
	},
	'violet-node-list': {
		command: 'node.list',
		input: (input) => input,
	},
	'violet-node-delete': {
		command: 'node.delete',
		input: ({ node, force, reason }) => ({
			id: node,
			...(force !== undefined ? { force } : {}),
			...(reason !== undefined ? { reason } : {}),
		}),
	},
	'violet-token-add': {
		command: 'token.add',
		input: ({ node, token, value, metadata, reason }) => ({
			nodeId: node,
			tokenId: token,
			value,
			...(metadata !== undefined ? { metadata } : {}),
			...(reason !== undefined ? { reason } : {}),
		}),
	},
	'violet-token-override': {
		command: 'token.override',
		input: ({ node, token, value, reason }) => ({
			nodeId: node,
			tokenId: token,
			value,
			...(reason !== undefined ? { reason } : {}),
		}),
	},
	'violet-token-copy': {
		command: 'token.copy',
		input: ({ node, token, from, asTokenId, reason }) => ({
			nodeId: node,
			tokenId: token,
			fromNode: from,
			...(asTokenId !== undefined ? { asTokenId } : {}),
			...(reason !== undefined ? { reason } : {}),
		}),
	},
	'violet-token-lineage': {
		command: 'token.lineage',
		input: ({ node, token }) => ({ nodeId: node, tokenId: token }),
		output: (data) => ({
			value: data.currentValue,
			from: data.outsideScope ? { outsideScope: true } : { node: data.resolvedAt },
		}),
	},
	'violet-token-resolve': {
		command: 'tokens.resolve',
		input: ({ node }) => ({ nodeId: node }),
	},
	'violet-change-list': {
		command: 'audit.list',
		input: ({ node, ...rest }) => ({
			...(node !== undefined ? { nodeId: node } : {}),
			...rest,
		}),
		output: (data) => {
			const summary = data.summary as { total: number };
			return {
				total: summary.total,
				events: data.events,
			};
		},
	},
	'violet-change-preview': {
		command: 'changes.impact',
		input: ({ node, changes }) => ({
			nodeId: node,
			changes: (changes as Array<Record<string, unknown>>).map((change) => ({
				type: change.operation,
				tokenId: change.token,
				...(change.value !== undefined ? { value: change.value } : {}),
				...(change.toAncestor !== undefined ? { toAncestor: change.toAncestor } : {}),
			})),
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

	it('finds all six phase B2 scenarios', async () => {
		const names = (await phaseScenarios()).map(({ file }) => file);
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
