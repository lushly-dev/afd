/**
 * @fileoverview The kernel's scope state, in first paint (phase 2 specification, 3 and 4): the
 * workspace, the active scope in memory, the project and workspace-app caches, and what a call's event
 * learns of its scope.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { DataAdapter } from '@lushly-dev/local-db';
import type { MountedUiSlotV1 } from '../types.js';
import { type AccessActorV1, decideAccess, type MembershipV1 } from './access.js';
import { createRecordCache, type RecordCache } from './cache.js';
import { NO_MEMBERS, type PrincipalLookup } from './principal.js';
import type { ClosedProjectsV1 } from './project-closed.js';
import {
	type AgentMemberV1,
	PROJECT_TABLE,
	type ProjectV1,
	type ScopeChangeV2,
	type ScopeV1,
	WORKSPACE_APP_TABLE,
	type WorkspaceAppV1,
} from './records.js';

/**
 * On a call's context, set by `run`: `'run'` for every call made through it, `'active'` when its scope
 * also defaulted to the active scope. A server's call has neither, so its actor never moves a person's
 * scope, and only a call that asked for the active scope follows it when an actor change leaves it (3.4).
 */
export const CALL_MARK = Symbol();

/**
 * On a call of a preview's own command (`copy: 'preview'`): it is never asked about or suggested, since what a person
 * confirms later runs by its name, which the installed copy has too (phase 7 specification, 5.5).
 */
export const PREVIEW_MARK: unique symbol = Symbol('dev.loam/preview');

/**
 * The marks of one call. A server's holds no active scope, so it has no `CALL_MARK` and never moves one (phase 2's 3.3);
 * a preview's says so (phase 7's 5.5).
 */
export const callMarks = (server: boolean, asked: unknown, preview: unknown) => ({
	[CALL_MARK]: server ? undefined : asked ? 'run' : 'active',
	...(preview ? { [PREVIEW_MARK]: true } : {}),
});

/**
 * A queued call's ticket, or one of a `personCall`: the person signed in when it was queued or made, and the `auth-*` call queued ahead of it on
 * its interface that had not ended then, whose `left`, the person it left signed in, `late/` sets when it ends.
 */
export interface QueuedTicket {
	person: string | undefined;
	behind?: QueuedTicket;
	left?: string | undefined;
	/**
	 * Let the calls queued behind this one go on while it waits on a person's answer in the slot (phase 4's 7.2): the
	 * answer, and the chrome's reads that draw the question, come after it.
	 */
	release?: () => void;
}

/** What a call's event carries of its scope, kept by trace ID as `seqs` is (11.1). */
export interface ScopeSeen {
	scope?: ScopeV1;
	/** The app a finished task is of, whose own call this is not (`task-settle`). */
	instance?: string;
	scopeChanged?: ScopeChangeV2;
	mainChanged?: 'push' | 'replace';
	/** `shell-open`'s mounted-ui slot changed: its view, or `null` (phase 5 specification, 9.3). */
	mountedUi?: MountedUiSlotV1 | null;
	/** The person or membership the kernel decides for changed, by `session-settle` (phase 3 specification, 4.4). */
	actorChanged?: true;
	/** The person signed in changed (not a same-person membership settle; #3834, #3844). */
	personChanged?: true;
	/** The active persona changed, by `persona-set` or `persona-remove` (phase 3 specification, 6.3). */
	personaChanged?: true;
	/** A type's instance command that changed this document succeeded (documents specification, 5.7). */
	document?: string;
	/** The settings sections whose values this call changed, by full id (phase 4 specification, 3.8). */
	settings?: string[];
	/** A confirmation in the inbox was raised, answered or ended by this call, a failed one too (phase 4's 7.2). */
	inbox?: true;
	/** An experiment's state for the person changed, so the shell renders its gates again (phase 4's 5.3). */
	experiments?: true;
}

