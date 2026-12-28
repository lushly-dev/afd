/**
 * @fileoverview What Loam may have a connected app do with its documents (D271): whether each command that its manifest
 * names is there, runs as Loam needs it to, and is open to who asks. New goes by it for its lines, and `app-list` for the
 * app's place in the rail (D272), so an app without a line keeps its icon. In a chunk of its own, which the apps share.
 */

import { type ConnectedDocumentType, mountToolKey, notPlainWrite } from '@lushly-dev/loam-manifest';
import type { DocumentTypeV1 } from '@lushly-dev/loam-sdk';
import type { AppsRuntime, CommandOwner } from '../apps-runtime.js';
import type { AppSummary } from '../types.js';

/** What of the apps is read here. */
export type OfferingApps = Pick<AppsRuntime, 'commands' | 'mountedManifest' | 'owners'> & {
	summaries(): ReadonlyArray<Pick<AppSummary, 'instance' | 'state' | 'title'>>;
};

/** A connected app's type, and whose it is. */
interface Offered {
	instance: string;
	connected: ConnectedDocumentType;
}

/** Why an app is not asked, or its answer not used. */
export interface Problem {
	code: string;
	message: string;
	suggestion: string;
}

/** The name people know the app of `instance` by, or its id where no app of it is left. */
export const titleOf = (apps: OfferingApps, instance: string): string =>
	apps.summaries().find((app) => app.instance === instance)?.title ?? instance;

/** How `instance` stands, as `app-list` says it. */
export const stateOf = (apps: OfferingApps, instance: string) =>
	apps.summaries().find((each) => each.instance === instance)?.state;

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
	apps: OfferingApps,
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

/** Why an app cannot be asked anything now. */
export const notConnected = (app: string): Problem => ({
	code: 'MOUNT_UNREACHABLE',
	message: `${app} is not connected`,
	suggestion: `Check that ${app} runs, then connect it again with app-instance-refresh`,
});

/** What {@link commandOf} finds, with what the app says of it. */
export function registered(apps: OfferingApps, instance: string, command: string) {
	const found = commandOf(apps, instance, command);
	return found && { ...found, definition: apps.commands.find(({ name }) => name === found.name) };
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
	apps: OfferingApps,
	{ instance, connected }: Offered,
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
	apps: OfferingApps,
	type: Offered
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
