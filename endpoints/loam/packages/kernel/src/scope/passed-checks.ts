/**
 * @fileoverview The checks that let a running call through, for its journal entry (#5933; phase 2 specification, section
 * 10). What such a check read may change while the call runs, and the change is journaled first, so a replay would refuse
 * what ran live. The entry then holds `passed`: the checks this call passed that the state of its place in the journal may
 * refuse. Most entries hold none.
 *
 * A replay believes it of that call and those checks alone. Every other check runs again, and so does the handler.
 */

import type { CommandContext } from '@lushly-dev/afd-core';
import { decideAccess } from './access.js';
import type { ProjectV1, WorkspaceAppV1 } from './records.js';
import type { ScopeRuntime } from './runtime.js';

/** An app is on, a project is open to the actor, or a project is not archived: each with the ID of what was checked. */
export type CheckV1 = 'app' | 'access' | 'status';

interface PassedV1 {
	/** The journal has reserved this call’s position, even if append is still pending. */
	selected?: true;
	/** By `<check>:<id>`, or `<trace ID>/<check>:<id>` for a call that ran under a notice's answer: whether it passed. */
	held: Map<string, boolean>;
	/** Set once a check that had let the call through refuses it. */
	back?: true;
	/** What the entry a replay runs holds. Absent in a live kernel. */
	recorded?: readonly string[] | undefined;
	/** The answer this call runs under, whose replay runs it again after everything journaled before that answer. */
	under?: PassedV1 | undefined;
	traceId: string;
	/** The projects it was let into ({@link uses}). */
	used: Set<string>;
	/** Before the name of each check here: `again/` for those of {@link again}. */
	prefix?: string;
}

const RUNNING = new WeakMap<CommandContext, PassedV1>();

/**
 * The projects and apps whose change has taken effect and whose entry is not in the journal yet, each as it was before.
 * An entry written meanwhile comes before the change's, so a replay checks its call against the record as it was.
 */
const UNSETTLED = new WeakMap<
	ScopeRuntime,
	ReadonlyArray<{
		traceId: string;
		running: PassedV1;
		was: ProjectV1 | WorkspaceAppV1 | undefined;
		made: string | undefined;
	}>
>();

/**
 * Keeps `was`, the record `call` is changing, until {@link settled} is told of the entry that holds the change. Of a
 * project it makes, which was nothing before, `made` is the ID ({@link madeFor}).
 */
export function changing(
	scope: ScopeRuntime,
	call: CommandContext,
	was: ProjectV1 | WorkspaceAppV1 | undefined,
	made?: string
): void {
	let running = RUNNING.get(call);
	if (!(was || made) || !running || running.recorded) return;
	// A notice's action is replayed with its answer, so the change is the answer's.
	while (running.under) running = running.under;
	const { traceId } = running;
	UNSETTLED.set(scope, [...(UNSETTLED.get(scope) ?? []), { traceId, running, was, made }]);
}

export function selecting(call: CommandContext): void {
	const running = RUNNING.get(call);
	if (running) running.selected = true;
}

/** The entry of the call `traceId` is in the journal, or will never be: what it changed is kept no more. */
export function settled(scope: ScopeRuntime, traceId: string | undefined): void {
	const left = UNSETTLED.get(scope)?.filter((change) => change.traceId !== traceId);
	if (left) UNSETTLED.set(scope, left);
}

/** What `id` was before each of its changes that is not in the journal yet. */
const unsettled = (scope: ScopeRuntime, id: string) =>
	(UNSETTLED.get(scope) ?? []).flatMap(({ was }) => (was?.id === id ? was : []));

/** The access decision for `call` on `project`, as it is or as it was. */
const opens = (
	scope: ScopeRuntime,
	call: CommandContext,
	id: string,
	project: ProjectV1 | undefined
): boolean =>
	decideAccess({
		actor: call.actor,
		scope: { workspace: scope.workspace.id, project: id },
		project,
		membership: scope.membershipOf(call),
		agent: scope.agentOf(call),
	}).allowed;

/**
 * Whether the project `id`, closed to `call` now, was open to it before a change that is not in the journal yet. The entry
 * of a call refused for that comes before the change's, where a replay would let it through.
 */
export const wasOpen = (scope: ScopeRuntime, call: CommandContext, id: string): boolean =>
	unsettled(scope, id).some((was) => opens(scope, call, id, was as ProjectV1));

/**
 * Whether `call` is let into the project `id`: `ok`, noted for {@link madeFor}. {@link passes} does it for each check it
 * makes; what is let in with no mark says it here. One refused is not noted: nothing of the call, the time it takes
 * included, may tell a project that is closed to it from a missing one.
 */
