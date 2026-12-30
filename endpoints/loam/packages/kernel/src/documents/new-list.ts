/**
 * @fileoverview New (documents specification, 7): `new-list`, and the recents `document-create` keeps when
 * the New menu calls it with `recent: true`, in the `late` chunk. Recents are per person (amended by the
 * coordinator, 2026-11-09): one view-state record per actor, `loam.new.recent~<actor>`, registered on the
 * actor's first use and read before anything writes it, written and read only for the call's own actor, so
 * one person's recents never show to another, signed out among them.
 * What a person may create here: every template of each type whose levels hold the call's level, and each
 * `ui.new` entry whose levels hold it, of an app that can open here. A connected app makes its own documents (D271), in
 * a project: the kinds its type names, shown and not to be chosen while it cannot be reached. `new-list` acts at the
 * call's own scope, which the middleware decides first (`AT_CALL_SCOPE`), so a restricted project answers as a missing
 * one.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import {
	type AnyZodCommandDefinition,
	defineCommandWithSchema,
	success,
	type ZodCommandDefinition,
} from '@lushly-dev/afd-server/define';
import type { ViewStateHandler, ViewStateRegistry } from '@lushly-dev/afd-view-state';
import type { DocumentRecordV1, NewItemV1 } from '@lushly-dev/loam-sdk';
import type { DataAdapter } from '@lushly-dev/local-db';
import type { AppsRuntime } from '../apps-runtime.js';
import { callScope, EMPTY_INPUT_JSON, emptyInput } from '../boot-commands.js';
import { type AccessActorV1, personOf } from '../scope/access.js';
import type { DocumentKit } from '../scope/command-kit.js';
import { canOpen } from '../scope/main-state.js';
import { projectNotFound } from '../scope/middleware.js';
import type { ScopeRuntime } from '../scope/runtime.js';
import { scopeKeyOf } from '../scope/store-id.js';
import { DOCUMENT_TABLE } from '../scope/tables.js';
import type { ConnectedCommands } from './connected-sync.js';
import type { DocumentCheck } from './document-types.js';
import { newTitle } from './new-title.js';

/** The recents records' prefix, each read-only through `view-state-set` (scope and projects specification, 3.4). */
export const NEW_RECENT_ID = 'loam.new.recent';

/**
 * One actor's recents record: the actor's id encoded, so an email's `@` never reads as a project's (3.4).
 * The Mock's id is stable across a reload since step 0b, so the same person finds their own.
 */
export const newRecentId = (actor: string): string =>
	`${NEW_RECENT_ID}~${encodeURIComponent(actor)}`;

/** How many distinct types and templates New keeps first (7). */
export const NEW_RECENT_MAX = 5;

/** One recent: a type and its template. */
type Recent = { type: string; template: string };

export interface NewDeps {
	store: DataAdapter;
	viewState: ViewStateRegistry;
	scope: ScopeRuntime;
	apps(): AppsRuntime;
	check: DocumentCheck;
	connected: DocumentKit<ConnectedCommands>['connected'];
}

export interface NewParts {
	command: ZodCommandDefinition;
	/** `document-create`, which keeps a recent when called with `recent: true`. */
	recording(create: AnyZodCommandDefinition): AnyZodCommandDefinition;
}

