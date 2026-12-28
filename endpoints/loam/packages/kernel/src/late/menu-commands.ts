/**
 * @fileoverview `menu-list` and `menu-run` (menus specification, sections 4 and 5; D246 to D249), in the
 * `late-menus` chunk beside `late-editor`. Imports types alone so it parts no shared chunk out of first paint
 * (phase 2 specification, 2.4).
 */

import type { CommandContext, CommandResult, JsonSchema } from '@lushly-dev/afd-core';
import type { AnyZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { ManifestV6 } from '@lushly-dev/loam-manifest';
import type { MenuEntryV1 } from '@lushly-dev/loam-sdk';
import type { AppsRuntime } from '../apps-runtime.js';
import type { DocumentCheck } from '../documents/document-types.js';
import type { DocumentKit } from '../scope/command-kit.js';
import type { ScopeV1 } from '../scope/records.js';
import type { LateCommandDeps } from './types.js';

export interface MenuCommandDeps {
	deps: LateCommandDeps;
	check: DocumentCheck;
	appTitle(instance: string): string;
	isTypeGated(type: string): boolean;
	byAgent(context: CommandContext): boolean;
	isHumanGesture(context: CommandContext): boolean;
	noteAction(trace: string, command: string): void;
	noteReturned(trace: string): void;
}

const MENU_LIST_JSON_SCHEMA: JsonSchema = {
	type: 'object',
	properties: {
		place: { type: 'string', enum: ['document'] },
		document: { type: 'string', minLength: 1, maxLength: 128 },
	},
	required: ['place', 'document'],
	additionalProperties: false,
};

const MENU_RUN_JSON_SCHEMA: JsonSchema = {
	type: 'object',
	properties: {
		place: { type: 'string', enum: ['document'] },
		document: { type: 'string', minLength: 1, maxLength: 128 },
		entry: { type: 'string', minLength: 1, maxLength: 256 },
	},
	required: ['place', 'document', 'entry'],
	additionalProperties: false,
};

export function createMenuCommands(
	options: MenuCommandDeps,
	kit: DocumentKit
): AnyZodCommandDefinition[] {
	const { deps, check, appTitle, isTypeGated, byAgent, isHumanGesture, noteAction, noteReturned } =
		options;
	const { z } = kit;
	const documentId = z.string().check(z.minLength(1), z.maxLength(128));
	const place = z.enum(['document']);

	function manifestOf(instance: string): ManifestV6 | undefined {
		try {
			return deps.apps().port(instance).manifest;
		} catch {
			return undefined;
		}
	}

	/**
	 * Section 4's rules 1 to 8 in order. Uses `'menu-list'` (not a mutation) with `check.find` so rules 1 and 2
	 * (`DOCUMENT_NOT_FOUND`, `SCOPE_MISMATCH`) answer first, and rule 3 returns `[]` for a trashed document or
	 * archived project instead of `DOCUMENT_TRASHED` / `PROJECT_ARCHIVED`.
	 */
	async function entriesFor(
		document: string,
		context: CommandContext
	): Promise<MenuEntryV1[] | CommandResult<never>> {
		const found = await check.find(document, 'menu-list', context);
		if ('success' in found) return found;
		// Rule 3: a trashed target or one in an archived project lists none.
		if (found.status === 'trashed') return [];
		const pid = found.scope.project;
		if (pid !== undefined) {
			const cached = deps.scope.projects.get(pid);
			if (!kit.unarchived(context, cached)) {
				check.order(context, 'record:project')?.read(true);
				return [];
			}
			const stored = await check.project(pid, context);
			if (!kit.unarchived(context, stored)) {
				(context as CommandContext & { replay?: string }).replay = 'recorded';
				return [];
			}
		}
		// Rule 4: the type's instance must be enabled in the call's scope, accepted, discovered, and not gated.
		const registered = check.types(context).types.get(found.type);
		if (!registered || isTypeGated(found.type)) return [];
		kit.passes(context, 'app', registered.instance, true);
		const apps: AppsRuntime = deps.apps();
		const summary = apps.summaries().find((item) => item.instance === registered.instance);
		if (!summary || summary.state !== 'ready') return [];
		const here = (context as CommandContext & { scope?: ScopeV1 }).scope as ScopeV1;
		if (check.opens(registered, here, context) !== undefined) return [];
		const manifest = manifestOf(registered.instance);
		const declaredMenus = manifest?.ui?.menus;
		if (!declaredMenus || declaredMenus.length === 0) return [];

		const commandsByName = new Map(
			(manifest.commands ?? []).map((command) => [command.name, command])
		);
		const agent = byAgent(context);
		const app = appTitle(registered.instance);
		const entries: MenuEntryV1[] = [];

		for (const entry of declaredMenus) {
			if (entry.place !== 'document') continue;
			// Rule 5: listed for its types only, given or defaulted, and only for the type's instance commands.
			if (!registered.instanceCommands.includes(entry.command)) continue;
			if (entry.types !== undefined && !entry.types.includes(found.type)) continue;
			// Rule 6: `when` against the call's scope.
			if (entry.when === 'project' && here.project === undefined) continue;
			if (entry.when === '!project' && here.project !== undefined) continue;
			const cmd = commandsByName.get(entry.command);
			if (!cmd) continue;
			// Rule 7: honour effective exposure (including `tool_meta.ui.visibility` for agents and `expose.palette` for humans).
			const vis = (cmd.tool_meta?.ui as { visibility?: unknown } | undefined)?.visibility;
			const modelHidden = Array.isArray(vis) && !vis.includes('model');
			if (agent ? cmd.expose?.agent === false || modelHidden : cmd.expose?.palette === false)
				continue;
			const label = entry.label ?? cmd.title;
			if (!label) continue;
			entries.push({
				id: `${registered.instance}:${entry.command}`,
				label,
				command: entry.command,
				instance: registered.instance,
				app,
				input: { document: found.id },
			});
		}
		return entries;
	}

	const listInput = z.strictObject({
		place,
		document: documentId,
	});
	const runInput = z.strictObject({
		place,
		document: documentId,
		entry: z.string().check(z.minLength(1), z.maxLength(256)),
	});

	const menuList = kit.define({
		name: 'menu-list',
		title: 'List document menu entries',
		description:
			"List the entries an app adds to a document's menu in the current scope. Agents cannot run menu-run; call the listed entry's command directly with its input instead.",
		category: 'menu',
		mutation: false,
		executionTime: 'instant',
		input: listInput,
		jsonSchema: MENU_LIST_JSON_SCHEMA,
		handler: async (input, context) => {
			const result = await entriesFor(input.document, context);
			if (!Array.isArray(result)) return result;
			return kit.success({ entries: result });
		},
	});

	const menuRun = kit.define({
		name: 'menu-run',
		title: 'Run a document menu entry',
		description: "Run one of the entries listed in a document's menu as the person.",
		category: 'menu',
		mutation: true,
		executionTime: 'fast',
		input: runInput,
		jsonSchema: MENU_RUN_JSON_SCHEMA,
		handler: async (input, context) => {
			if (!isHumanGesture(context)) {
				return kit.kernelFailure(
					'HUMAN_REQUIRED',
					'Only a person may run a menu entry',
					"Read the document's entries with menu-list and call the listed command directly"
				);
			}
			const listed = await entriesFor(input.document, context);
			if (!Array.isArray(listed)) return listed;
			const chosen = listed.find((entry) => entry.id === input.entry);
			if (!chosen) {
				return kit.kernelFailure(
					'MENU_ENTRY_UNAVAILABLE',
					`The menu entry '${input.entry}' is not available for this document now`,
					'Open the menu again'
				);
			}
			const here = (context as CommandContext & { scope?: ScopeV1 }).scope as ScopeV1;
			if (context.traceId !== undefined) noteAction(context.traceId, chosen.command);
			const ticket = (context as unknown as Record<symbol, unknown>)[deps.queued];
			const result = await deps.run('palette', chosen.command, chosen.input, {}, {
				...(ticket ? { [deps.queued]: ticket } : {}),
				parent: context.traceId ?? '',
				scope: here,
				...(context.actor ? { actor: context.actor } : {}),
			} as Parameters<LateCommandDeps['run']>[4]);
			if (!result.success) {
				if (context.traceId !== undefined) noteReturned(context.traceId);
				return result as CommandResult<never>;
			}
			return kit.success({
				command: chosen.command,
				...(result.data !== undefined ? { data: structuredClone(result.data) } : {}),
			});
		},
	});

	return [menuList, menuRun] as unknown as AnyZodCommandDefinition[];
}
