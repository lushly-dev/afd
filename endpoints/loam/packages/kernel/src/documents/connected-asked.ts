/**
 * @fileoverview Which connected apps Loam may ask, and with which command: what they hold (D263), and to make, rename,
 * remove or restore one of their documents (D271). A call may wait its turn, and an app may take seconds to answer, so
 * {@link mayAsk} is the one place that says whether an app may be asked: once right before Loam calls it, and again right
 * before its answer is written. What an agent may not run itself, its registry says ({@link closedToAgent}). Which apps
 * a call covers is known as it is checked, before anybody is asked, and none is added later. Who may see the project, and
 * whether it is archived, is what the shared store says of it, never wider than this window's copy (#6170). In the chunk
 * of `connected-sync.ts`.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import { mountToolKey, notPlainRead, notPlainWrite } from '@lushly-dev/loam-manifest';
import type { DocumentTypeV1 } from '@lushly-dev/loam-sdk';
import type { DataAdapter } from '@lushly-dev/local-db';
import type { AppsRuntime, CommandOwner } from '../apps-runtime.js';
import type { DocumentKit } from '../scope/command-kit.js';
import type { ProjectV1, ScopeV1, WorkspaceAppV1 } from '../scope/records.js';
import type { ScopeRuntime } from '../scope/runtime.js';
import {
	asksOutside,
	isOutsideAgent,
	type OutsideAskV1,
	type SyncAskedV1,
} from '../trust-records.js';
import { titleOf } from './connected-open.js';
import type { DocumentCheck, RegisteredTypeV1 } from './document-types.js';

/** A document type of a connected app. */
export type Connected = RegisteredTypeV1 & Required<Pick<RegisteredTypeV1, 'connected'>>;

/** Why an app is not asked, or its answer not used. */
export interface Problem {
	code: string;
	message: string;
	suggestion: string;
}

/** The same, from a refusal that may say nothing of what to do. */
export type Refused = Omit<Problem, 'suggestion'> & { suggestion?: string | undefined };

/** The connected types that open in `at`, those of `instance` alone where it is given, as `call` finds them (#5933). */
export const connectedIn = (
	check: DocumentCheck,
	at: ScopeV1,
	instance?: unknown,
	call?: CommandContext
): Connected[] =>
	[...check.types(call).types.values()].filter(
		(type): type is Connected =>
			type.connected !== undefined &&
			(instance === undefined || type.instance === instance) &&
			!check.opens(type, at, call)
	);

/** How `instance` stands, as `app-list` says it. */
export const stateOf = (apps: AppsRuntime, instance: string) =>
	apps.summaries().find((each) => each.instance === instance)?.state;

/** Whether Loam could not reach an app. An answer that the app itself gave is marked so, whatever code it names. */
export const unreached = (result: unknown): boolean => {
	const { error, metadata } = (result ?? {}) as Partial<CommandResult>;
	return error?.code === 'MOUNT_UNREACHABLE' && metadata?.['dev.loam/trust'] === undefined;
};

/** A list command by its name here. Each connection, and each reading of what an app has, registers an `owner` anew. */
export interface ListCommandV1 {
	name: string;
	owner: CommandOwner;
}

/**
 * The command of `instance` that runs the tool its manifest names as `tool`: the one spelled so, and only where the
 * server has none, one that reads the same, as discovery reads both. One that the manifest names itself is another tool.
 */
export function commandOf(
	apps: AppsRuntime,
	instance: string,
	tool: string
): ListCommandV1 | undefined {
	const manifest = apps.mountedManifest?.(instance);
	const { only, tools } = manifest?.mount ?? {};
	const own = (name: string) => only?.includes(name) || tools?.some((each) => each.tool === name);
	let like: ListCommandV1 | undefined;
	for (const [name, owner] of apps.owners) {
		if (owner.instance !== instance || owner.tool === undefined) continue;
		if (owner.tool === tool) return { name, owner };
		if (
			manifest &&
			!own(owner.tool) &&
			mountToolKey(manifest, owner.tool) === mountToolKey(manifest, tool)
		)
			like = { name, owner };
	}
	return like;
}

/** The command that lists `type`, or why Loam does not run it: known before anybody is asked. */
export const listCommandOf = (
	apps: AppsRuntime,
	{ instance, connected }: Connected
): ListCommandV1 | Problem => readCommandOf(apps, instance, connected.list.command, 'list');