export function createNewParts(deps: NewDeps): NewParts {
	const { viewState, scope, check } = deps;
	/** By actor, its recents and the read of its record, which anything that writes it awaits first. */
	const held = new Map<string, { items: Recent[]; read: Promise<void> }>();
	const recentsOf = async (context: CommandContext): Promise<{ items: Recent[] }> => {
		const actor = personOf(context);
		let record = held.get(actor);
		if (!record) {
			const id = newRecentId(actor);
			const made: { items: Recent[]; read: Promise<void> } = { items: [], read: Promise.resolve() };
			// A persisted record of any other shape is ignored, and what is held stays.
			const accept = (value: unknown) => {
				const items = (value as { items?: unknown } | null)?.items;
				if (
					Array.isArray(items) &&
					items.length <= NEW_RECENT_MAX &&
					items.every(
						(item) =>
							typeof item?.type === 'string' &&
							typeof item.template === 'string' &&
							Object.keys(item).length === 2
					)
				)
					made.items = items;
			};
			viewState.register(id, {
				get: () => ({ items: made.items.map((item) => ({ ...item })) }),
				set: accept,
				replace: accept,
			} as unknown as ViewStateHandler);
			made.read = viewState.hydrateOne(id);
			record = made;
			held.set(actor, made);
		}
		await record.read;
		return record;
	};
	const at = (recent: Recent[], type: string, template: string) =>
		recent.findIndex((item) => item.type === type && item.template === template);

	const command = defineCommandWithSchema<typeof emptyInput, { items: NewItemV1[] }>({
		name: 'new-list',
		description: "List what New creates at the call's scope, recents first",
		category: 'document',
		mutation: false,
		executionTime: 'instant',
		input: emptyInput,
		jsonSchema: EMPTY_INPUT_JSON,
		async handler(_input, context) {
			const recent = (await recentsOf(context)).items;
			const here = callScope(context);
			const level = here.project === undefined ? 'workspace' : 'project';
			const apps = deps.apps();
			const rows: Array<[NewItemV1, { order: number; instance: string }]> = [];
			const open = [...check.types().types.values()].filter(
				(type) => type.scopeLevels.includes(level) && !check.opens(type, here)
			);
			/** Why a connected app makes none of a type now, or undefined for one that Loam never has it make. */
			let lost: ReadonlyMap<string, string | undefined> = new Map();
			if (here.project !== undefined) {
				if (open.some((type) => type.connected)) {
					const made = await deps.connected(context, ({ madeOf }) => madeOf(scope, apps, open));
					if (made instanceof Map) lost = made;
				}
				// Another window may have closed the project, and what is made there is of it (#6170). Nothing waits after this.
				if (!(await check.allows(context.actor as AccessActorV1, here, context)))
					return projectNotFound();
			}
			for (const type of open) {
				if (!type.connected || lost.has(type.id)) {
					const unavailable = lost.get(type.id);
					for (const { id, title, icon } of type.templates) {
						rows.push([
							{
								kind: 'document',
								type: type.id,
								template: id,
								title,
								icon: icon ?? type.icon,
								recent: at(recent, type.id, id) >= 0,
								...(unavailable ? { unavailable } : {}),
							},
							apps.summaries().find((app) => app.instance === type.instance) as {
								order: number;
								instance: string;
							},
						]);
					}
				}
			}
			for (const app of apps.summaries()) {
				// A connected app declares none, and has no port to ask.
				if (app.kind === 'mounted' || (app.state !== 'ready' && app.state !== 'loading')) continue;
				for (const { title, icon, command, scope_levels } of apps.port(app.instance).manifest.ui
					?.new ?? []) {
					// Only the app's own command, whatever its manifest says, so New never runs another's as the person.
					if (
						apps.owners.get(command)?.instance === app.instance &&
						(scope_levels ?? app.scopeLevels).includes(level) &&
						!canOpen(apps, scope, app.instance, here.project)
					)
						rows.push([{ kind: 'creator', instance: app.instance, command, title, icon }, app]);
				}
			}
			// Recents first, most recent first; then by the rail's order, `order` then the instance, each app's in
			// its manifest's order (phase 2 specification, 7.3). The sort is stable.
			const recency = ([item]: (typeof rows)[number]) =>
				item.kind === 'document' && item.recent
					? at(recent, item.type, item.template)
					: NEW_RECENT_MAX;
			rows.sort(
				(a, b) =>
					recency(a) - recency(b) ||
					a[1].order - b[1].order ||
					(a[1].instance < b[1].instance ? -1 : a[1].instance > b[1].instance ? 1 : 0)
			);
			return success({ items: rows.map(([item]) => item) });
		},
	});

	return {
		command: command as unknown as ZodCommandDefinition,
		recording: (create) => ({
			...create,
			async handler(input: unknown, context: CommandContext) {
				const choice = input as Recent & {
					recent?: boolean;
					title?: string;
					project?: string | null;
				};
				const { type, template, recent: keep, project } = choice;
				const registered = keep ? check.types(context).types.get(type) : undefined;
				const selected =
					template === undefined
						? registered?.templates[0]
						: registered?.templates.find((item) => item.id === template);
				const id = template ?? selected?.id;
				// A connected app's choice belongs to its unanswered press (D271).
				const make = async () => {
					if (!keep || choice.title !== undefined || !selected || registered?.connected)
						return create.handler(input, context);
					const here = callScope(context);
					const at =
						project === undefined
							? here
							: project === null
								? { workspace: here.workspace }
								: { workspace: here.workspace, project: scope.project(project)?.id ?? project };
					const scopeKey = scopeKeyOf(at);
					return check.serial(`new:${scopeKey}:${type}`, async () => {
						if (!(await check.allows(context.actor as AccessActorV1, at, context)))
							return projectNotFound();
						check.order(context)?.checked?.();
						const { data } = await deps.store.list<DocumentRecordV1>(DOCUMENT_TABLE, {
							workspace: at.workspace,
							scopeKey,
							type,
						});
						return create.handler({ ...choice, title: newTitle(selected.title, data) }, context);
					});
				};
				const result = (await make()) as CommandResult<unknown>;
				if (result.success && keep && id !== undefined) {
					const recent = (await recentsOf(context)).items;
					viewState.set(newRecentId(personOf(context)), {
						items: [
							{ type, template: id },
							...recent.filter((_, index) => index !== at(recent, type, id)),
						].slice(0, NEW_RECENT_MAX),
					});
				}
				return result;
			},
		}),
	};
}
