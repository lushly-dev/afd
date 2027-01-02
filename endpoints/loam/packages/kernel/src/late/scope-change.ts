/**
 * @fileoverview The one function that changes the active scope, and the resource check (phase 2
 * specification, 3.4, 3.5 and 4.3; D72). In the late chunk: until it loads, no `auth-*` command can have
 * run, so stage A needs no copy.
 */

import type { AuthAdapter } from '@lushly-dev/afd-auth';
import type { Actor, CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { ViewStateRegistry } from '@lushly-dev/afd-view-state';
import type { DataAdapter } from '@lushly-dev/local-db';
import type { AppStoreRecord } from '../apps/store.js';
import type { AppsRuntime } from '../apps-runtime.js';
import { BOOT_ONLY, INTERNAL_COMMANDS } from '../commands.js';
import type { KernelFieldContext } from '../context-fields.js';
import { type DocumentCheck, sameScope } from '../documents/document-types.js';
import { kernelFailure } from '../errors.js';
import { gatedByLineZero, lineZero } from '../identity/auth-gate.js';
import type { SessionSettle } from '../identity/session-settle.js';
import { RECORDED_ANSWER, RECORDED_AUTONOMY, type StoreOrderV1 } from '../journal-order.js';
import { byAgent } from '../journal-redact.js';
import type { OverlayStore } from '../overlays/store.js';
import { shellModalOpen } from '../overlays/store.js';
import { noteChecked, noteNoAccess, noteRefused } from '../record-order.js';
import {
	type AccessActorV1,
	AGENT_MEMBER_PREFIX,
	inWorkspace as isMemberOf,
	personOf,
} from '../scope/access.js';
import {
	archivedRefusal,
	canOpen,
	disabledRefusal,
	elsewhereRefusal,
	mismatchRefusal,
	setMain,
	setScopeProject,
} from '../scope/main-state.js';
import { type LateScope, projectNotFound, sessionActor } from '../scope/middleware.js';
import { madeFor, passes, startChecks, unarchived, uses, wasOpen } from '../scope/passed-checks.js';
import type { PersonalStore } from '../scope/personal.js';
import type { ProjectV1, ScopeChangeV2, ScopeV1 } from '../scope/records.js';
import { CALL_MARK, type ScopeRuntime } from '../scope/runtime.js';
import { rowProject, storeRecordId } from '../scope/store-id.js';
import type { ShellState } from '../shell-state.js';

export const REPLAY_PRIOR_PERSON = Symbol.for('dev.loam/replay-prior-person');

/**
 * Set by `replayKernel` alone on a chained document mutation that waited behind another write while its project closed
 * (#6164 case 4): lets Line 2 fall through to `resources()` (`find()`) so the replay returns `DOCUMENT_NOT_FOUND`
 * instead of `PROJECT_NOT_FOUND`, and NEVER invokes `next()`.
 */
export const REPLAY_CHECK_DOCUMENT_REFUSAL = Symbol.for('dev.loam/replay-check-document-refusal');

export interface LateScopeDeps {
	scope: ScopeRuntime;
	viewState: ViewStateRegistry;
	state: ShellState;
	overlays: OverlayStore;
	store: DataAdapter;
	apps(): AppsRuntime;
	auth: AuthAdapter;
	isMutation(name: string): boolean;
	/** A `provider` deployment's view-state store (phase 3 specification, 4.5). */
	personal?: PersonalStore | undefined;
	/** The documents specification's check, for a type's instance commands (4.2 and 4.4). */
	documents?: DocumentCheck;
	/** After every call: the editor owner it may have moved gives up its overlays (documents specification, 5.4). */
	settle?(name: string, call: CommandContext): Promise<void> | undefined;
	/** The kernel's hearing of the adapter, built after this, which needs `applyScopeChange` (phase 3 specification, 4.4). */
	session?(): SessionSettle | undefined;
	/**
	 * Top-level work before a command's handler, after line 0 (phase 3 specification, 4.4): the sponsor's journaled
	 * membership read before `agent-member-add` and `-update`. A refusal is the call's.
	 */
	prepare?(
		name: string,
		input: unknown,
		call: CommandContext
	): Promise<CommandResult<never> | undefined>;
	/**
	 * The shell commands whose whole effect is at the provider (phase 3 specification, 3.4): recorded, so a replay
	 * answers each from its entry, and one it does not hold stops as `REPLAY_NOT_RECORDED`.
	 */
	recorded?: readonly string[];
	/**
	 * A call recorded by what it names, not by its command alone (3.4, phase 5 10.1.7): `agent-member-remove` of a
	 * connected agent or input-dependent hosted writes/copilot calls. Decided on the kernel's table and call context,
	 * never the entry.
	 */
	recordedCall?(name: string, input: unknown, context?: CommandContext): boolean;
	/** The kernel's clock, which a session's expiry is read on (phase 3 specification, 4.4). */
	clock?: { now(): number } | undefined;
	/** The symbol the server kernel marks its own calls under, which line 0 lets through (9.5). */
	own?: symbol;
	/** What project reads tell the journal's order (#2117, #2782). */
	recordOrder?(traceId: string, resource: string): StoreOrderV1;
	/**
	 * What only a replay sets (10): its recorded actor by trace ID, undefined when the journal has no such
	 * entry, and `replaying`.
	 */
	internals?: {
		actorOf?(traceId: string | undefined): { actor?: Actor } | undefined;
		replaying?: boolean;
		hostedReplay?: boolean;
		/** A replay's: its Mock set to the person a `session-settle` entry records (phase 3 specification, 4.4). */
		drive?(person: string | null): void;
		/** A replay's, at a reload: its Mock set to the person the page's first settle names (4.4). */
		startPage?(): void;
		/** A replay's: a `shell-open` entry's result, which answers a `mounted-ui` open's `mountedView` (phase 5's 9.3). */
		recordedResult?(traceId: string | undefined): CommandResult | undefined;
	};
}

/**
 * The shell commands that read or write at the call's scope, naming no project (3.4): the documents
 * specification's commands, which check a record on top, and the `app-*` commands that keep a value per
 * project, the status values, the selection; and phase 4's `setting-*`, whose project is the call's scope's alone
 * (its 3.9), and `notification-*`, whose notice keeps the call's scope and whose reads are filtered by it (10.1); and
 * phase 7's `app-usage-get`, whose rows are the call's scope's (D218), so a project the person left shows none.
 * `layout-*` is first paint's own. Boot's own work is not one.
 */
const AT_CALL_SCOPE =
	/^(document-|editor-|menu-|new-list$|app-get$|app-selection-|app-usage-get$|status-item-set$|setting-|notification-)/;

/**
 * Shell commands that read one project named in `input.project` (#2782): line 4 decides them at that project's
 * scope rather than the workspace's, so a `workspace: false` agent member can read its own project's record
 * whether called at that project's scope or over MCP with the default workspace scope.
 */
const NAMED_PROJECT_READ = /^project-(summary-|review-)?get$/;

/** Shell commands that read the project main shows, whatever scope they are called at. */
const READS_ACTIVE = /^(app-(open|close)|scope-set)$/;

/**
 * A chained call's document chain (documents specification, Status, deviation 18), for the confirmations gate (phase 4's
 * 7.2): `release` gives it up while the call waits on a person, so the next change to the document, and the answer queued
 * behind it, go on; `again` takes it back, repeats the resource checks (lines 5 and 6) against what the changes in
 * between left, and runs `run` with the stamp after it (step 6's third round, A).
 */
export interface DocumentChain {
	release(): void;
	again(run: () => Promise<CommandResult>): Promise<CommandResult>;
	/** Lines 5 and 6 again, in place, for a run that holds its chain already (step 6's fifth round, 2). */
	check(): Promise<CommandResult | undefined>;
}
const CHAINS = new WeakMap<CommandContext, DocumentChain>();
/** The chain the scope middleware holds for `call`, or undefined for a call it chains to no document. */
export const documentChainOf = (call: CommandContext): DocumentChain | undefined =>
	CHAINS.get(call);

export function createLateScope(deps: LateScopeDeps): LateScope {
	const { scope, state, overlays } = deps;
	/** By trace ID, a running `notification-act`'s passed checks, and those of what runs under it (#5933). */
	const acts = new Map<string, ReturnType<typeof startChecks>>();
	/** The access decision on `at`, or the entry's word for it in a replay (#5933): its mark, or the gate's decision. */
	const enters = (call: CommandContext, at: ScopeV1, decided = false): boolean =>
		passes(call, 'access', at.project, decided || scope.allows(call.actor, at));
	const levelsOf = (instance: string) =>
		deps
			.apps()
			.summaries()
			.find((app) => app.instance === instance)?.scopeLevels ?? ['workspace'];

	/**
	 * An app that leaves main with no command of its own: a project-only app leaving for no project, or a
	 * workspace app leaving for a project, lands in the projects section, the list or the project's home.
	 */
	function land(left: string): void {
		overlays.closeForSwitch(left);
		setMain(deps.viewState, { active: null, section: 'projects', path: '' });
	}

	/** From the persisted record, as stage A reads it, so a replay's reload reads the same (10). */
	function activeRefusal(at = scope.active()): CommandResult<never> | undefined {
		const active = state.activeApp();
		if (active === null) return undefined;
		const recorded = state.scopeProject() ?? undefined;
		// Check the record first, as older app-settle entries did. On a fallback the app must
		// also open at workspace level. The command's context keeps that choice for replay.
		return (
			canOpen(deps.apps(), scope, active, recorded, undefined, scope.bootSwitch) ??
			(recorded && !at.project ? canOpen(deps.apps(), scope, active, undefined) : undefined)
		);
	}

	/**
	 * 4.3's switch rules, atomically: `loam.scope` and `loam.apps` written, selections cleared, a left app's
	 * overlays dismissed, and the change recorded for the call's event. A shell-owned modal refuses it, but
	 * for `actor`, which cancels the modal, since no person chose it.
	 */
	function applyScopeChange(
		to: ScopeV1,
		reason: ScopeChangeV2['reason'],
		context: CommandContext
	): CommandResult<never> | undefined {
		// A server's call (no mark) holds no active scope, so it moves none: `project-archive` over MCP
		// archives, and a person's scope stays where they put it (3.3).
		if (!(context as { [CALL_MARK]?: string })[CALL_MARK]) return undefined;
		// The command may have waited since it was checked: the screen is its own person's to move, no one else's (#6171).
		const gone = reason !== 'actor' && scope.left?.(context);
		if (gone) return gone;
		// A refused saved project leaves the workspace active. The previous id still comes
		// from the record, as it does in journals from before scope-boot (6.3, 10).
		const recorded = state.scopeProject();
		const { workspace } = scope.active();
		const from: ScopeV1 = recorded === null ? { workspace } : { workspace, project: recorded };
		if (sameScope(from, to)) {
			scope.setActive(to);
			return undefined;
		}
		const modal = overlays.modalOpen();
		if (modal && shellModalOpen(overlays)) {
			if (reason !== 'actor') {
				return kernelFailure(
					'OVERLAY_MODAL_BUSY',
					"The shell's modal is open, so the scope cannot change",
					'Close the modal first',
					{ retryable: true }
				);
			}
			overlays.close(modal.overlayId, 'cancel', 'app-switch');
		}
		const active = state.activeApp();
		let left: string | undefined;
		if (active !== null) {
			// Kept where it takes the level and can open (4.3): a workspace-only app leaves for a project, and
			// an instance that does not list the project leaves too (7.1, 9.1).
			const levels = levelsOf(active);
			const kept =
				scope.opensIn(active, levels, to.project) &&
				(to.project === undefined || levels.includes('project'));
			if (!kept) left = active;
		}
		if (left !== undefined) land(left);
		else setMain(deps.viewState, { path: '' });
		deps.apps().clearSelections();
		// An app's question opened in another scope closes, parked dialogs too: its element was bound there (D83).
		overlays.closeOutOfScope(to);
		setScopeProject(deps.viewState, to.project ?? null);
		scope.setActive(to);
		scope.note(context.traceId, {
			scopeChanged: { from, to, ...(left !== undefined ? { left } : {}), reason },
			mainChanged: 'push',
		});
		return undefined;
	}

	/**
	 * Line 5: a key `app.resource_keys` names, absent from this scope, searched for in the instance's table.
	 * Found where the actor may go, it is `SCOPE_MISMATCH` naming the place; found nowhere, or only where
	 * the actor may not go, the call proceeds and reveals nothing. An app and an agent learn no project's name.
	 */
	async function checkResource(
		name: string,
		input: unknown,
		context: CommandContext
	): Promise<CommandResult<never> | undefined> {
		const named = deps.apps().resourceKeyOf(name);
		if (!named) return undefined;
		const key = (input as Record<string, unknown> | null)?.[named.property];
		if (typeof key !== 'string' || !key || key.startsWith('p~')) return undefined;
		const call = context as CommandContext & KernelFieldContext;
		const here = call.scope as ScopeV1;
		const table = `app-${named.instance}`;
		if (await deps.store.get(table, storeRecordId(here, key))) return undefined;
		const { data } = await deps.store.list<AppStoreRecord>(table);
		const { actor } = call;
		const ids = data.filter((row) => row.key === key).map((row) => rowProject(row.id));
		// A project the cache does not hold is nowhere, not the workspace: only an id with no project is.
		const projects = ids
			.map((id) => scope.projects.get(id ?? ''))
			.filter(
				(project): project is ProjectV1 =>
					!!project &&
					project.id !== here.project &&
					scope.allows(actor, { workspace: here.workspace, project: project.id })
			)
			.sort((a, b) => a.createdAt - b.createdAt);
		const inWorkspace =
			!!here.project && levelsOf(named.instance).includes('workspace') && ids.includes(undefined);
		const target = projects[0];
		if (!target && !inWorkspace) return undefined;
		noteRefused(deps, call, 'project');
		if (call.caller !== undefined || byAgent(call)) {
			return elsewhereRefusal(
				key,
				call.caller !== undefined
					? 'It is not in the scope this surface runs in; open it where it is, and run this again.'
					: 'Run this again in its project (see project-list) or in the workspace.'
			);
		}
		// The caller's own project may have been closed to them while the rows were read.
		const own = scope.allows(actor, here)
			? scope.projects.get(here.project ?? '')
			: ({ name: 'this project' } as ProjectV1);
		return mismatchRefusal(key, target, own);
	}

	/**
	 * Line 4 for an `agt_` actor (3.3, 8.3; the review's B1; #2782): an app's command, `scope-get`, and a shell command
	 * acting at the call's scope are decided at that scope; `project-get`, `project-summary-get` and `project-review-get` at the project
	 * `input.project` names; every other shell command at the workspace's. Undefined when it is no agent member or the
	 * command is the kernel's own, or when its person is no member and line 0 refuses the command itself.
	 */
	const lineFour = (call: CommandContext & KernelFieldContext, name: string, input: unknown) => {
		const actor = call.actor as AccessActorV1;
		if (!actor?.id?.startsWith(AGENT_MEMBER_PREFIX) || INTERNAL_COMMANDS.includes(name))
			return undefined;
		// Acting for no member: line 0 refuses a gated command in its own words; a signed-out or member-exempt one, which
		// line 0 lets through, an agent member is refused here (step 6's final check).
		if (!isMemberOf(scope.membershipOf(call), actor)) {
			if (gatedByLineZero(name)) return undefined;
			noteNoAccess(deps, call);
			return projectNotFound();
		}
		const requested = call.scope as ScopeV1;
		if (NAMED_PROJECT_READ.test(name)) {
			const ref = (input as { project?: unknown } | null)?.project;
			const project = typeof ref === 'string' ? scope.project(ref) : undefined;
			const open =
				project && scope.allows(actor, { workspace: requested.workspace, project: project.id });
			if (open) return undefined;
			// Refused by a change that is not in the journal yet, a replay takes the refusal from its entry (#5933). It waits
			// for no change to a project, only for one to the agent itself or to who is a member.
			if (project && wasOpen(scope, call, project.id)) call.replay = 'recorded';
			noteNoAccess(deps, call, true);
			return projectNotFound();
		}
		const at =
			deps.apps().owners.has(name) || AT_CALL_SCOPE.test(name) || name === 'scope-get'
				? requested
				: { workspace: requested.workspace };
		if (enters(call, at)) return undefined;
		noteNoAccess(deps, call);
		return projectNotFound();
	};

	/** The person the last call was for (phase 3 specification, 3.1): an agent's call for them is no change. */
	let lastActor: string | undefined;

	/** Leave the active project when `actor` may not be in it. */
	const leaveIfRefused = (actor: AccessActorV1, context: CommandContext): void => {
		const active = scope.active();
		if (!scope.allows(actor, active)) {
			applyScopeChange({ workspace: active.workspace }, 'actor', context);
		}
	};

	const late: LateScope = {
		applyScopeChange,
		activeRefusal,
		refusedAccess: (call) => noteNoAccess(deps, call),
		onHandler: async (name, _input, context, next) => {
			// A change to a record waits for the entry of a call that it let in (#6164): only where that entry cannot say so
			// itself (`scope/passed-checks.ts`, #5933). MCP keeps its existing handler order. No
			// entry names the agent's own record, the project of a `layout-*` call, or the one a read names.
			const call = context as CommandContext & KernelFieldContext;
			const owner = deps.apps().owners.get(name);
			// First paint's own check let a `layout-*` call into its project, and these others answer with the one main shows.
			const reads = name.startsWith('layout-')
				? call.scope
				: READS_ACTIVE.test(name) && scope.active();
			if (reads) uses(call, reads.project, scope.allows(call.actor, reads));
			// A mounted app's command is answered from its entry, so no change waits on its server.
			if (call.parent === undefined && !owner?.recorded) {
				const hosted = !(call as { [CALL_MARK]?: string })[CALL_MARK];
				const layout = name.startsWith('layout-');
				const named = NAMED_PROJECT_READ.test(name);
				const at = AT_CALL_SCOPE.test(name);
				const inProject = call.scope?.project !== undefined;
				const isAgent = call.actor?.id?.startsWith(AGENT_MEMBER_PREFIX) === true;
				const exempt = isAgent && call.autonomy === undefined && !name.startsWith('agent-member-');
				if (call.interface === 'mcp' && (owner || name.startsWith('document-')))
					noteChecked(deps, call, 'workspace-app');
				if (
					layout
						? inProject
						: named
							? exempt || hosted
							: call.interface === 'mcp' && (at || (owner !== undefined && inProject))
				)
					noteChecked(deps, call, 'project');
				if (isAgent && (layout || (owner ? hosted : exempt || (hosted && (named || at)))))
					noteChecked(deps, call, 'agent');
			}
			return next();
		},
		settleActive(at) {
			const left = state.activeApp();
			const refused = activeRefusal(at);
			if (left !== null && refused) {
				land(left);
				return { left, code: refused.error?.code as string };
			}
			// A kept app or section still leaves its project path on a workspace fallback.
			if (state.main().path) setMain(deps.viewState, { path: '' });
			return undefined;
		},
		/**
		 * A session that ends with no command, as an expiry, takes effect at the next call (3.4). That call
		 * asked for the active scope it was made in, so when this leaves it, it runs where it lands, and a
		 * person's `layout-get` keeps working.
		 */
		before(call, name, input) {
			// The journal's actor, whatever the replay's one Mock holds, so a refusal stays one (10); then line 0
			// on that actor, before line 1 (phase 3 specification, 3.3; the step 1 review's I9).
			const recorded = deps.internals?.actorOf?.(call.traceId);
			if (recorded) {
				if (recorded.actor) call.actor = recorded.actor;
				else delete call.actor;
			}
			// A call queued across a change of person, a copied actor not the person's now, or one stamped as a person
			// the shell is not settled for (4.4), then line 0. Before a command that reads membership again, line 0
			// waits for what was read, in `run` (the review of step 2's I5), unless the call names another workspace,
			// which line 1 would refuse after it.
			const session = deps.session?.();
			const waits =
				session?.rereadsBefore(name, input) &&
				((call.scope as ScopeV1 | undefined)?.workspace ?? scope.workspace.id) ===
					scope.workspace.id;
			const refused =
				session?.refuse(call, name, input) ??
				(waits ? undefined : lineZero(scope, call, name, deps.own));
			if (refused) {
				if (refused.error?.code === 'WORKSPACE_NOT_MEMBER') noteRefused(deps, call, 'membership');
				return refused;
			}
			// The kernel's own mark, journaled with the entry: a replay answers it from the record (3.4, 10.1.7).
			if (deps.recorded?.includes(name) || deps.recordedCall?.(name, input, call))
				(call as CommandContext & KernelFieldContext).replay = 'recorded';
			// A person's or an agent's calls, and a replay's: a server's call has no active scope to move. A
			// change of person by `session-settle` moves it there.
			const mark = (call as { [CALL_MARK]?: string })[CALL_MARK];
			const person = personOf(call);
			if (
				mark === undefined ||
				person === lastActor ||
				name === 'session-settle' ||
				(deps.internals?.replaying &&
					(call as Record<symbol, unknown>)[REPLAY_PRIOR_PERSON] === true)
			)
				return;
			lastActor = person;
			leaveIfRefused(call.actor, call);
			// A shell command that asked for the active scope runs where it lands, so a person's `layout-get`
			// keeps working. An app's command, a surface's call and an explicit scope keep theirs, and line 2
			// refuses them.
			if (mark === 'active' && call.caller === undefined && !deps.apps().owners.has(name)) {
				call.scope = scope.active();
			}
		},
		async run(name, input, call, next) {
			const under = acts.get(call.parent ?? '');
			const passed = startChecks(scope, call, deps.internals?.replaying === true, under);
			// A replay answers a recorded call from its entry before the registry, so a recorded command that
			// gets here, past validation, is one the journal does not hold as recorded: nested and unanswered,
			// or a top-level entry whose context lost the mark, or a command a redeploy made mounted. It stops
			// before its handler could reach a server (10 and 12). Recorded is the kernel's own word, never the
			// context's: `app-instance-refresh`, or a command a mounted instance owns.
			// One the replay answers at its handler from its entry, the gates run first (#1936), is a recorded call it holds.
			if (
				deps.internals?.replaying &&
				(call as Record<symbol, unknown>)[RECORDED_ANSWER] === undefined &&
				(name === 'app-instance-refresh' ||
					deps.recorded?.includes(name) ||
					deps.recordedCall?.(name, input, call) ||
					deps.apps().owners.get(name)?.recorded)
			) {
				return kernelFailure(
					'REPLAY_NOT_RECORDED',
					`The journal does not record '${name}' under this call, so the replay does not run it`,
					'Replay the whole journal the session recorded'
				);
			}
			// A `provider` deployment writes each person's records under their key: what the person leaving has
			// pending is written as theirs before a sign-in or sign-out changes who is signed in (4.5).
			if (deps.personal && name.startsWith('auth-')) await deps.viewState.flush();
			// Line 4 for an agent member, on every command but the kernel's own (phase 3 specification, 3.3 and 8.3), before
			// the membership re-read, so a refused one never reaches the provider (the review's N8): its record must exist
			// and be `active`, act for its sponsor, and hold the scope. A shell command that does not act at the call's scope
			// is decided at the workspace's, so naming a project it may enter never lends it a workspace-level command (the
			// review's B1). Decided on the stamped actor, after afd-auth's middleware (step 5's B1); an actor acting for no
			// member is left to line 0, whose refusal says so. A replay does not decide again a call whose entry holds what
			// the enforcement gate said of it: it had passed this first, whatever has closed since (#5769).
			const apps = deps.apps();
			const ownerMeta = apps.owners.get(name);
			const owner = ownerMeta?.instance;
			const documents = owner === undefined ? undefined : deps.documents;
			const chained = documents?.chained(name, input);
			const replayToResources =
				deps.internals?.replaying === true &&
				(call as Record<symbol, unknown>)[REPLAY_CHECK_DOCUMENT_REFUSAL] === true &&
				chained !== undefined;
			// MCP records individual checks. Its gate decision never substitutes for an
			// unrelated app or project mark.
			const decided =
				call.interface !== 'mcp' &&
				(call as Record<symbol, unknown>)[RECORDED_AUTONOMY] !== undefined;
			const agentRefusal = decided || replayToResources ? undefined : lineFour(call, name, input);
			if (agentRefusal) return agentRefusal;
			const session = deps.session?.();
			if (session) {
				// Membership read again before an owner's command, settled top-level when it changed, then line 0
				// on what was read (phase 3 specification, 4.4 and 7.6). A read or a settle that fails refuses the
				// call, and so does a change of person while it read or since the call was stamped (B2, B3, I1).
				const refused =
					(await session.reread(name, input)) ??
					session.refuse(call, name, input) ??
					lineZero(scope, call, name, deps.own);
				if (refused) {
					if (refused.error?.code === 'WORKSPACE_NOT_MEMBER') noteRefused(deps, call, 'membership');
					return refused;
				}
			}
			const requested = call.scope as ScopeV1;
			const prepared = await deps.prepare?.(name, input, call);
			if (prepared) return prepared;
			// A shell command that acts at the call's scope: the access decision on that scope first, so a
			// project an actor may not enter answers as a missing one, on every path, MCP's `_meta` too (3.4).
			// A decided one had entered its scope, in an app that was on, as line 4 above has it.
			if (
				owner === undefined &&
				AT_CALL_SCOPE.test(name) &&
				!BOOT_ONLY.includes(name) &&
				!enters(call, requested, decided)
			) {
				noteNoAccess(deps, call);
				return projectNotFound();
			}
			if (owner !== undefined) {
				// A gate, not an omission, so it takes effect at once and replays the same (4.1).
				const off = disabledRefusal(scope, owner);
				if (!passes(call, 'app', owner, decided || !off)) {
					noteRefused(deps, call, 'workspace-app');
					return off as CommandResult;
				}
				// Another app's call was granted with that app on too, a moment ago.
				if (call.interface === 'apps') passes(call, 'app', call.caller, true);
				// Before it waits for its document (`onHandler` says why).
				if (
					!decided &&
					call.interface === 'mcp' &&
					call.parent === undefined &&
					!ownerMeta?.recorded
				)
					noteChecked(deps, call, 'workspace-app');
				// Line 2: the access decision, before anything else about the call.
				if (!enters(call, requested, decided) && !replayToResources) {
					noteNoAccess(deps, call);
					return projectNotFound();
				}
				// Line 3: the owning app's levels.
				const levels = apps.scopeLevelsOf(name) ?? ['workspace'];
				if (!levels.includes('workspace') && requested.project === undefined) {
					return kernelFailure('SCOPE_PROJECT_REQUIRED', 'Open a project first', 'Run scope-set');
				}
				// Line 4: narrowing never refuses, so a workspace app keeps working with a project active.
				if (!levels.includes('project') && requested.project !== undefined) {
					call.scope = { workspace: requested.workspace };
					passed.used.delete(requested.project);
					scope.note(call.traceId, { scope: call.scope });
				}
			}
			/** Lines 5 and 6, before the handler and again when a call that waited takes its chain back. */
			const resources = async (): Promise<CommandResult | undefined> => {
				// Line 5: a type's instance command names a document in this scope, of its type, under 256 KiB
				// (documents specification, 4.2 and 4.4); then a store key in another scope.
				const mismatch =
					(await deps.documents?.instance(name, input, call)) ??
					(await checkResource(name, input, call));
				if (mismatch) return mismatch;
				// Line 6: a mutation under an archived project.
				const at = (call.scope as ScopeV1).project;
				const project = at === undefined ? undefined : scope.projects.get(at);
				if (deps.isMutation(name) && !unarchived(call, project)) {
					noteRefused(deps, call, 'project');
					return archivedRefusal(project);
				}
				return undefined;
			};
			// An instance mutation's check, write and stamp run in its document's chain, so a move or a trash of
			// it waits, or it waits for theirs and is checked against what they left (documents specification,
			// Status, deviation 18). A nested mutation is refused at the port, and nothing chained waits on itself.
			const hold: { release?: () => void } = {};
			/** Set when the call took its chain back: its stamp ran there, with its write. */
			let retaken = false;
			if (owner !== undefined) {
				/** Lines 5 and 6 again, then `run`, then the stamp: the checks a call that waited repeats before it runs. */
				const checked = async (run: () => Promise<CommandResult>) => {
					retaken = true;
					const refused = await resources();
					if (refused) return refused;
					const done = await run();
					await deps.documents?.after(name, call, done.success);
					return done;
				};
				// Every app command's, chained or not (step 6's fourth round, 3): a query or a command with a resource key
				// checks its resources again too; only a chained one gives up and retakes its document's chain.
				CHAINS.set(call, {
					release: () => hold.release?.(),
					again: (run) =>
						documents && chained !== undefined
							? documents.serial(chained, () => checked(run))
							: checked(run),
					check: resources,
				});
			}
			const rest = async () => {
				if (owner === undefined) return next();
				// Nor is a decided one refused here for where its document has gone since: the gate, inside this, let go of
				// what was read. It is run all the same, for what it notes of the document.
				const refused = await resources();
				// Case 4 (#6164): replay-only fallthrough from Line 2 never invokes `next()`.
				if (replayToResources) return refused ?? projectNotFound();
				if (refused && !decided) return refused;
				const done = await next();
				if (!retaken) await deps.documents?.after(name, call, done.success);
				return done;
			};
			// An `auth-*` call settles inside itself (phase 3 specification, 4.4). A passkey autofill waits for as long as
			// the page offers it, with no end the person sees, so the adapter's listener settles what it brings instead.
			const asked = input as { method?: unknown; autoFill?: unknown } | null;
			const autofill = asked?.method === 'passkey' && asked.autoFill === true;
			const auth = name.startsWith('auth-') && !autofill ? session : undefined;
			auth?.authStart(call);
			// A replay runs a notice's or menu's action again as its answer is replayed, later than it ran (#2119).
			if (under || name === 'notification-act' || name === 'menu-run')
				acts.set(passed.traceId, passed);
			let result: CommandResult | undefined;
			try {
				result =
					documents && chained !== undefined
						? await documents.serial(chained, rest, hold)
						: await rest();
			} finally {
				CHAINS.delete(call);
				acts.delete(passed.traceId);
				await auth?.authEnd(call, name, result?.success === true);
			}
			await deps.settle?.(name, call);
			if (
				result.success &&
				name.startsWith('auth-') &&
				(call as { [CALL_MARK]?: string })[CALL_MARK]
			) {
				// After sign-in or sign-out: the actor the adapter now reports (3.4).
				const actor = sessionActor(deps.auth, deps.clock);
				lastActor = personOf({ actor });
				leaveIfRefused(actor, call);
			}
			return result;
		},
		forgetActor() {
			scope.bootSwitch = false;
			lastActor = undefined;
		},
	};
	return {
		...late,
		async run(name, input, call, next) {
			try {
				const expected =
					deps.internals?.replaying && call.interface === 'mcp' && call.confirmation === undefined
						? call.passed
						: undefined;
				const result = await late.run(name, input, call, next);
				// A project read in the gate or handler can hold a later close behind
				// this read. Its refusal then comes first and cannot be reproduced.
				if (
					call.interface === 'mcp' &&
					result.error?.code === 'PROJECT_NOT_FOUND' &&
					(name === 'project-review-get' || name === 'document-get' || name === 'document-export')
				) {
					const project =
						name === 'project-review-get'
							? scope.project((input as { project: string }).project)?.id
							: call.scope?.project;
					if (
						project &&
						wasOpen(scope, call, project) &&
						!scope.allows(call.actor, { workspace: scope.workspace.id, project })
					)
						call.replay = 'recorded';
				}
				// The replay's getter names the checks this call actually needed to override.
				if (expected && JSON.stringify(expected) !== JSON.stringify(call.passed))
					return kernelFailure(
						'REPLAY_DIVERGED',
						'MCP checks differ from the entry',
						'Replay the original journal'
					);
				return result;
			} finally {
				// A call let into a project that was just made is journaled after the entry that made it (#5933), wherever `run`
				// ended. Here, since the enforcement gate lets go of what a call it decided waited for. It keeps its place as a
				// refused call's does.
				if (call.traceId !== undefined)
					for (const id of madeFor(scope, call))
						deps.recordOrder?.(call.traceId, `project:${id}`)?.read(true);
			}
		},
	};
}
