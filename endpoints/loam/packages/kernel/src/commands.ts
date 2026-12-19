/**
 * @fileoverview What the kernel knows of the shell's commands before their definitions load: the names
 * and their exposure. The boot commands are in `boot-commands.ts`, and the rest in `late/`.
 */

import type { AnyZodCommandDefinition, ExposeOptions } from '@lushly-dev/afd-server/define';
import type { DirectCommandRegistry } from '@lushly-dev/afd-server/direct';
import type { CommandOwner } from './apps-runtime.js';
import type { InboundCommandsV1 } from './inbound/index.js';

/**
 * Every shell command's exposure in phase 0 and 1: no CLI or MCP surface until phase 6. Never `apps`:
 * an app reaches a shell command only through its port's own list (phase 1 specification, 5.3).
 */
export const SHELL_EXPOSE: Readonly<Required<ExposeOptions>> = Object.freeze({
	palette: true,
	agent: true,
	mcp: false,
	cli: false,
	apps: false,
});

/**
 * Boot's own journaled work (phase 2 specification, 2.2): `run` answers `COMMAND_NOT_FOUND` for these
 * names unless it is given the kernel's `BOOT_FIELDS`, so no person, app or agent reaches them, and
 * `mcpOptions()` leaves them out. `app-settle` follows the apply (F3); `document-trash-expire` is the
 * documents specification's (step 9). `session-settle` is the kernel's change of person (phase 3
 * specification, 4.4): never queued, so it runs before any call it must come before; `membership-settle` and
 * `agent-member-settle` are the kernel's journaled reads of a sponsor and their agent members' suspension (4.4, 8.3).
 * Each is a mutation, which a kernel event of boot's own work reports.
 */
export const BOOT_ONLY: readonly string[] = Object.freeze([
	'workspace-deployment-apply',
	'app-settle',
	'document-trash-expire',
	'session-settle',
	'membership-settle',
	'agent-member-settle',
	// The kernel's record of how a copilot turn ended (phase 5 specification, 3.4).
	'copilot-turn-settle',
	// The kernel's durable run record lifecycle (phase 5 specification, 9.8).
	'run-settle',
	// The autonomy rows a manifest's apply orphaned, flagged (phase 4 specification, 4.2).
	'autonomy-settle',
	// The enablements of experiments a manifest's apply removed, deleted, and changed ones told (phase 4's 5.1).
	'experiment-settle',
	// The shell's own prompts in the slot, journaled before the person answers them, so a replay opens them again (7.2).
	'prompt-settle',
	// Each app's stored bytes counted afresh (phase 4 specification, section 11).
	'store-usage-settle',
	// The browser's copy of the hosted server's trust records, replaced from its snapshot (phase 6 specification, 6.3).
	'trust-record-settle',
	// The owners' notice of an app's first refusal by a limit in an hour (phase 4 specification, section 11).
	'limit-notice-push',
	// Mail step F8c (tasks/spec.md, 6.5): first finished or unreadable state of a mounted MCP Task.
	'task-settle',
]);

/**
 * The commands `listCommands` never reports: each only answers a refusal the app port runs through
 * the journal (phase 1 specification, 5.3; phase 2 specification, 3.6), and the boot-only commands.
 */
export const INTERNAL_COMMANDS: readonly string[] = Object.freeze([
	'app-call-refuse',
	'app-modal-refuse',
	'app-nested-refuse',
	'app-scope-refuse',
	'app-embed-refuse',
	// A call over one of the limits the port enforces (phase 4 specification, section 11).
	'app-limit-refuse',
	// The copilot's agent port refusing a message (phase 5 specification, 3.2).
	'copilot-port-refuse',
	// The shell's strip under the title bar (phase 4 specification, 6.1): the kernel's own, never listed.
	'overlay-global-set',
	// Phase 7's 13.2: the automations' internal operations, which only the hosted server registers.
	'app-event-append',
	'automation-claim',
	'automation-settle',
	'automation-run-list',
	...BOOT_ONLY,
]);

/** Most results `palette-search` returns, and its default. */
export const PALETTE_SEARCH_LIMIT = { max: 50, default: 20 } as const;

// ─── The desktop's inbound dispatcher (phase 6 specification, 10.8) ─────────────

/*
 * `KernelParts.inboundCommands()`: the definitions behind the agent interface's commands, split into the shell's and
 * each app's own (native or view). A mounted instance's command is in neither, since an agent reaches it at the
 * instance, nor is an internal command.
 */

/** What `KernelParts` gains for the desktop's inbound dispatcher (10.8). */
export interface InboundParts {
	/** The definitions behind the agent interface's commands; the same object until the command set changes. */
	inboundCommands(): InboundCommandsV1;
}

/**
 * The answer, made again only when the kernel's command-set counter has moved. `read` gives the counter, the current
 * commands, the registries (the agent's says what is exposed to it) and the apps (whose owners say whose each is).
 */
export function inboundCache(
	read: () => readonly [
		set: number,
		commands: readonly AnyZodCommandDefinition[],
		registries: { agent: Pick<DirectCommandRegistry, 'hasCommand'> },
		apps: { owners: ReadonlyMap<string, CommandOwner> },
	]
): () => InboundCommandsV1 {
	let held: { set: number; commands: InboundCommandsV1 } | undefined;
	return () => {
		const [set, commands, registries, apps] = read();
		if (held?.set !== set) {
			const served = commands.filter(
				(command) =>
					registries.agent.hasCommand(command.name) && !INTERNAL_COMMANDS.includes(command.name)
			);
			held = {
				set,
				commands: {
					shell: served.filter((command) => apps.owners.get(command.name) === undefined),
					apps: served.filter((command) => {
						const found = apps.owners.get(command.name);
						return found !== undefined && found.recorded !== true;
					}),
				},
			};
		}
		return held.commands;
	};
}
