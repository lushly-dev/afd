/**
 * @fileoverview `palette-search`'s `Open <app>` rows, `kind: 'app'` (D272): each app with a page of its own, but the
 * one that is open. It is the way to a page with no place in the rail, and says when its app is not connected. An app
 * that is for projects, or for others than the one that is open, is not to be chosen, and its row says so in the words of
 * a dimmed entry of the rail. In a chunk of its own, which the first search loads.
 */

import type { CommandContext } from '@lushly-dev/afd-core';
import { callScope } from '../boot-commands.js';
import { createPaletteIndex, type PaletteItem } from '../palette-index.js';
import type { AccessActorV1 } from '../scope/access.js';
import { canOpen } from '../scope/main-state.js';
import type { ShellCommandDeps } from './shell-commands.js';

export async function appsToOpen(
	{
		apps: listed,
		scope,
		appTitle,
		check,
	}: Pick<ShellCommandDeps, 'apps' | 'scope' | 'appTitle' | 'check'>,
	context: CommandContext,
	query: string,
	limit: number,
	active: string | null
): Promise<PaletteItem[]> {
	if (query.trim() === '') return [];
	/** Those that Loam holds ready and may have dropped since, which their last list found. */
	const dropped = new Set<string>();
	for (const { instance, kind } of listed().summaries())
		if (kind === 'mounted')
			for (const { code } of (await scope.listNotices?.(instance, context)) ?? [])
				if (code === 'MOUNT_UNREACHABLE') dropped.add(instance);
	const at = callScope(context);
	// `palette-search` is not decided at the call's scope, so a project the caller may not enter, here or by the shared
	// store (#6170), is as none, and says nothing of itself. Asked last, so nothing is waited for after it.
	const open = await check.allows(context.actor as AccessActorV1, at, context);
	const project = open ? at.project : undefined;
	const apps = listed();
	const elsewhere = new Set<string>();
	const rows = apps.summaries().flatMap((app) => {
		const { instance, kind, rail, state } = app;
		// An app of Loam's own kinds with no place in the rail has no page either.
		if (instance === active || !(rail || kind === 'mounted')) return [];
		const refused = canOpen(apps, scope, instance, project)?.error?.code;
		if (refused === 'SCOPE_PROJECT_REQUIRED') elsewhere.add(instance);
		else if (refused) return [];
		const title = appTitle?.(instance) ?? app.title;
		return {
			name: instance,
			title: `Open ${title}`,
			description: refused
				? project === undefined
					? `Choose a project to open ${title}`
					: `${title} is not available in ${scope.projects.get(project)?.name ?? 'this project'}`
				: kind === 'mounted' && (state === 'failed' || dropped.has(instance))
					? 'Not connected'
					: state === 'refused' || state === 'failed'
						? 'Not loaded'
						: 'Its own page',
		};
	});
	return createPaletteIndex(rows, ['name', 'title'])
		.search(query, limit)
		.map((item) => ({
			...item,
			kind: 'app',
			...(elsewhere.has(item.name) ? { disabled: true } : {}),
			// Its title counts as a command's name does, which starts with its app's, so it is not lost under them.
			score: item.score * 1.5,
		}));
}
