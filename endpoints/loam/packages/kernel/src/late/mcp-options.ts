/**
 * @fileoverview Builds `createMcpHandlerFor` options for Loam's kernel (`mcpOptions`, phase 6 spec 2.3, 3.3, 5.4;
 * phase 5 step 16, 10.1.5): command surface filter and non-gated page-event notification middleware. Also what the
 * desktop's own endpoint keeps from an outside agent (`inboundRules`, 10.8).
 */

import type { CommandMiddleware } from '@lushly-dev/afd-core';
import type { AnyZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { AppsRuntime, CommandOwner } from '../apps-runtime.js';
import { INTERNAL_COMMANDS, type InboundRulesV1 } from '../commands.js';
import type { CopilotParts } from '../copilot/deps.js';
import { PERSON_SESSION } from '../identity/person-session.js';
import { MCP_CONTEXT_FIELDS, SCOPE_FIELD } from '../scope/field.js';
import { sessionActor } from '../scope/middleware.js';
import type { ScopeV1 } from '../scope/records.js';
import { SHELL_COMMAND_NAMES } from '../shell-command-names.js';
import type { KernelEvent, KernelMcpOptions } from '../types.js';
import type { LateCommandDeps } from './index.js';
import { TRUST_COMMAND_NAMES } from './trust-wiring.js';

/**
 * The commands whose record is one page's view state rather than the workspace's (phase 3 specification, 9.5; step 7's
 * re-check): the layout, the appearance, the palette, the view-state records, the overlays and the status and
 * selection values. Not served over MCP by a principal-gated kernel, so no principal reads or builds on another's.
 */
const PAGE_STATE_COMMANDS =
	/^(layout-|appearance-|palette-|view-state-|overlay-|modal-|toast-|popover-|dialog-|prompt-|status-item-|app-selection-)/;

/** The shell's inbox commands (phase 4 specification, 10.2), none served over MCP (its section 13). */
const SHELL_NOTIFICATION_COMMANDS: ReadonlySet<string> = new Set(
	SHELL_COMMAND_NAMES.filter((name) => name.startsWith('notification-'))
);

/** Phase 5 step 16 (10.1.5): shell reads and confirmation lifecycle admitted on the hosted MCP surface. */
const HOSTED_MCP_STEP16_COMMANDS: ReadonlySet<string> = new Set([
	'setting-schema-get',
	'setting-list',
	'setting-get',
	'autonomy-get',
	'autonomy-list',
	'experiment-list',
	'confirmation-get',
	'confirmation-withdraw',
]);

/** The overlays no MCP caller opens (phase 4 specification, 6.1): only a person, an app or the agent interface does. */
const MCP_UNSERVED_OVERLAYS: ReadonlySet<string> = new Set([
	'toast-show',
	'popover-open',
	'dialog-open',
	'modal-open',
	'prompt-open',
	// Nor does an MCP caller close or list one (the review's R2): its `none` path has no overlay of its own.
	'overlay-dismiss',
	'overlay-list',
]);

export function buildMcpOptions(
	deps: LateCommandDeps,
	current: {
		commands: readonly AnyZodCommandDefinition[];
		middleware: readonly CommandMiddleware[];
	},
	listeners: ReadonlySet<(event: KernelEvent) => void>,
	excluded: { human: readonly string[]; owner: readonly string[] },
	reportLate: (cause: unknown) => void
): KernelMcpOptions {
	const { commands, middleware } = current;
	return {
		// A server holds no active scope or person's session (3.3): the commands that move them are not served, nor the
		// human commands only a person runs (3.4: "not served over MCP means left out of `mcpOptions().commands`").
		commands: commands.filter(
			(command) =>
				!INTERNAL_COMMANDS.includes(command.name) &&
				!TRUST_COMMAND_NAMES.includes(command.name) &&
				!PERSON_SESSION.includes(command.name) &&
				!(deps.gated && PAGE_STATE_COMMANDS.test(command.name)) &&
				!excluded.human.includes(command.name) &&
				!excluded.owner.includes(command.name) &&
				// The copilot's, agent packs' and task commands are not served on the MCP surface (9.6; F8 §6.7).
				command.category !== 'copilot' &&
				command.category !== 'pack' &&
				command.category !== 'task' &&
				// Phase 7 section 6: builder mutations are never exposed on MCP; reads stay off HOSTED/DESKTOP_MCP_COMMANDS.
				!(command.category === 'builder' && command.mutation === true) &&
				// Phase 4 serves none of its commands over MCP until phase 5 step 16 (10.1.5), which admits eight
				// read/confirmation commands on a principal-gated hosted server (`deps.gated`).
				(command.category !== 'setting' ||
					(deps.gated === true && HOSTED_MCP_STEP16_COMMANDS.has(command.name))) &&
				// The shell's inbox by name (the reviews' item 9): an app's own command of that category stays served.
				!SHELL_NOTIFICATION_COMMANDS.has(command.name) &&
				(!command.name.startsWith('confirmation-') ||
					(deps.gated === true && HOSTED_MCP_STEP16_COMMANDS.has(command.name))) &&
				!MCP_UNSERVED_OVERLAYS.has(command.name)
		),
		// The server's chain alone (9.5): the page-event middleware reads the adapter's session, which a server's kernel
		// holds none of.
		middleware: deps.gated
			? [...middleware]
			: [
					async (command, _input, context, next) => {
						const trace = context.traceId as string;
						// Before and after: a call that takes the page's actor out of a scope is heard too.
						const before = deps.scope.allows(
							sessionActor(deps.auth, deps.clock),
							(context as { scope?: ScopeV1 }).scope ?? { workspace: deps.scope.workspace.id }
						);
						deps.scope.seen.set(trace, {});
						const result = await next();
						const seen = deps.scope.seen.get(trace);
						deps.scope.seen.delete(trace);
						// Only of a scope the page's actor may enter: of any other, the page has nothing to render.
						if (
							result.success &&
							deps.isMutation(command) &&
							(before ||
								!seen?.scope ||
								deps.scope.allows(sessionActor(deps.auth, deps.clock), seen.scope))
						) {
							const event = {
								command,
								interface: 'agent',
								success: true,
								mutation: true,
								...seen,
							} as const;
							for (const listener of [...listeners]) {
								try {
									listener(event);
								} catch (cause) {
									reportLate(cause);
								}
							}
						}
						return result;
					},
					...middleware,
				],
		contextFields: MCP_CONTEXT_FIELDS,
	};
}

/** The value under `key` of an object, or undefined. */
const under = (value: unknown, key: string): unknown =>
	typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;

/** Whether a mounted command's own description reaches a model, as its server's claim (phase 5's 4.5). */
const vouched = (owner: CommandOwner) => owner.trust !== undefined || owner.labels === 'per-part';

/**
 * `InboundCommandsV1.rules`: what an agent outside Loam is shown of the connected apps, and what it is kept from, on
 * the desktop's endpoint (phase 6's 10.8). `listed` gives a mounted command as the copilot is shown it.
 */
export const inboundRules = (
	{ scope, auth, clock }: Pick<LateCommandDeps, 'scope' | 'auth' | 'clock'>,
	apps: Pick<AppsRuntime, 'owners' | 'summaries'>,
	listed: CopilotParts['listed']
): InboundRulesV1 => ({
	// Never a server's words as if they were Loam's (phase 5's T12): the deployer's for an app nobody vouches for, and
	// for any other its own, said to be. The app's server still checks the input against the whole of its schema.
	shown(mounted) {
		const own = new Map(mounted.map((command) => [command.name, command]));
		return listed(
			mounted.map(({ name, description, jsonSchema }) => ({
				name,
				description,
				inputSchema: jsonSchema,
			}))
		).map(({ name, description, inputSchema, claim }) => ({
			...(own.get(name) as AnyZodCommandDefinition),
			title: undefined,
			description: claim ? `The app ${claim.source} says: ${description}` : description,
			jsonSchema: { ...inputSchema, type: 'object' },
			parameters: [],
		}));
	},
	lists(params) {
		// In `_meta`, or in the `meta` argument of a client that cannot set it. By the scope the agent named, never what
		// the person has open (phase 2's 9.2), which `available` reads. Unchecked: a scope no call would take can only
		// shorten the list, and the call that names it is refused.
		const at =
			under(under(params, '_meta'), SCOPE_FIELD.meta) ??
			under(under(under(params, 'arguments'), 'meta'), SCOPE_FIELD.meta);
		const named = under(at, 'project') as string | undefined;
		// A project the person may not enter lists as one that does not exist.
		const project =
			named === undefined ||
			scope.allows(sessionActor(auth, clock), { workspace: scope.workspace.id, project: named })
				? named
				: '';
		const hidden = new Set(
			apps
				.summaries()
				.filter(
					(app) =>
						app.state === 'refused' ||
						scope.workspaceApps.get(app.instance)?.overrides.enabled === false ||
						(at !== undefined && !scope.opensIn(app.instance, app.scopeLevels, project))
				)
				.map((app) => app.instance)
		);
		return (command) => !hidden.has(apps.owners.get(command)?.instance ?? '');
	},
	claims(tool, answer) {
		if (tool !== 'afd-detail' && tool !== 'afd-discover') return [];
		const text = JSON.stringify(answer);
		const sources = [...apps.owners].flatMap(([name, owner]) =>
			owner.recorded && vouched(owner) && text.includes(`"name":${JSON.stringify(name)}`)
				? [owner.instance]
				: []
		);
		return sources.length > 0 ? [{ mode: 'per-part', sources }] : [];
	},
	// A unit goes to a writer that sees nothing else (phase 5's 7.3), which no agent outside Loam is: its own, or that
	// of the task or confirmed call an answer reads back. Its marker is matched as a key, which text cannot spell once
	// it is JSON, and by value, since `copilot/units.ts` is another chunk's.
	withholds: (command, data) =>
		/[{,]"dev\.loam\/unit":/.test(JSON.stringify(data) ?? '')
			? {
					code: 'UNIT_INVALID',
					message: `'${command}' gives each reply only to a writer inside Loam`,
					suggestion: "Ask the person to have Loam's own agent write these replies",
				}
			: undefined,
});
