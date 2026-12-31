/**
 * @fileoverview What the kernel knows of the shell's commands before their definitions load: the names
 * and their exposure. The boot commands are in `boot-commands.ts`, and the rest in `late/`.
 */

import type { AuthAdapter } from '@lushly-dev/afd-auth';
import type { CommandResult } from '@lushly-dev/afd-core';
import type { AnyZodCommandDefinition, ExposeOptions } from '@lushly-dev/afd-server/define';
import type { DirectCommandRegistry } from '@lushly-dev/afd-server/direct';
import type { AppsRuntime } from './apps-runtime.js';
import type { CopilotParts } from './copilot/deps.js';
import type { InboundCommandsV1 } from './inbound/index.js';
import type { AccessActorV1 } from './scope/access.js';
import type { ScopeRuntime } from './scope/runtime.js';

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
	'scope-boot',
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
	// The record of a file saved for an app's page (phase 5 specification, 9.3): a replay saves none.
	'page-save-settle',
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
 * `KernelParts.inboundCommands()`: the definitions behind the agent interface's commands, split into the shell's, each
 * app's own (native or view) and each mounted instance's (#5633). An internal command is in none.
 */

/** What says whose each command is, and whether its app is open. */
type InboundAppsV1 = Pick<AppsRuntime, 'owners' | 'summaries'>;

/** One outside connection as `connection-list` shows it to the person (#5682). Its wire session id is never here. */
export interface InboundConnectionRowV1 {
	/** Page-local, per-person random handle to join with `ActivityV1.agent.connection` (#6152); meaningless elsewhere. */
	connection: string;
	/** The client's name as its session has it, or `null` for one that gives none. */
	client: string | null;
	/** Which of the person's whose names read alike it is, from 1: the same until it becomes another person's. */
	number: number;
	/** `unset` when its next call is refused until it chooses a project. */
	state: 'workspace' | 'project' | 'unset';
	project: { id: string; slug: string; name: string } | null;
	/** When it connected or last ran a tool, whichever is later, in epoch milliseconds. */
	usedAt: number;
}

/** What the dispatcher decides an outside agent's calls from, which only `late/` has: `inbound/rules.ts` reads it. */
export interface InboundFactsV1 {
	readonly scope: ScopeRuntime;
	readonly auth: AuthAdapter;
	readonly clock?: { now(): number } | undefined;
	readonly apps: InboundAppsV1;
	/** A mounted command as Loam's own agent is shown it (phase 5's 4.5). */
	readonly listed: CopilotParts['listed'];
	/** Line 0's refusal of a person who is signed out or no member (phase 3 specification, 3.3). */
	refused(actor: AccessActorV1): CommandResult<never> | undefined;
	/** Where the dispatcher, which alone holds the connections, puts how `connection-list` reads them. */
	readonly connections: { list?: () => InboundConnectionRowV1[] };
}

/** What `KernelParts` gains for the desktop's inbound dispatcher (10.8). */
export interface InboundParts {
	/** The definitions behind the agent interface's commands; the same object until the command set changes. */
	inboundCommands(): InboundCommandsV1;
}

/**
 * The answer, made again only when the kernel's command-set counter has moved. `read` gives the counter, the current
 * commands, the registries (the agent's says what is exposed to it), the apps (whose owners say whose each is) and
 * `late/`'s parts, once they have loaded.
 */
export function inboundCache(
	read: () => readonly [
		set: number,
		commands: readonly AnyZodCommandDefinition[],
		registries: { agent: Pick<DirectCommandRegistry, 'hasCommand'> },
		apps: InboundAppsV1,
		late?: { inboundFacts(apps: InboundAppsV1): InboundFactsV1 },
	]
): () => InboundCommandsV1 {
	let made: number | undefined;
	let held: InboundCommandsV1;
	return () => {
		const [set, served, registries, apps, late] = read();
		if (made !== set) {
			const commands = {
				shell: [] as AnyZodCommandDefinition[],
				apps: [] as AnyZodCommandDefinition[],
				mounted: [] as AnyZodCommandDefinition[],
				facts: late?.inboundFacts(apps),
			};
			for (const command of served) {
				const { name } = command;
				const owner = apps.owners.get(name);
				// A mounted instance's commands are the ones the journal keeps the answers of.
				if (registries.agent.hasCommand(name) && !INTERNAL_COMMANDS.includes(name))
					commands[owner ? (owner.recorded ? 'mounted' : 'apps') : 'shell'].push(command);
			}
			held = commands;
			made = set;
		}
		return held;
	};
}
