/**
 * @fileoverview The commands boot calls, the only ones in first paint (phase 2 specification, 2.2 and
 * 2.3): `appearance-get`, `layout-get`, `auth-session-get`, `app-list`, `scope-get`, `section-get` and the internal `scope-boot`. Every other shell command is
 * in `late/`. Each schema's JSON Schema is written beside it, so nothing converts one at run time, and
 * `late/literals.test.ts` holds the two equal.
 */

import type { AuthAdapter } from '@lushly-dev/afd-auth';
import { createAuthSessionGetCommand } from '@lushly-dev/afd-auth/commands';
import type { CommandResult } from '@lushly-dev/afd-core';
import {
	defineCommandWithSchema,
	type JsonSchema,
	success,
	type ZodCommandDefinition,
} from '@lushly-dev/afd-server/define';
import type { ViewStateRegistry } from '@lushly-dev/afd-view-state';
import * as z from 'zod/mini';
import { type AppearanceStateV0, type AppearanceV0, resolveTheme } from './appearance.js';
import type { AppsRuntime } from './apps-runtime.js';
import type { KernelFieldContext } from './context-fields.js';
import type { LayoutStateV0 } from './layout.js';
import type { ProjectV1, ScopeV1 } from './scope/records.js';
import type { ScopeRuntime } from './scope/runtime.js';
import { APPS_VIEW_STATE_ID, SCOPE_VIEW_STATE_ID, type ShellState } from './shell-state.js';
import type { AppSummary, KernelEnvironment } from './types.js';

export const emptyInput = z.strictObject({});

export const EMPTY_INPUT_JSON: JsonSchema = {
	type: 'object',
	properties: {},
	additionalProperties: false,
};

export function withResolved(
	state: AppearanceStateV0,
	environment: KernelEnvironment
): AppearanceV0 {
	return { ...state, resolved: resolveTheme(state.theme, environment) };
}

export interface BootCommandDeps {
	state: ShellState;
	environment: KernelEnvironment;
	auth: AuthAdapter;
	apps(): AppsRuntime;
	/** `app-list`'s rows, read against the active scope and the workspace's overrides. */
	summaries(): AppSummary[];
	scope: ScopeRuntime;
}

/** Whether the app `instance` takes a project, so its layout is kept per project (7.6). */
export const takesProject =
	(apps: () => AppsRuntime) =>
	(instance: string): boolean =>
		apps()
			.summaries()
			.some((app) => app.instance === instance && app.scopeLevels.includes('project'));

/** The call's effective scope, which the scope middleware sets on every call. */
export const callScope = (context: unknown): ScopeV1 =>
	(context as KernelFieldContext).scope as ScopeV1;

