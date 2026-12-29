/**
 * @fileoverview A connected app's command that only a person may run (#6402), such as one that approves something. Its
 * manifest says so with `people_only = true`. No agent can run it, and neither can another app, whatever the deployment or
 * an owner opens. No agent is offered it, and Loam's search and lists of commands leave it out for them. Other records
 * may still name it: the deployment's settings, a question that waits in the inbox, how often it ran.
 *
 * Loam sees no press inside an app's page, and a page's script can call a command by itself, as when an agent opens the
 * page. So a page's call proves nothing, and Loam asks in its own dialog, which only a person's press there answers, for
 * that call alone: an old yes answers no later one. A run from the shell's palette is such a press already.
 */

import type { CommandContext, CommandError, CommandResult } from '@lushly-dev/afd-core';
import type { ManifestV6 } from '@lushly-dev/loam-manifest';
import type { CommandOwner } from '../apps-runtime.js';
import type { KernelFieldContext } from '../context-fields.js';
import { kernelFailure } from '../errors.js';
import type { CommandFlags } from './exposure.js';
import type { MountWarningV1 } from './mounted-catalog.js';

/** A page's `_meta` key that names a question it asked, to learn what became of it: such a call asks and runs nothing. */
export const ASKED = 'dev.loam/asked';

type MountTool = NonNullable<NonNullable<ManifestV6['mount']>['tools']>[number];
type NameOf = (tool: string, override?: string) => unknown;
type Call = CommandContext & KernelFieldContext & { confirmation?: unknown };

/**
 * Whether `entry` means `tool`, as its server lists it, which came to the command `name`: by the name its own tool comes
 * to, so no other spelling is a way round it, and by the name it gives the command, so nor is a server that lists a tool
 * by that name.
 */
const means = (
	entry: MountTool,
	{ tool, name }: { tool: string; name: unknown },
	nameOf: NameOf
): boolean =>
	entry.tool === tool ||
	nameOf(entry.tool) === nameOf(tool) ||
	nameOf(entry.tool, entry.name) === name;

/**
 * What a catalog holds over its `flags` of a person's command, closed to agents and to apps. One of the manifest's
 * `entries` that says so of it is enough, whatever another says of the same tool.
 */
export function peopleOnlyOf(
	entries: readonly MountTool[] | undefined,
	command: { tool: string; name: string },
	nameOf: NameOf,
	{ expose }: CommandFlags
): { peopleOnly: true; expose: CommandFlags['expose'] } | undefined {
	return entries?.some((entry) => entry.people_only && means(entry, command, nameOf))
		? { peopleOnly: true, expose: { palette: expose.palette, agent: false } }
		: undefined;
}

/** A warning for each entry for people only that means none of `tools`, so it keeps nothing: a misspelt one, most likely. */
export const strayPeopleOnly = (
	entries: readonly MountTool[] | undefined,
	tools: readonly string[],
	nameOf: NameOf
): MountWarningV1[] =>
	(entries ?? [])
		.filter(
			(entry) =>
				entry.people_only &&
				!tools.some((tool) => means(entry, { tool, name: nameOf(tool) }, nameOf))
		)
		.map(({ tool }) => ({
			code: 'INSTANCE_OVERRIDE_UNKNOWN',
			message: `\`mount.tools\` keeps \`${visible(tool)}\` for people only, and Loam read no such tool from this server, so nothing is kept from agents by it.`,
			suggestion: "Correct the tool's name in the app's manifest, as its server lists it.",
		}));

/** What hides or reorders text, as the chrome's `preview-words.ts` finds it in a preview. */
const UNSAFE =
	/[^\P{Zs} ]|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800]/gu;

/** A manifest's own words with each such character shown as its code point, and a backslash as two. */
const visible = (text: string): string =>
	text
		.replaceAll('\\', '\\\\')
		.replace(UNSAFE, (char) => `\\u{${char.codePointAt(0)?.toString(16).toUpperCase()}}`);

/** A server's title without them, a line's end as a space. */
const plainTitle = (text = ''): string =>
	text
		.slice(0, 120)
		.replace(UNSAFE, (char) => (/\s/.test(char) ? ' ' : ''))
		.trim();

/** What anyone else is answered, in words an agent can pass on. */
export const peopleOnlyError = (name: string, instance: string): CommandError =>
	kernelFailure(
		'HUMAN_REQUIRED',
		`Only a person can run '${name}', never an agent, whatever the settings say`,
		`Ask the person to do it in the page of '${instance}' in Loam`,
		{ retryable: false }
	).error as CommandError;

/** Whether a person may be behind `context`: the shell's own call, or one of the app's own page, by nobody's agent. */
export function maybePerson(context: CommandContext, instance: string): boolean {
	const { interface: iface, actor, caller } = context as Call;
	return (
		iface === 'palette' && actor?.kind !== 'agent' && (caller === undefined || caller === instance)
	);
}