/** Why an app cannot be asked anything now. */
const notConnected = (app: string): Problem => ({
	code: 'MOUNT_UNREACHABLE',
	message: `${app} is not connected`,
	suggestion: `Check that ${app} runs, then connect it again with app-instance-refresh`,
});

/** What {@link commandOf} finds, with what the app says of it. */
function registered(apps: AppsRuntime, instance: string, command: string) {
	const found = commandOf(apps, instance, command);
	return found && { ...found, definition: apps.commands.find(({ name }) => name === found.name) };
}

/** A command that Loam runs by itself, to list what an app holds or to show one (D270), or why it does not. */
export function readCommandOf(
	apps: AppsRuntime,
	instance: string,
	command: string,
	to: 'list' | 'show'
): ListCommandV1 | Problem {
	const app = titleOf(apps, instance);
	const { suggestion, ...failed } = notConnected(app);
	// It keeps the commands it had, and answers none of them.
	if (stateOf(apps, instance) === 'failed') return { ...failed, suggestion };
	const found = registered(apps, instance, command);
	if (!found)
		return {
			code: 'DOCUMENT_LIST_UNAVAILABLE',
			message: `${app} is not connected, or has no command \`${command}\``,
			suggestion,
		};
	const { name, owner, definition } = found;
	const why = notPlainRead({
		// As the kernel takes one that says nothing.
		mutation: definition?.mutation !== false,
		destructive: definition?.destructive,
		approval: owner.approval,
		// By its manifest, however an entry spells it, or by its deployer (#6172).
		sends: owner.sends,
	});
	return why === undefined
		? { name, owner }
		: {
				code: 'DOCUMENT_LIST_UNAVAILABLE',
				message: `${app} says that \`${command}\` ${why}, so Loam does not run it to ${to} documents`,
				suggestion: `Ask who makes ${app} to ${to} its documents with a command that only reads`,
			};
}

/** What Loam has an app do with a document of its own, by the manifest's key for the command (D271). */
export type ChangeV1 = 'create' | 'rename' | 'remove' | 'restore';

/** What each is called to who asked for it. */
export const CHANGE_WORDS = Object.freeze({
	create: 'make documents',
	rename: 'rename its documents',
	remove: 'remove its documents',
	restore: 'restore its documents',
} as const);

/**
 * The command that does `change` for whoever `asks`, or why Loam does not run it: the type names none, its app is not
 * connected, what the app says of the command has changed since its manifest was checked, or it is closed to them.
 */
export function writeCommandOf(
	apps: AppsRuntime,
	{ instance, connected }: Pick<Connected, 'instance' | 'connected'>,
	change: ChangeV1,
	asks: 'agent' | 'person'
): ListCommandV1 | Problem {
	const app = titleOf(apps, instance);
	const unavailable = (message: string, suggestion: string): Problem => ({
		code: 'DOCUMENT_COMMAND_UNAVAILABLE',
		message,
		suggestion,
	});
	const command = connected[change]?.command;
	if (command === undefined)
		return {
			code: 'DOCUMENT_HELD_BY_APP',
			message: `${app} does not let Loam ${CHANGE_WORDS[change]}`,
			suggestion: {
				create: `Make it in ${app}, and it shows here`,
				rename: `Rename it in ${app}, and the new name shows here`,
				remove: `Remove it in ${app}, and it goes from the lists here`,
				restore: `Restore it in ${app}, and it shows here again`,
			}[change],
		};
	const state = stateOf(apps, instance);
	if (state === 'failed') return notConnected(app);
	const found = registered(apps, instance, command);
	if (!found)
		return state === 'ready'
			? unavailable(
					`${app} has no command \`${command}\`, so Loam cannot ${CHANGE_WORDS[change]}`,
					`Ask who makes ${app}, or connect it again with app-instance-refresh`
				)
			: notConnected(app);
	const { name, owner, definition } = found;
	const why =
		owner.task === 'required'
			? 'runs only as a task'
			: notPlainWrite(
					{
						mutation: definition?.mutation,
						destructive: definition?.destructive,
						approval: owner.approval,
						sends: owner.sends,
					},
					change === 'remove'
				);
	if (why !== undefined)
		return unavailable(
			`${app} says that \`${command}\` ${why}, so Loam does not run it to ${CHANGE_WORDS[change]}`,
			`Ask who makes ${app} for a command that Loam can run, and use ${app} itself until then`
		);
	// An app's command that is closed to agents stays closed to them here, and one its deployer did not offer to people.
	const open = definition?.expose;
	if (asks === 'agent' ? open?.agent !== true : owner.named && open?.palette === false)
		return unavailable(
			asks === 'agent'
				? `Agents may not run \`${command}\` of ${app}`
				: `This deployment does not offer \`${command}\` of ${app} to people`,
			asks === 'agent'
				? 'Ask the person to do it in Loam'
				: `Ask the deployer to set expose.palette = true for \`${name}\` under the app's commands`
		);
	return { name, owner };
}

