/**
 * @fileoverview Builds `createMcpHandlerFor` options for Loam's kernel (`mcpOptions`, phase 6 spec 2.3, 3.3, 5.4;
 * phase 5 step 16, 10.1.5): command surface filter and non-gated page-event notification middleware. Also
 * what the desktop's own endpoint decides an outside agent's calls from (`inboundFacts`, 10.8).
 */

import type { CommandContext, CommandMiddleware, CommandResult } from '@lushly-dev/afd-core';
import {
	type AnyZodCommandDefinition,
	defineCommandWithSchema,
	success,
	type ZodCommandDefinition,
} from '@lushly-dev/afd-server/define';
import { EMPTY_INPUT_JSON, emptyInput } from '../boot-commands.js';
import {
	INTERNAL_COMMANDS,
	type InboundConnectionRowV1,
	type InboundFactsV1,
} from '../commands.js';
import type { CopilotParts } from '../copilot/deps.js';
import { lineZero } from '../identity/auth-gate.js';
import { PERSON_SESSION } from '../identity/person-session.js';
import { MCP_CONTEXT_FIELDS } from '../scope/field.js';
import { sessionActor } from '../scope/middleware.js';
import { selecting } from '../scope/passed-checks.js';
import type { ScopeV1 } from '../scope/records.js';
import { SHELL_COMMAND_NAMES } from '../shell-command-names.js';
import type { KernelEvent, KernelMcpOptions } from '../types.js';
import type { LateCommandDeps } from './index.js';
import { TRUST_COMMAND_NAMES } from './trust-wiring.js';

// Only a project check can supply a recorded MCP refusal (#6304). A handler's
// unrelated error must still be compared when the journal is replayed.
export const mcpRefusal = (result: Readonly<CommandResult>): boolean =>
	result.success === false &&
	['PROJECT_NOT_FOUND', 'DOCUMENT_NOT_FOUND', 'PROJECT_ARCHIVED'].includes(
		result.error?.code ?? ''
	);

// The kernel selects these at journal time. Only scope is declared to clients.
export function mcpJournalFields(
	call: Readonly<CommandContext>,
	result: Readonly<CommandResult>
): readonly string[] {
	selecting(call);
	if (call.interface !== 'mcp' || call.confirmation !== undefined) return [];
	if (mcpRefusal(result) && call.replay === 'recorded') return ['replay'];
	if (result.error?.code === 'PROJECT_NOT_FOUND' && call.autonomy === undefined) return [];
	return call.passed ? ['passed', 'autonomy'] : [];
}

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
				// The copilot's, agent packs', task and menu commands are not served on the MCP surface (9.6; F8 §6.7; D248).
				command.category !== 'copilot' &&
				command.category !== 'pack' &&
				command.category !== 'task' &&
				command.category !== 'menu' &&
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

/**
 * `connection-list`, the person's alone (`HUMAN_COMMANDS`), over what the desktop's dispatcher puts in `connections`: with
 * no dispatcher, as in a browser, there are none (phase 6's 10.8, #5682).
 */
export const connectionList = (connections: InboundFactsV1['connections']) =>
	defineCommandWithSchema<typeof emptyInput, { connections: InboundConnectionRowV1[] }>({
		name: 'connection-list',
		title: 'Show where outside agents work',
		description:
			'List the agents outside Loam that connected or called since the page opened, and the project each works in',
		category: 'connection',
		mutation: false,
		executionTime: 'instant',
		input: emptyInput,
		jsonSchema: EMPTY_INPUT_JSON,
		handler: async () => success({ connections: connections.list?.() ?? [] }),
	}) as unknown as ZodCommandDefinition;

/** Phase 7's 10.6: a revoked or stale install stays callable by name, and leaves the lists with refused apps. */
export const hiddenApps = (
	apps: ReadonlyArray<{ instance: string; available: boolean; state: string }>
): Set<string> =>
	new Set(
		apps.filter((app) => !app.available || app.state === 'refused').map((app) => app.instance)
	);

/** `InboundCommandsV1.facts`, which `inbound/rules.ts` reads. `listed` gives a mounted command as the copilot is shown it. */
export const inboundFacts = (
	{ scope, auth, clock }: Pick<LateCommandDeps, 'scope' | 'auth' | 'clock'>,
	apps: InboundFactsV1['apps'],
	listed: CopilotParts['listed'],
	connections: InboundFactsV1['connections']
): InboundFactsV1 => ({
	scope,
	auth,
	clock,
	apps,
	listed,
	connections,
	refused: (actor) => lineZero(scope, { actor }, 'project-get'),
});
