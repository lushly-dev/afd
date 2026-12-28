/**
 * @fileoverview Which connected apps `document-sync` may ask what they hold, and with which command (D263). A call may
 * wait its turn, and an app may take seconds to answer, so {@link mayAsk} is the one place that says whether an app
 * may be asked: once right before Loam calls it, and again right before its answer is written. What an agent may not
 * run itself, its registry says ({@link closedToAgent}). Which apps a call covers is known as it is checked, before
 * anybody is asked, and none is added later. Who may see the project, and whether it is archived, is what the shared
 * store says of it, never wider than this window's copy (#6170). In the chunk of `connected-sync.ts`.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import { mountToolKey, notPlainRead } from '@lushly-dev/loam-manifest';
import type { DataAdapter } from '@lushly-dev/local-db';
import type { AppsRuntime, CommandOwner } from '../apps-runtime.js';
import type { DocumentKit } from '../scope/command-kit.js';
import type { ProjectV1, ScopeV1, WorkspaceAppV1 } from '../scope/records.js';
import type { ScopeRuntime } from '../scope/runtime.js';
import { isOutsideAgent, type SyncAskedV1 } from '../trust-records.js';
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

/** A command that Loam runs by itself, to list what an app holds or to show one (D270), or why it does not. */
export function readCommandOf(
	apps: AppsRuntime,
	instance: string,
	command: string,
	to: 'list' | 'show'
): ListCommandV1 | Problem {
	const app = titleOf(apps, instance);
	const reconnect = `Check that ${app} runs, then connect it again with app-instance-refresh`;
	// It keeps the commands it had, and answers none of them.
	if (stateOf(apps, instance) === 'failed')
		return {
			code: 'MOUNT_UNREACHABLE',
			message: `${app} is not connected`,
			suggestion: reconnect,
		};
	const list = commandOf(apps, instance, command);
	if (list) {
		const { approval, sends } = list.owner;
		const definition = apps.commands.find((each) => each.name === list.name);
		const why = notPlainRead({
			// As the kernel takes one that says nothing.
			mutation: definition?.mutation !== false,
			destructive: definition?.destructive,
			approval,
			// By its manifest, however an entry spells it, or by its deployer (#6172).
			sends,
		});
		return why === undefined
			? list
			: {
					code: 'DOCUMENT_LIST_UNAVAILABLE',
					message: `${app} says that \`${command}\` ${why}, so Loam does not run it to ${to} documents`,
					suggestion: `Ask who makes ${app} to ${to} its documents with a command that only reads`,
				};
	}
	return {
		code: 'DOCUMENT_LIST_UNAVAILABLE',
		message: `${app} is not connected, or has no command \`${command}\``,
		suggestion: reconnect,
	};
}

const turnedOff = (app: string): Problem => ({
	code: 'DOCUMENT_TYPE_UNAVAILABLE',
	message: `${app} was turned off here, or replaced`,
	suggestion: 'Turn it on for this project, then ask again with document-sync',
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

/**
 * Whether an app that is on is trusted for its `list`: here, and by the store too, where another window may have taken it
 * back. Trust is for the tools a manifest lists by their exact names, as for an agent's own call of one (#6172).
 */
const isTrusted = (
	apps: AppsRuntime,
	instance: string,
	app: WorkspaceAppV1,
	{ owner }: ListCommandV1
): boolean =>
	owner.trust !== undefined && apps.trusted?.(instance) === true && apps.trusted(instance, app);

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
	const asked: SyncAskedV1 = { apps: [], untrusted: false };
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
					asked.untrusted ||= !isTrusted(apps, type.instance, app, list);
				}
			}
		}
	} catch {
		return UNREAD;
	}
	return asked.apps.length > 0 ? asked : (none ?? nobody(instance));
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
const shutTo = (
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
 * on, connected, and trusted by that caller or approved by a person; its command only reads. With `was`, the command an
 * answer came from, also why that answer may not be used: its connection has gone. Nothing in it is waited for, so what
 * follows at once holds.
 */
export function mayAsk(
	{ apps, scope, check }: { apps: AppsRuntime; scope: ScopeRuntime; check: DocumentCheck },
	kit: AskKit,
	ask: AskV1,
	stored: StandingV1,
	was?: ListCommandV1
): ListCommandV1 | Refused {
	const { at, context, types, approved } = ask;
	const { project, app } = stored;
	const [{ instance }] = types;
	const shut = shutTo(scope, kit, ask, project);
	if (shut) return shut;
	const title = titleOf(apps, instance);
	const registered = check.types().types;
	const same = (type: Connected) => {
		const now = registered.get(type.id);
		return (
			now?.instance === instance &&
			JSON.stringify(now.connected) === JSON.stringify(type.connected) &&
			!check.opens(now, at)
		);
	};
	if (!isOn(app, scope.workspaceApps.get(instance), project?.slug) || !types.every(same))
		return turnedOff(title);
	const list = listCommandOf(apps, types[0]);
	if ('code' in list) return list;
	if (isOutsideAgent(context.actor) && !approved && !isTrusted(apps, instance, app, list))
		return {
			code: 'HUMAN_REQUIRED',
			message: `Agents may not ask ${title} by themselves, since it is not trusted`,
			suggestion: 'Ask again with document-sync, and a person is asked first',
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