/** What Loam may have the app of `type` do now, and why not where its manifest names a command that does not pass. */
export function offeredOf(
	apps: AppsRuntime,
	type: Pick<Connected, 'instance' | 'connected'>
): { can: NonNullable<DocumentTypeV1['can']>; problems: Problem[]; connected: boolean } {
	const passes = (change: ChangeV1) =>
		type.connected[change] ? writeCommandOf(apps, type, change, 'person') : undefined;
	const found = (['create', 'rename', 'remove', 'restore'] as const).map(
		(change) => [change, passes(change)] as const
	);
	const problems = found.flatMap(([, held]) => (held && 'code' in held ? [held] : []));
	const lost = problems.some(({ code }) => code === 'MOUNT_UNREACHABLE');
	// Of one that is not connected its manifest alone speaks: it is asked again before anything is done.
	const has = Object.fromEntries(
		found.map(([change, held]) => [
			change,
			!!held && (!('code' in held) || held.code === 'MOUNT_UNREACHABLE'),
		])
	);
	return {
		can: [
			...(has.create ? (['create'] as const) : []),
			...(has.rename ? (['rename'] as const) : []),
			// One that names a `restore` which does not pass is not removed as if it could never come back.
			...(has.remove
				? type.connected.restore
					? has.restore
						? (['trash'] as const)
						: []
					: (['delete'] as const)
				: []),
		],
		problems: problems.filter(({ code }) => code !== 'MOUNT_UNREACHABLE'),
		connected: !lost,
	};
}

export const turnedOff = (app: string, call = 'document-sync'): Problem => ({
	code: 'DOCUMENT_TYPE_UNAVAILABLE',
	message: `${app} was turned off here, or replaced`,
	suggestion: `Turn it on for this project, then ask again with ${call}`,
});

/** The store failed before anybody was asked. */
export const UNREAD: Problem = {
	code: 'DOCUMENT_LIST_UNSAVED',
	message: 'Loam could not read which apps list documents in this project',
	suggestion: 'Nobody was asked and nothing changed. Ask again with document-sync',
};

type Stored<T> = T | null | undefined;

/**
 * Whether `app`, as the store has it, is on and open in the project `slug`, and still the app and the server this window
 * runs (`here`). One the store has not, or whose deployment no longer lists it, is off, whatever this window's copy says.
 */
export const isOn = (
	app: Stored<WorkspaceAppV1>,
	here: WorkspaceAppV1 | undefined,
	slug: string | undefined
): app is WorkspaceAppV1 =>
	!!app &&
	!!here &&
	app.listed !== null &&
	app.app === here.app &&
	app.route === here.route &&
	(app.transport ?? 'http') === (here.transport ?? 'http') &&
	app.overrides.enabled !== false &&
	(app.projects === undefined || app.projects.includes(slug as string));

/** Whether an app is trusted: here, and as the store has it too, where another window may have taken it back. */
const trusts = (apps: AppsRuntime, instance: string, app: Stored<WorkspaceAppV1>): boolean =>
	!!app && apps.trusted?.(instance) === true && apps.trusted(instance, app);

/**
 * Why an outside agent's own call of the app's `command` is asked for, by this window's record of the app and the store's,
 * so that what Loam has the app do by it is too (D271), or undefined where it runs at once. Trust is for the tools a manifest
 * lists by their exact names (#6172).
 */
export const stillAsks = (
	apps: AppsRuntime,
	instance: string,
	app: Stored<WorkspaceAppV1>,
	{ owner }: Pick<ListCommandV1, 'owner'>
): OutsideAskV1 | undefined => asksOutside(owner, trusts(apps, instance, app));

