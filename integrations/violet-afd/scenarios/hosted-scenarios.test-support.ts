/**
 * @fileoverview What the Hosted Violet scenario runners share: the plan's scenario folder, the
 * drafted command names (#1781) mapped to today's, and a step run as its call scope.
 *
 * The scenarios stay in the plan's folder, `docs/features/active/hosted-violet/scenarios/`, and are
 * read from there so the plan and the tests cannot drift. The key commands have their drafted names
 * already; the node, token, audit and impact commands are mapped to today's names below after each
 * result is checked against its real `outputSchema`.
 */

import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	type CommandResult,
	type ScenarioResult,
	parseScenarioFile,
} from '@lushly-dev/afd-testing';
import { type CallScope, type CommandContext, parseCallScope, registry } from '../src/index.js';

const PLAN_SCENARIOS = fileURLToPath(
	new URL('../../../docs/features/active/hosted-violet/scenarios/', import.meta.url),
);
export const ROOT_KEY: CallScope = { key: 'root', node: null, scopes: ['*'] };

interface DraftedAdapter {
	command: string;
	input: (input: Record<string, unknown>) => Record<string, unknown>;
	output?: (data: Record<string, unknown>) => Record<string, unknown>;
}

/** Drafted names (#1781) the scenarios use for commands that exist today under another name. */
const DRAFTED_NAMES: Record<string, DraftedAdapter> = {
	'violet-node-create': {
		command: 'violet-node-create',
		input: ({ parent, id, type, name }) => ({
			parentId: parent ?? null,
			id,
			name: name ?? id,
			...(type !== undefined ? { type } : {}),
		}),
	},
	'violet-node-get': {
		command: 'violet-node-get',
		input: ({ node }) => ({ id: node }),
	},
	'violet-node-list': {
		command: 'violet-node-list',
		input: (input) => input,
	},
	'violet-node-delete': {
		command: 'violet-node-delete',
		input: ({ node, force, reason }) => ({
			id: node,
			...(force !== undefined ? { force } : {}),
			...(reason !== undefined ? { reason } : {}),
		}),
	},
	'violet-node-update': {
		command: 'violet-node-update',
		input: ({ node, description, ...rest }) => ({
			id: node,
			updates: {
				...(description !== undefined ? { name: description } : {}),
				...rest,
			},
		}),
		output: (data) => ({
			...(data.node as Record<string, unknown>),
			changedFields: data.changedFields,
		}),
	},
	'violet-export': {
		command: 'violet-node-export',
		input: ({ node, format, ...rest }) => ({ nodeId: node, format, ...rest }),
	},
	'violet-proposal-create': {
		command: 'violet-proposal-create',
		input: ({ node, changes, reason }) => ({
			node,
			changes: (changes as Array<Record<string, unknown>>).map((change) => ({
				type: change.operation ?? change.type,
				tokenId: change.token ?? change.tokenId,
				...(change.value !== undefined ? { value: change.value } : {}),
				...(change.metadata !== undefined ? { metadata: change.metadata } : {}),
				...(change.reason !== undefined ? { reason: change.reason } : {}),
				...(change.toAncestor !== undefined ? { toAncestor: change.toAncestor } : {}),
			})),
			...(reason !== undefined ? { reason } : {}),
		}),
	},
	'violet-token-add': {
		command: 'violet-token-add',
		input: ({ node, token, value, metadata, reason }) => ({
			nodeId: node,
			tokenId: token,
			value,
			...(metadata !== undefined ? { metadata } : {}),
			...(reason !== undefined ? { reason } : {}),
		}),
	},
	'violet-token-override': {
		command: 'violet-token-override',
		input: ({ node, token, value, reason }) => ({
			nodeId: node,
			tokenId: token,
			value,
			...(reason !== undefined ? { reason } : {}),
		}),
	},
	'violet-token-copy': {
		command: 'violet-token-copy',
		input: ({ node, token, from, asTokenId, reason }) => ({
			nodeId: node,
			tokenId: token,
			fromNode: from,
			...(asTokenId !== undefined ? { asTokenId } : {}),
			...(reason !== undefined ? { reason } : {}),
		}),
	},
	'violet-token-lineage': {
		command: 'violet-token-lineage',
		input: ({ node, token }) => ({ nodeId: node, tokenId: token }),
		output: (data) => ({
			value: data.currentValue,
			from: data.outsideScope ? { outsideScope: true } : { node: data.resolvedAt },
		}),
	},
	'violet-token-resolve': {
		command: 'violet-token-resolve',
		input: ({ node }) => ({ nodeId: node }),
	},
	'violet-change-list': {
		command: 'violet-audit-list',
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
		command: 'violet-change-impact',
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

export async function phaseScenarios(tag: string) {
	const files = readdirSync(PLAN_SCENARIOS)
		.filter((name) => name.endsWith('.scenario.yaml'))
		.sort();
	const tagged = [];
	for (const file of files) {
		const parsed = await parseScenarioFile(join(PLAN_SCENARIOS, file));
		if (!parsed.success) throw new Error(`${file}: ${parsed.error}`);
		if (parsed.scenario.tags?.includes(tag)) tagged.push({ file, scenario: parsed.scenario });
	}
	return tagged;
}

export function summarizeFailures(result: ScenarioResult) {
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
export async function runStep(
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
		return result;
	}
	if (drafted?.output && result.data && typeof result.data === 'object') {
		return {
			...result,
			data: drafted.output(result.data as Record<string, unknown>),
		};
	}
	return result;
}