export function uses(
	call: CommandContext | undefined,
	id: string | undefined,
	ok: boolean
): boolean {
	if (ok && id !== undefined) RUNNING.get(call as CommandContext)?.used.add(id);
	return ok;
}

/**
 * The projects `call` was let into whose making is not in the journal yet. No mark helps there: a replay that ran the call
 * first would find no project at all, so its entry waits for the one that made it.
 */
export const madeFor = (scope: ScopeRuntime, call: CommandContext): string[] =>
	(UNSETTLED.get(scope) ?? []).flatMap(({ made }) =>
		made !== undefined && RUNNING.get(call)?.used.has(made) ? made : []
	);

/** The mark's name for a check of the call `traceId`, on the entry of the answer it ran under. */
export const passedUnder = (traceId: string, check = ''): string => `${traceId}/${check}`;

/**
 * Starts `call`'s record, before any of its checks, and sets what its entry reads. Whatever `passed` the context came with
 * is dropped, and believed only in a replay, whose context is the entry's.
 */
export function startChecks(
	scope: ScopeRuntime,
	call: CommandContext,
	replaying: boolean,
	under?: PassedV1
): PassedV1 {
	const given = call.passed;
	delete call.passed;
	const running: PassedV1 = {
		held: new Map(),
		recorded: replaying ? (Array.isArray(given) ? given : []) : undefined,
		under,
		traceId: call.traceId ?? '',
		used: new Set(),
	};
	RUNNING.set(call, running);
	const refuses = (held: string): boolean => {
		const [check, id = ''] = held.slice(held.lastIndexOf('/') + 1).split(':');
		const now = check === 'app' ? scope.workspaceApps.get(id) : scope.projects.get(id);
		// For MCP the first change still waiting for a journal position supplies
		// the state at this turn. Earlier turns count even during an async append.
		const mcp = call.interface === 'mcp' && call.confirmation === undefined;
		const pending =
			mcp &&
			UNSETTLED.get(scope)?.find((change) => change.was?.id === id && !change.running.selected);
		const states = mcp ? [pending ? pending.was : now] : [now, ...unsettled(scope, id)];
		return states.some((record) => {
			if (check === 'app') return (record as WorkspaceAppV1)?.overrides.enabled === false;
			const project = record as ProjectV1 | undefined;
			if (check === 'status') return project?.status === 'archived';
			return !opens(scope, call, id, project);
		});
	};
	// Read by the journal as it gives the entry its place, so nothing can change in between. Not enumerable: no copy of
	// the context, and no digest of its keys, has it.
	Object.defineProperty(call, 'passed', {
		configurable: true,
		get() {
			const passed = [...running.held].flatMap(([as, ok]) => (ok && refuses(as) ? as : []));
			return passed.length > 0 ? passed : undefined;
		},
	});
	return running;
}

/**
 * `call`, for the checks made again once a person has confirmed what it asked. They have names of their own: one that
 * refuses takes back nothing of what let `call` in and showed the person the question, which a replay needs to get there.
 */
export function again(call: CommandContext): CommandContext {
	const running = RUNNING.get(call);
	const asked = { ...call };
	if (running) RUNNING.set(asked, { ...running, prefix: 'again/' });
	return asked;
}

/**
 * Whether `check` of `id` lets `call` through: `ok`, or its entry's word for it in a replay. A check with no `id`, or for
 * no call, is no more than `ok`. One that refused the call once is never said to have passed, so no refusal is believed away.
 */
export function passes(
	call: CommandContext | undefined,
	check: CheckV1,
	id: string | undefined,
	ok: boolean
): boolean {
	if (id === undefined) return ok;
	const running = RUNNING.get(call as CommandContext);
	const name = `${running?.prefix ?? ''}${check}:${id}`;
	// What a replay believed, its entry's word for this very call, is on its own entry too, so the two journals are the same.
	const passed = ok || running?.recorded?.includes(name) === true;
	if (check === 'access') uses(call, id, passed);
	const tell = (one: PassedV1, as: string): void => {
		if (!passed && one.held.get(as)) one.back = true;
		one.held.set(as, passed && one.held.get(as) !== false);
	};
	if (running) tell(running, name);
	for (let up = running?.under; up; up = up.under)
		tell(up, passedUnder((running as PassedV1).traceId, name));
	return passed;
}

/**
 * Whether a check that had let `call` through has refused it since. The state that check read is gone by the call's place
 * in the journal, so a replay would refuse the call sooner, and maybe with another answer.
 */
export const takenBack = (call: CommandContext): boolean => RUNNING.get(call)?.back === true;

/** Whether `project` takes `call`'s write: it is not archived, or there is none. */
export const unarchived = (call: CommandContext, project: ProjectV1 | undefined): boolean =>
	passes(call, 'status', project?.id, project?.status !== 'archived');