/** The same of a list that Loam reads for an outside agent, whatever its app's entry says of the `labels` in it (D263). */
const listAsks = (
	apps: AppsRuntime,
	instance: string,
	app: Stored<WorkspaceAppV1>,
	{ owner: { trust } }: Pick<ListCommandV1, 'owner'>
): OutsideAskV1 | undefined => asksOutside({ trust }, trusts(apps, instance, app));

/** What says whether a command is open to agents: the registry an agent's own call goes through. */
export interface AgentRegistry {
	/** What a call of `name` there is refused with before it runs, or undefined where it is open. */
	registryLookupRefusal?(
		iface: 'palette' | 'agent',
		name: string
	): Promise<CommandResult<never> | undefined>;
}

/** Why an agent may not run `list` through a sync: what its own call of it is refused with, or undefined where it may. */
export const closedToAgent = async (
	{ registryLookupRefusal }: AgentRegistry,
	{ name }: ListCommandV1
): Promise<Refused | undefined> => (await registryLookupRefusal?.('agent', name))?.error;

/**
 * Whether an agent's own call of `list` would run as things stand, and ask nobody: what Loam reads of it on the way to
 * something else, that agent learns (D271).
 */
export async function readsList(
	{
		apps,
		check,
		store,
		...deps
	}: AgentRegistry & {
		apps: AppsRuntime;
		check: DocumentCheck;
		store: DataAdapter;
	},
	list: ListCommandV1,
	instance: string,
	at: Required<ScopeV1>,
	context: CommandContext
): Promise<boolean> {
	if (await closedToAgent(deps, list)) return false;
	const app = await store.get<WorkspaceAppV1>(APPS, instance);
	if (isOutsideAgent(context.actor) && listAsks(apps, instance, app, list)) return false;
	return (await check.acts?.(list.name, context, [at.project])) === true;
}

/** The words of a refusal about a project. */
type AskKit = Pick<DocumentKit, 'archivedRefusal' | 'projectNotFound'>;

/**
 * What an agent's sync in `at` would ask: the apps that are on and whose list can run, for its card to name. Or why it
 * could ask none, known before anybody is asked: `storedAt` gives the project, or says that it is closed to it or archived.
 */
export async function syncAsked(
	{
		scope,
		store,
		...deps
	}: AgentRegistry & { apps(): AppsRuntime; scope: ScopeRuntime; store: DataAdapter },
	check: DocumentCheck,
	storedAt: (at: ScopeV1) => Promise<ProjectV1 | CommandResult<never> | undefined>,
	at: ScopeV1,
	instance: unknown,
	context: CommandContext
): Promise<SyncAskedV1 | Refused> {
	const apps = deps.apps();
	const asked: SyncAskedV1 = { apps: [], says: '' };
	let none: Refused | undefined;
	try {
		// First, so who may not see the project hears nothing of it.
		const project = await storedAt(at);
		if (project && 'success' in project) return project.error as Refused;
		for (const type of connectedIn(check, at, instance, context)) {
			const app = await store.get<WorkspaceAppV1>(APPS, type.instance);
			const list = listCommandOf(apps, type);
			if ('code' in list) none ??= list;
			else if (!isOn(app, scope.workspaceApps.get(type.instance), project?.slug))
				none ??= turnedOff(titleOf(apps, type.instance));
			else if (!asked.apps.includes(type.instance)) {
				const closed = await closedToAgent(deps, list);
				if (closed) none ??= closed;
				else {
					asked.apps.push(type.instance);
					asked.outside ??= listAsks(apps, type.instance, app, list);
				}
			}
		}
	} catch {
		return UNREAD;
	}
	if (asked.apps.length === 0) return none ?? nobody(instance);
	const names = asked.apps.map((app) => titleOf(apps, app)).join(', ');
	return { ...asked, says: `It asks ${names} what they hold.` };
}

/** Where the store keeps the apps: what another window wrote there, this one's own copy does not say. */
const APPS = 'workspace-app';

/** A project, and an app that keeps documents in it, as the store has them. */
export interface StandingV1 {
	project: Stored<ProjectV1>;
	app: Stored<WorkspaceAppV1>;
}