export interface ScopeRuntime {
	readonly workspace: { readonly id: string; readonly name: string };
	readonly projects: RecordCache<ProjectV1>;
	readonly workspaceApps: RecordCache<WorkspaceAppV1>;
	/**
	 * On a hosted page, the names of the projects closed to `person`, as the server told them with the `projects` held
	 * (#5769): set in the step that lets go of the projects held before, so none is ever here and there.
	 */
	closed?: { person: string | null } & ClosedProjectsV1;
	/**
	 * `SESSION_CHANGED` once the person `call` is for is no longer the one signed in (phase 3 specification, 4.4; #6171).
	 * A command that waited asks it right before it moves main; `applyScopeChange` asks it for a change of scope. Set by
	 * `session-settle`'s chunk, which hears who is signed in, so absent on a kernel with no screen to move.
	 */
	left?(call: CommandContext): CommandResult<never> | undefined;
	/** The active scope: an input to each in-process call, never connection state (D4). */
	active(): ScopeV1;
	setActive(scope: ScopeV1): void;
	/** This page changed scope at boot. Apply the switch's app-level rule when manifests arrive. */
	bootSwitch?: boolean;
	/** A project by `id` or slug. */
	project(ref: string): ProjectV1 | undefined;
	/**
	 * `decideAccess` version 2 (phase 3 specification, 3.3), with the project read from the cache (or the
	 * caller-supplied `project` read from the shared store; `null` means absent from the store, #6170),
	 * the kernel's {@link ScopeRuntime.membership} and an agent member's record from {@link ScopeRuntime.agents}.
	 */
	allows(actor: AccessActorV1, scope: ScopeV1, project?: ProjectV1 | null): boolean;
	/**
	 * Coordinates store-backed project reads with this kernel's own `putProject` writes so `record:project`
	 * journal ordering stays exact across async store boundaries (#6170).
	 */
	readonly projectGate?: {
		read<T>(beforeRead: () => void, run: () => Promise<T>): Promise<T>;
		write<T>(run: () => Promise<T>): Promise<T>;
		/** Read one project of this workspace from `store` inside the gate (#6170). */
		get(store: DataAdapter, id: string, beforeRead?: () => void): Promise<ProjectV1 | undefined>;
		/** Read all projects of this workspace from `store` inside the gate (#6170). */
		list(store: DataAdapter, beforeRead?: () => void): Promise<Map<string, ProjectV1>>;
	};
	/**
	 * The membership a decision for `call` reads (phase 3 specification, 9.5): on a principal-gated kernel, the call's
	 * principal's, found by its actor, else none; in a browser, {@link ScopeRuntime.membership}.
	 */
	membershipOf(call: { actor?: unknown }): MembershipV1;
	/** The agent member a decision for `call` reads (9.5): the principal's connected agent, or the kernel's table's. */
	agentOf(call: { actor?: unknown }): AgentMemberV1 | undefined;
	/**
	 * The membership a browser kernel decides with (phase 3 specification, 3.3 and 7.6): `local` mode's,
	 * where every actor is a member and an owner, unless the host gave stage A the probe's.
	 */
	membership: MembershipV1;
	/**
	 * The `agent-member` table, loaded by `late/` with the late commands: before then no record exists, so an
	 * `agt_` actor is refused (phase 3 specification, 3.3's line 4).
	 */
	agents?: RecordCache<AgentMemberV1>;
	/**
	 * Whether an app can open in a scope with `project`, or none (phase 2 specification, 7.1 and 9.1): with
	 * no project, if its levels hold the workspace; in a project, always, by narrowing, unless the instance
	 * lists `projects` and this one's slug is not among them. The rail's `available`, `app-open`'s refusal and
	 * a switch's keep or leave all read it.
	 */
	opensIn(instance: string, levels: readonly string[], project: string | undefined): boolean;
	/**
	 * The artifact versions installed for the shell's person (phase 7 specification, section 10), which `apps/` loads
	 * with the deployment's apps: set by `late/`'s builder, so `apps` imports none of it. Absent: none.
	 */
	installed?(): Promise<readonly import('../apps-runtime.js').ArtifactInstallSpecV1[]>;
	/**
	 * The trace IDs of calls the kernel's own 256 KiB bound refused (documents specification, 4.4), so
	 * `apps.redact` journals them without their input. Set by `late/` at that check, consumed by the
	 * redaction, and never read from a result, so no app can ask for it. Absent until a refusal.
	 */
	oversized?: Set<string>;
	/**
	 * What `apps.redact` keeps of a connected app's answer to its list command (D263), by the outer call's trace ID and
	 * the command, joined by a space: set by `document-sync` for as long as it waits, so the journal holds what Loam read
	 * of the answer and none of the rest. A document's tab (D270) sets it by `view` and the command, for a call that has
	 * no outer one. Absent until the first.
	 */
	kept?: Map<string, (result: CommandResult) => CommandResult>;
	/**
	 * What was wrong with the list a connected app last gave this person about the call's project (D263), for the app's
	 * detail. Set by the first `document-sync`; absent, nothing was.
	 */
	listNotices?(
		instance: string,
		context: CommandContext
	): Promise<Array<{ code: string; message: string }>>;
	/**
	 * The shell commands an app with these grants may call besides its own (phase 2 specification, 11.2):
	 * set by `late/` when it loads, before any app, so the list is written once, out of `apps` (2.4). Absent,
	 * an app may call none.
	 */
	callable?(
		grants: ReadonlySet<string>,
		base: readonly string[],
		hasCalls?: boolean
	): ReadonlySet<string>;
	/**
	 * A succeeded call's app events (phase 7 specification, 13.2): set by `late/`'s automations before any app loads, so
	 * the store or the hosted server writes them and the executor wakes; `apps` imports none of it. Absent: the apps
	 * runtime writes to its own store on a lane that keeps the stream, and refuses a publish on any other.
	 */
	appendEvents?(
		append: import('../automations/automation-commands.js').AutomationAppendV1
	): Promise<void>;
	/** By trace ID: what the handler and the middleware leave for `run`'s event. */
	readonly seen: Map<string, ScopeSeen>;
	note(traceId: string | undefined, seen: ScopeSeen): void;
}

