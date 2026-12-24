/**
 * @fileoverview The specialists of a ready app (phase 5 specification, 9.5): the agents Loam's own gives a whole task in
 * one app to. A native or view app has the ones its manifest declares. A mounted app has some only while it is trusted
 * (#5633, #5634): the ones its manifest declares, or one that may use every command the app opens to agents.
 */

import { SPECIALIST_BUDGET_DEFAULTS_V1 } from '@lushly-dev/loam-manifest';
import type { AppSpecialistRuntimeV1 } from '../apps-runtime.js';
import type { AppSpecialistV1 } from '../types.js';
import type { AppRecord } from './operations.js';

/**
 * As many tools as a manifest may give one specialist: with the four Loam adds, no more than a model takes. An app with
 * more commands declares its own specialists.
 */
const GENERAL_TOOLS_MAX = 124;

const GENERAL_INSTRUCTIONS = [
	'Do the whole of what you are asked in this app, with its commands.',
	'Look first: find what the task is about by listing or reading it, and use the ids you were given.',
	'After you change something, read it back. If it is not what was asked for, put it right.',
	'If one part cannot be done, do the others and say which part is left and why.',
	'Answer in a few sentences: what you did, the id or link of each thing you made or changed, and what is still to do or decide.',
].join('\n');

/** The one a trusted mounted app has when its manifest declares none. */
function generalOf(record: AppRecord): AppSpecialistRuntimeV1 {
	const about = record.manifest?.plugin.description;
	return {
		id: 'specialist',
		qualifiedId: `${record.instance}/specialist`,
		instance: record.instance,
		title: record.title.slice(0, 80),
		description: `Does a whole task in ${record.title}${about ? `. ${about}` : ''}`.slice(0, 256),
		instructions: GENERAL_INSTRUCTIONS,
		tools: [],
		budget: { ...SPECIALIST_BUDGET_DEFAULTS_V1 },
	};
}

/**
 * `record`'s specialists now, each with its tools as command names. A mounted app's manifest names its server's tools,
 * so each is read against what discovery registered: one that is missing or closed to agents is left out, and so is a
 * specialist with none left.
 */
export function specialistsOf(record: AppRecord): AppSpecialistRuntimeV1[] {
	const copies = record.specialistDefs.map((declared) => ({
		...declared,
		tools: [...declared.tools],
		budget: { ...declared.budget },
	}));
	if (record.kind !== 'mounted') return copies;
	if (record.mounted?.trusted() !== true) return [];
	const open = new Map(record.mounted.agentCommands().map(({ tool, name }) => [tool, name]));
	if (copies.length === 0)
		return open.size === 0
			? []
			: [{ ...generalOf(record), tools: [...open.values()].slice(0, GENERAL_TOOLS_MAX) }];
	return copies
		.map((declared) => ({
			...declared,
			tools: declared.tools.flatMap((tool) => open.get(tool) ?? []),
		}))
		.filter(({ tools }) => tools.length > 0);
}

/**
 * `listed`, a full list of Loam's own agent, less the commands of apps that give way to their specialists (4.5, #5634):
 * whole apps, each with specialists that can run every command of it, the largest first, until the rest fit in `max`.
 * `first` always stays. A pack's specialist, which the deployer narrows, makes no app give way.
 */
export function giveWay<T extends { name: string }>(
	listed: readonly T[],
	specialists: ReadonlyArray<Pick<AppSpecialistRuntimeV1, 'tools' | 'pack'>>,
	max: number,
	first: readonly string[],
	instanceOf: (command: string) => string | undefined
): T[] {
	const theirs = new Set(specialists.flatMap(({ pack, tools }) => (pack ? [] : tools)));
	const apps = new Map<string | undefined, Set<string>>();
	for (const { name } of listed) {
		const app = instanceOf(name);
		apps.set(app, (apps.get(app) ?? new Set()).add(name));
	}
	const whole = [...apps.values()]
		.filter((names) => [...names].every((name) => theirs.has(name)))
		.sort((a, b) => b.size - a.size);
	let rest = [...listed];
	for (const names of whole) {
		if (rest.length <= max) break;
		rest = rest.filter(({ name }) => first.includes(name) || !names.has(name));
	}
	return rest;
}

/** A specialist as `app-get` shows it: never its instructions or its schema. */
export const shownSpecialist = ({
	id,
	qualifiedId,
	title,
	description,
	tools,
	budget,
	inputSchema,
}: AppSpecialistRuntimeV1): AppSpecialistV1 => ({
	id,
	qualifiedId,
	title,
	description,
	tools,
	budget,
	hasInputSchema: inputSchema !== undefined,
});