/**
 * Whether a person did it: their own press in the shell, or the page's call once they confirmed it. The confirmations'
 * gate alone lets a call through that names one, and only for the act that holds it.
 */
export const isPerson = (context: CommandContext, instance: string): boolean =>
	maybePerson(context, instance) &&
	((context as Call).caller === undefined || (context as Call).confirmation !== undefined);

/** The questions a person said yes to whose calls run now, which may outlast the question's 10 minutes, as a task does. */
const RUNNING = new Set<unknown>();

/** What became of a page's question, as `confirmation-get` answers it: still `pending` while the call it let through runs. */
export function askedState(result: CommandResult, id: unknown): CommandResult {
	const { state, result: _expired, ...rest } = (result.data ?? {}) as Record<string, unknown>;
	return state === 'expired' && RUNNING.has(id)
		? { ...result, data: { ...rest, state: 'pending' } }
		: result;
}

/** What a person is told who reads or sets how freely agents may run one of these: no agent ever does. */
function modeless(name: string, input: unknown, owners: Owners): CommandResult | undefined {
	const { command, commands, mode } = (input ?? {}) as Record<string, unknown>;
	if (name !== 'autonomy-get' && !(name === 'autonomy-set' && mode)) return undefined;
	const asked = Array.isArray(commands) ? commands.map((each) => each?.command) : [command];
	const index = asked.findIndex((each) => owners.get(each as string)?.peopleOnly);
	return index < 0
		? undefined
		: kernelFailure(
				'AUTONOMY_COMMAND_UNKNOWN',
				`Only a person can run '${asked[index]}', so there is no agent's mode for it`,
				'Choose another command',
				{ retryable: false, ...(commands ? { details: { index } } : {}) }
			);
}

/** Loam's search and an app's list of commands as an agent or another app reads them: these are not there. */
function withoutThem(name: string, result: CommandResult, owners: Owners): CommandResult {
	const { items, commands, hidden } = (result.data ?? {}) as {
		items?: Array<{ name: string }>;
		commands?: Array<{ name: string }>;
		hidden?: number;
	};
	const kept = (rows: Array<{ name: string }>) =>
		rows.filter((row) => !owners.get(row.name)?.peopleOnly);
	if (name === 'palette-search' && items) return { ...result, data: { items: kept(items) } };
	if (name !== 'app-command-list' || !commands) return result;
	const rows = kept(commands);
	return {
		...result,
		data: { commands: rows, hidden: (hidden ?? 0) + commands.length - rows.length },
	};
}

type Owners = ReadonlyMap<string, Pick<CommandOwner, 'peopleOnly' | 'instance'>>;

/**
 * What stands before the confirmations' gate for every command, here rather than in `late/`, which has little room. A
 * call no person may be behind is refused with nobody asked. One that a person may be behind is asked `anew`: no stored
 * yes answers it. Loam's search shows an agent none of these, and nobody reads or sets an agent's mode for one.
 */
export function peopleOnlyGate(owners: Owners) {
	const keptFrom = (name: string, context: CommandContext): CommandError | undefined => {
		const { peopleOnly, instance } = owners.get(name) ?? {};
		return maybePerson(context, instance as string) ? undefined : peopleOnly;
	};
	const gate = async (
		name: string,
		input: unknown,
		context: CommandContext,
		next: () => Promise<CommandResult>
	): Promise<CommandResult> => {
		const kept = keptFrom(name, context);
		if (kept) return { success: false, error: kept };
		const byPerson = maybePerson(context, '');
		const unset = byPerson && modeless(name, input, owners);
		if (unset) return unset;
		if (!owners.get(name)?.peopleOnly) {
			const result = await next();
			return byPerson ? result : withoutThem(name, result, owners);
		}
		const call = context as Call & { anew?: true };
		call.anew = true;
		const { confirmation } = call;
		if (confirmation === undefined) return next();
		RUNNING.add(confirmation);
		try {
			return await next();
		} finally {
			RUNNING.delete(confirmation);
		}
	};
	return { keptFrom, gate };
}

/** Whether a person's command runs for its own page: the one caller that `isPerson` lets through (`surface` is lost). */
export const forOwnPage = (command: { peopleOnly?: true }, context: CommandContext): boolean =>
	command.peopleOnly === true && (context as Call).caller !== undefined;

/** What Loam asks before a page's call of a person's command runs; undefined for a press in the shell. */
export const peopleOnlyAsk = (
	command: { name: string; title?: string; destructive?: boolean },
	context: CommandContext,
	instance: string
) =>
	(context as Call).caller === undefined
		? undefined
		: {
				title: plainTitle(command.title) || command.name,
				// Its own name too, which Loam gives it: the title is its server's to choose. A question holds 200 characters.
				prompt: `Only a person can run '${command.name}'. Confirm it if you asked for it in the app.`,
				danger: command.destructive === true,
				instance,
			};