export function createScopeRuntime(
	workspace: { id: string; name: string },
	membership: MembershipV1,
	/** A principal-gated kernel's lookup (9.5): every decision reads the call's principal, never the kernel's state. */
	principalOf?: PrincipalLookup
): ScopeRuntime {
	let active: ScopeV1 = { workspace: workspace.id };
	const projects = createRecordCache<ProjectV1>(PROJECT_TABLE);
	const workspaceApps = createRecordCache<WorkspaceAppV1>(WORKSPACE_APP_TABLE);
	const seen = new Map<string, ScopeSeen>();
	const project = (ref: string) =>
		projects.get(ref) ?? projects.all().find((candidate) => candidate.slug === ref);
	let projectReads = 0;
	let readsIdle: (() => void) | undefined;
	let projectWrite: Promise<void> | undefined;
	const projectGate = {
		async read<T>(beforeRead: () => void, run: () => Promise<T>): Promise<T> {
			while (projectWrite) await projectWrite;
			projectReads++;
			beforeRead();
			try {
				return await run();
			} finally {
				projectReads--;
				if (projectReads === 0) {
					const wake = readsIdle;
					readsIdle = undefined;
					wake?.();
				}
			}
		},
		async write<T>(run: () => Promise<T>): Promise<T> {
			while (projectWrite) await projectWrite;
			let finish!: () => void;
			projectWrite = new Promise<void>((resolve) => {
				finish = resolve;
			});
			try {
				while (projectReads > 0) {
					await new Promise<void>((resolve) => {
						const prev = readsIdle;
						readsIdle = () => {
							prev?.();
							resolve();
						};
					});
				}
				return await run();
			} finally {
				projectWrite = undefined;
				finish();
			}
		},
		async get(store: DataAdapter, id: string, beforeRead: () => void = () => {}) {
			const held = await projectGate.read(beforeRead, () =>
				store.get<ProjectV1>(PROJECT_TABLE, id)
			);
			return held?.workspace === workspace.id ? held : undefined;
		},
		async list(store: DataAdapter, beforeRead: () => void = () => {}) {
			const { data } = await projectGate.read(beforeRead, () =>
				store.list<ProjectV1>(PROJECT_TABLE, { workspace: workspace.id })
			);
			return new Map(data.filter((p) => p.workspace === workspace.id).map((p) => [p.id, p]));
		},
	};
	const runtime: ScopeRuntime = {
		workspace,
		projects,
		workspaceApps,
		membership,
		projectGate,
		active: () => active,
		setActive(scope) {
			active = scope;
		},
		project,
		membershipOf: (call) =>
			principalOf ? (principalOf(call.actor)?.membership ?? NO_MEMBERS) : runtime.membership,
		agentOf: (call) =>
			principalOf
				? principalOf(call.actor)?.agent
				: // The table holds only `agt_` ids, and `decideAccess` reads the record only for one.
					runtime.agents?.get((call.actor as { id?: string } | undefined)?.id as string),
		allows: (actor, scope, project) =>
			decideAccess({
				actor,
				scope,
				project:
					scope.project === undefined
						? undefined
						: project === undefined
							? projects.get(scope.project)
							: (project ?? undefined),
				membership: runtime.membershipOf({ actor }),
				agent: runtime.agentOf({ actor }),
			}).allowed,
		opensIn(instance, levels, inProject) {
			if (inProject === undefined) return levels.includes('workspace');
			const listed = workspaceApps.get(instance)?.projects;
			return !listed || listed.includes(projects.get(inProject)?.slug as string);
		},
		seen,
		// Only for a call `run` made, which deletes its entry: a server's call leaves nothing behind.
		note(traceId, extra) {
			const held = seen.get(traceId as string);
			if (held) Object.assign(held, extra);
		},
	};
	return runtime;
}