export function createBootCommands(deps: BootCommandDeps): ZodCommandDefinition[] {
	const { state, environment, apps, scope } = deps;

	const layoutGet = defineCommandWithSchema<typeof emptyInput, LayoutStateV0>({
		name: 'layout-get',
		description: 'Get the shell layout: which parts are open and their sizes',
		category: 'layout',
		mutation: false,
		executionTime: 'instant',
		input: emptyInput,
		jsonSchema: EMPTY_INPUT_JSON,
		async handler(_input, context) {
			// The call's scope's record, not the active scope's, so a replay finds the same one (3.4).
			const id = await state.scopedLayoutId(callScope(context).project, takesProject(apps));
			return success(state.layoutOf(id) as LayoutStateV0);
		},
	});

	const appearanceGet = defineCommandWithSchema<typeof emptyInput, AppearanceV0>({
		name: 'appearance-get',
		description: 'Get the theme and density, and what the system theme resolves to',
		category: 'appearance',
		mutation: false,
		executionTime: 'instant',
		input: emptyInput,
		jsonSchema: EMPTY_INPUT_JSON,
		async handler() {
			return success(withResolved(state.appearance(), environment));
		},
	});

	const appList = defineCommandWithSchema<
		typeof emptyInput,
		{ active: string | null; apps: AppSummary[] }
	>({
		name: 'app-list',
		description: 'List the deployed apps, their state and the active one',
		category: 'app',
		mutation: false,
		executionTime: 'instant',
		input: emptyInput,
		jsonSchema: EMPTY_INPUT_JSON,
		async handler() {
			return success({ active: state.activeApp(), apps: deps.summaries() });
		},
	});

	const scopeGet = defineCommandWithSchema<
		typeof emptyInput,
		{
			scope: ScopeV1;
			workspace?: { id: string; name: string };
			project?: ProjectV1 | null;
			pending?: boolean;
		}
	>({
		name: 'scope-get',
		description: "Get the call's scope",
		category: 'scope',
		mutation: false,
		executionTime: 'instant',
		input: emptyInput,
		jsonSchema: EMPTY_INPUT_JSON,
		async handler(_input, context) {
			const current = callScope(context);
			// Through a port, the scope alone: no app reads a project's record or its members (4.3).
			if ((context as KernelFieldContext).caller !== undefined) return success({ scope: current });
			// A project's record only where the actor may enter it, as every named project (3.4). `pending`:
			// a saved project the actor cannot enter can differ from the fallback. No switch is owed (6.3).
			return success({
				scope: current,
				workspace: scope.workspace,
				project: scope.allows(context.actor, current)
					? (scope.projects.get(current.project as string) ?? null)
					: null,
				pending: (scope.active().project ?? null) !== state.scopeProject(),
			});
		},
	});

	const sectionGet = defineCommandWithSchema<
		typeof emptyInput,
		{ section: string | null; path: string; active: string | null }
	>({
		name: 'section-get',
		description: "Get main's section",
		category: 'section',
		mutation: false,
		executionTime: 'instant',
		input: emptyInput,
		jsonSchema: EMPTY_INPUT_JSON,
		async handler() {
			// What the URL shows (6.3), in one read the chrome need not journal.
			const { section, path, active } = state.main();
			return success({ section, path, active });
		},
	});

	return [
		layoutGet,
		appearanceGet,
		createAuthSessionGetCommand(deps.auth),
		appList,
		scopeGet,
		sectionGet,
	] as unknown as ZodCommandDefinition[];
}

/**
 * A reload starts with no selections or overlays. The manifest check for the saved app runs
 * later, in app-settle. The target comes from the entry's scope, never a URL during replay.
 */
export function createScopeBoot(
	state: ShellState,
	scope: ScopeRuntime,
	viewState: ViewStateRegistry,
	replaying = false
) {
	function apply(to: ScopeV1) {
		scope.bootSwitch = true;
		scope.setActive(to);
		viewState.set(SCOPE_VIEW_STATE_ID, { project: to.project ?? null });
		if (state.main().path) viewState.set(APPS_VIEW_STATE_ID, { path: '' });
	}
	const command = defineCommandWithSchema({
		name: 'scope-boot',
		description: 'Enter the scope chosen at reload',
		category: 'scope',
		mutation: true,
		executionTime: 'instant',
		input: emptyInput,
		jsonSchema: EMPTY_INPUT_JSON,
		async handler(_input, context) {
			const to = callScope(context);
			const previous = state.scopeProject();
			// Live, wait for the sink to accept the entry before scheduling a store write.
			if (replaying) apply(to);
			return success({ previous, scope: to });
		},
	});
	async function record(slug: string | null, run: (name: string) => Promise<CommandResult>) {
		const to = scope.active();
		const previous = state.scopeProject();
		// A refused slug can also land at workspace level. Only explicit null chooses it.
		if ((slug !== null && !to.project) || (to.project ?? null) === previous) return;
		const result = await run(command.name);
		if (!result.success || result.metadata?.['dev.loam/seq'] === undefined)
			throw new Error('Could not journal the initial scope');
		apply(to);
		if ((await viewState.flush()).failed.length)
			throw new Error('Could not save the initial scope');
		const { workspace } = to;
		const from = previous ? { workspace, project: previous } : { workspace };
		return { scopeChanged: { from, to } };
	}
	return { command, record };
}