export async function standingOf(
	{ check, store }: { check: DocumentCheck; store: DataAdapter },
	{ at, context }: Pick<AskV1, 'at' | 'context'>,
	instance: string
): Promise<StandingV1> {
	const [project, app] = await Promise.all([
		check.project(at.project as string, context),
		store.get<WorkspaceAppV1>(APPS, instance),
	]);
	return { project, app };
}

/** What a sync asks one app: the `types` that one of its commands lists. */
export interface AskV1 {
	at: ScopeV1;
	context: CommandContext;
	types: readonly [Connected, ...Connected[]];
	/** A person said yes to it, on a card that names the app. */
	approved: boolean;
	/** What the app is asked for instead of its list: the command, and the call that asks (D271). */
	change?: { call: string; command(): ListCommandV1 | Problem };
}

/**
 * Whether who called may read the project as the store has it, never wider than this window's copy (#6170). As it stands,
 * and not as one of the call's checks: those let it in, which its entry says (#5933), and it may have written since.
 */
export const mayRead = (
	scope: ScopeRuntime,
	{ at, context }: Pick<AskV1, 'at' | 'context'>,
	project: Stored<ProjectV1>
): project is ProjectV1 =>
	scope.allows(context.actor, at) && scope.allows(context.actor, at, project ?? null);

/** Why who called may ask nothing in the project: it is closed to them or archived, here or by the store. */
export const shutTo = (
	scope: ScopeRuntime,
	kit: AskKit,
	ask: Pick<AskV1, 'at' | 'context'>,
	project: Stored<ProjectV1>
): Refused | undefined => {
	if (!mayRead(scope, ask, project)) return kit.projectNotFound().error;
	const held = [project, scope.projects.get(project.id)].find(
		(each) => each?.status === 'archived'
	);
	return held && kit.archivedRefusal(held).error;
};

/**
 * The command that `ask` may run now, or why it may not: the project is open to who called and not archived; the app is
 * on, connected, and trusted by that caller or approved by a person; its command does no more than it is asked for. With
 * `was`, the command an answer came from, also why that answer may not be used: its connection has gone. Nothing in it is
 * waited for, so what follows at once holds.
 */
export function mayAsk(
	{ apps, scope, check }: { apps: AppsRuntime; scope: ScopeRuntime; check: DocumentCheck },
	kit: AskKit,
	ask: AskV1,
	stored: StandingV1,
	was?: ListCommandV1
): ListCommandV1 | Refused {
	const { at, context, types, approved, change } = ask;
	const call = change?.call ?? 'document-sync';
	const { project, app } = stored;
	const [{ instance }] = types;
	const shut = shutTo(scope, kit, ask, project);
	if (shut) return shut;
	const title = titleOf(apps, instance);
	const held = check.types().types;
	const same = (type: Connected) => {
		const now = held.get(type.id);
		return (
			now?.instance === instance &&
			JSON.stringify(now.connected) === JSON.stringify(type.connected) &&
			!check.opens(now, at)
		);
	};
	if (!isOn(app, scope.workspaceApps.get(instance), project?.slug) || !types.every(same))
		return turnedOff(title, call);
	const list = change ? change.command() : listCommandOf(apps, types[0]);
	if ('code' in list) return list;
	const why =
		isOutsideAgent(context.actor) &&
		!approved &&
		(change ? stillAsks : listAsks)(apps, instance, app, list);
	if (why)
		return {
			code: 'HUMAN_REQUIRED',
			message: `Agents may not ask ${title} by themselves, since it ${why === 'outside' ? 'is not trusted' : 'does not list the command'}`,
			suggestion: `Ask again with ${call}, and a person is asked first`,
		};
	if (was === undefined || list.owner === was.owner) return list;
	return {
		code: 'DOCUMENT_TYPE_UNAVAILABLE',
		message: `${title} connected again while Loam asked it`,
		suggestion: 'Ask again with document-sync',
	};
}

/** Why nobody is asked where no app lists documents. */
export const nobody = (instance: unknown): Problem => ({
	code: 'DOCUMENT_TYPE_UNAVAILABLE',
	message: `No connected app${instance === undefined ? '' : ` '${String(instance)}'`} lists documents in this project`,
	suggestion: 'List the apps with app-list, and the document types with document-type-list',
});
