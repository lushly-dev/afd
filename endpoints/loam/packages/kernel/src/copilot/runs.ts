/**
 * @fileoverview Durable run records and commands (phase 5 specification, 9.8, D42, D181, T44, P5-B10):
 * `run` table (`run_<16 hex>`), boot-only `run-settle`, retention pruning (`copilot.sessions.days`,
 * default 30 days) + 2,000-record workspace cap, and `run-list`, `run-get`, `run-share`, `run-stop`.
 * Stores zero raw tool inputs, zero tool result bodies, zero attachments, and zero confirmation payloads.
 * Lives in the `late-copilot` chunk and imports types alone from outside `copilot/`.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { JsonSchema, ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type {
	RunCallSummaryV1,
	RunKindV1,
	RunOwnerViewV1,
	RunStateV1,
	RunSummaryV1,
	RunV1,
	RunViewerViewV1,
} from '@lushly-dev/loam-sdk';
import type { ScopeV1 } from '../scope/records.js';
import type { StoppedTurnSnapshot } from './copilot-aux.js';
import { randomHex16 } from './delegation-helpers.js';
import type { CopilotDeps } from './deps.js';
import {
	KNOWN_SAFE_ERROR_CODES,
	type RunSanitizeOptions,
	sanitizeErrorCode,
	sanitizeRunCalls,
	summarizeCalls,
	UNKNOWN_COMMAND,
	viewerActorLabel,
} from './runs-sanitize.js';
import { COPILOT_DELEGATION_TABLE } from './taint.js';
import type {
	CopilotDelegationV1,
	CopilotSessionV1,
	CopilotTurnLimitsV1,
	CopilotTurnV1,
} from './types.js';

export { KNOWN_SAFE_ERROR_CODES, summarizeCalls, UNKNOWN_COMMAND, viewerActorLabel };

/** Durable runs store table (phase 5 specification, 9.8). */
export const RUN_TABLE = 'run';

/** Boot-only command journaling run lifecycle transitions for empty-store replay parity (9.8). */
export const RUN_SETTLE = 'run-settle';

/** Maximum durable run records retained per workspace (9.8). */
export const RUN_CAP = 2_000;

/** Default run retention window in days (`copilot.sessions.days`, 9.8). */
export const RUN_RETENTION_DAYS_DEFAULT = 30;

/** Durable run id pattern, distinct from the panel's ephemeral AG-UI `runId`. */
export const RUN_ID = /^run_[0-9a-f]{16}$/;

const RUN_KINDS = ['copilot-turn', 'delegation', 'automation'] as const;
const RUN_STATES = ['running', 'waiting', 'done', 'limit', 'stopped', 'failed'] as const;
const CURSOR_PATTERN = /^v1\.(0|[1-9][0-9]{0,14})\.(run_[0-9a-f]{16})$/;
const TERMINAL_STATES: ReadonlySet<RunStateV1> = new Set(['done', 'limit', 'stopped', 'failed']);
const AGENT_MEMBER_PREFIX = 'agt_';
/** Max compact `run-stopped` notes attached to one `run-stop` journal context so it stays well under 4 KB. */
const MAX_RUN_BUS_NOTES = 32;

const DAY_MS = 86_400_000;

/** Build a `RunV1` snapshot for a `copilot-turn` run (9.8). */
export function buildTurnRun(params: {
	id: string;
	workspace: string;
	session: CopilotSessionV1;
	turn: CopilotTurnV1;
	state: RunStateV1;
	limits: CopilotTurnLimitsV1;
	spent: {
		calls: number;
		rounds: number;
		elapsedMs: number;
		usage: { inputTokens: number; outputTokens: number };
	};
	taintSources: readonly string[];
	startedAt: number;
	now: number;
	stopReason?: RunV1['stopReason'];
	errorCode?: string;
	sharedProjects?: readonly string[];
	sanitize?: RunSanitizeOptions;
}): RunV1 {
	const {
		id,
		workspace,
		session,
		turn,
		state,
		limits,
		spent,
		taintSources,
		startedAt,
		now,
		stopReason,
		errorCode,
		sharedProjects,
		sanitize,
	} = params;
	const scope: ScopeV1 = session.scope.project
		? { workspace, project: session.scope.project }
		: { workspace };
	const terminal = TERMINAL_STATES.has(state);
	const safeError = state === 'failed' ? sanitizeErrorCode(errorCode) : undefined;
	return {
		id,
		kind: 'copilot-turn',
		state,
		actor: 'agent:copilot',
		person: session.person,
		session: session.id,
		turn: turn.seq,
		scope,
		sharedProjects: sharedProjects ? [...sharedProjects] : [],
		budget: {
			calls: limits.calls,
			rounds: limits.iterations,
			inputTokens: limits.inputTokens,
			outputTokens: limits.outputTokens,
			seconds: limits.seconds,
		},
		spent: {
			calls: spent.calls,
			rounds: spent.rounds,
			inputTokens: spent.usage.inputTokens,
			outputTokens: spent.usage.outputTokens,
			seconds: Number((spent.elapsedMs / 1000).toFixed(3)),
		},
		calls: summarizeCalls(turn.calls, sanitize),
		taintSources: [...new Set(taintSources)],
		startedAt,
		updatedAt: now,
		...(terminal ? { finishedAt: now } : {}),
		...(stopReason !== undefined ? { stopReason } : {}),
		...(safeError !== undefined ? { errorCode: safeError } : {}),
	};
}

/** Build a `RunV1` snapshot for a `delegation` run (9.8). */
export function buildDelegationRun(
	record: CopilotDelegationV1,
	parentRun: string | undefined,
	now: number,
	sharedProjects?: readonly string[],
	sanitize?: RunSanitizeOptions
): RunV1 {
	const terminal = TERMINAL_STATES.has(record.state);
	const taintSources = [...new Set([...record.inheritedTaint, ...record.taint])];
	const safeError = record.state === 'failed' ? sanitizeErrorCode(record.errorCode) : undefined;
	return {
		id: record.runId,
		kind: 'delegation',
		state: record.state,
		actor: record.agentMember ? `agent:${record.agentMember}` : 'agent:copilot',
		person: record.person,
		...(record.sponsor !== undefined ? { sponsor: record.sponsor } : {}),
		...(record.agentMember !== undefined ? { agentMember: record.agentMember } : {}),
		specialist: record.specialist,
		session: record.session,
		turn: record.turn,
		delegation: record.id,
		...(parentRun !== undefined ? { parentRun } : {}),
		scope: structuredClone(record.scope),
		sharedProjects: sharedProjects ? [...sharedProjects] : [],
		budget: { ...record.budget },
		spent: { ...record.spent },
		calls: summarizeCalls(record.calls, sanitize),
		taintSources,
		startedAt: record.startedAt,
		updatedAt: now,
		...(terminal ? { finishedAt: record.finishedAt ?? now } : {}),
		...(record.stopReason !== undefined ? { stopReason: record.stopReason } : {}),
		...(safeError !== undefined ? { errorCode: safeError } : {}),
	};
}

/** Compact kernel-owned `run-*` bus note attached to `context.bus.runs` for `late/events.ts` projection (9.8). */
interface RunBusNote {
	readonly kind: 'run-started' | 'run-updated' | 'run-shared' | 'run-stopped';
	readonly run: string;
	readonly person?: string;
	readonly sponsor?: string;
	readonly project?: string;
}

/** Attach a compact kernel-owned `run-*` bus note to `context` for `late/events.ts` projection (9.8). */
function noteRunEvent(context: CommandContext, note: RunBusNote): void {
	const held = context as { bus?: { runs?: RunBusNote[] } };
	held.bus ??= {};
	held.bus.runs ??= [];
	if (held.bus.runs.length >= MAX_RUN_BUS_NOTES) return;
	held.bus.runs.push(note);
}

const isHumanContext = (context: CommandContext): boolean =>
	context.interface !== 'agent' && context.actor?.kind !== 'agent';

const isScopedAgentMember = (actor: CommandContext['actor']): boolean =>
	actor?.kind === 'agent' &&
	typeof actor.id === 'string' &&
	actor.id.startsWith(AGENT_MEMBER_PREFIX);

export interface SettleRunResult {
	ok: true;
	run: RunV1;
	stopped: boolean;
	skipped: boolean;
}

export type SettleRunOutcome = SettleRunResult | { ok: false; error: CommandResult<never> };

export interface RunManagerDeps {
	deps: CopilotDeps;
	sessionTable: string;
	turnTable: string;
	turnId(session: string, seq: number): string;
	fail: (
		code: Parameters<CopilotDeps['kit']['kernelFailure']>[0],
		message: string,
		suggestion: string,
		retryable?: boolean
	) => CommandResult<never>;
	/** Cancel live in-memory turn and its child delegations when `run-stop` stops a `copilot-turn` run. */
	stopTurnForRunStop(
		session: string,
		seq: number,
		now: number
	): {
		snapshot?: StoppedTurnSnapshot;
		childSnapshots: ReadonlyMap<string, CopilotDelegationV1>;
		waitSettling: readonly Promise<unknown>[];
	};
	/** Cancel ONLY one live delegation in memory when `run-stop` stops a `delegation` run. */
	stopDelegationForRunStop(
		delegationId: string | undefined,
		session: string,
		seq: number,
		now: number
	): {
		directTurn: boolean;
		record?: CopilotDelegationV1;
		turnSnapshot?: StoppedTurnSnapshot;
		waitSettling?: Promise<unknown>;
		onStopSuccess?: () => void;
		onStopError?: () => void;
	};
	/** Persist a stopped delegation row serialized on the session's taint queue (prevents waiting-settle clobber). */
	stopDelegationRow(session: string, record: CopilotDelegationV1): Promise<void>;
	/** Read current taint sources for a session when capturing live turn snapshot on `run-stop`. */
	taintSourcesOf?(session: string): Promise<string[]>;
	/** Withdraw server-owned `sntf_*` confirmations for a stopped hosted copilot turn (10.2.5). */
	withdrawServer?(sessionId: string, seq: number, ids: Iterable<string>): Promise<void>;
}

const runSnapshotChanged = (
	row: RunV1,
	next: { calls: RunCallSummaryV1[]; spent: RunV1['spent']; taintSources: string[] }
): boolean =>
	JSON.stringify(row.calls) !== JSON.stringify(next.calls) ||
	JSON.stringify(row.spent) !== JSON.stringify(next.spent) ||
	JSON.stringify(row.taintSources) !== JSON.stringify(next.taintSources);

export function createRunManager(ctx: RunManagerDeps) {
	const { deps, fail } = ctx;
	const { store, kit } = deps;
	const { z } = kit;

	const sanitizeOpts: RunSanitizeOptions = {
		knownCommand: (name) =>
			deps.knownCommand
				? deps.knownCommand(name)
				: deps.agentCommands().some((cmd) => cmd.name === name),
		isMounted: (name) => deps.isMounted(name),
	};

	/** Per-run write serialization so concurrent settle/share/stop never clobber `sharedProjects` or `'stopped'`. */
	const queues = new Map<string, Promise<unknown>>();
	function serial<T>(id: string, work: () => Promise<T>): Promise<T> {
		const before = queues.get(id) ?? Promise.resolve();
		const mine = before.then(work, work);
		const settled = mine.catch(() => {});
		queues.set(id, settled);
		void settled.then(() => {
			if (queues.get(id) === settled) queues.delete(id);
		});
		return mine;
	}

	/** Per-run exclusive lock serializing concurrent `run-stop` calls BEFORE reading `row.state` (9.8). */
	const stopLocks = new Map<string, Promise<void>>();
	async function acquireStopLock(id: string): Promise<() => void> {
		for (;;) {
			const prev = stopLocks.get(id);
			if (!prev) break;
			await prev;
		}
		let release!: () => void;
		const mine = new Promise<void>((resolve) => {
			release = resolve;
		});
		stopLocks.set(id, mine);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			if (stopLocks.get(id) === mine) stopLocks.delete(id);
			release();
		};
	}

	/** Runs with an authorized `run-stop` in progress (never awaited by `settleRun`, preventing AB/BA deadlock). */
	const authorizedStops = new Set<string>();
	/** Active post-`waitSettling` `run-stop` barriers so new `settleRun` and `run-share` calls serialize cleanly. */
	const stopInFlight = new Map<string, Promise<void>>();
	const acquireStopBarrier = (id: string): (() => void) => {
		let release!: () => void;
		const barrier = new Promise<void>((resolve) => {
			release = resolve;
		});
		stopInFlight.set(id, barrier);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			if (stopInFlight.get(id) === barrier) stopInFlight.delete(id);
			release();
		};
	};

	/** In-flight run startups tracked before initial batch commit so `run-stop` always journals after `run-settle (started)` (9.8). */
	const startupsByRun = new Map<string, Set<Promise<void>>>();
	const childStartupsByParent = new Map<string, Set<Promise<void>>>();
	const parentTurnKey = (session: string, turn: number) => `${session}#${turn}`;
	const addTracked = (map: Map<string, Set<Promise<void>>>, key: string, p: Promise<void>) => {
		let set = map.get(key);
		if (!set) {
			set = new Set();
			map.set(key, set);
		}
		set.add(p);
	};
	const removeTracked = (map: Map<string, Set<Promise<void>>>, key: string, p: Promise<void>) => {
		const set = map.get(key);
		if (!set) return;
		set.delete(p);
		if (set.size === 0) map.delete(key);
	};
	function beginStartup(
		runId: string,
		parent?: { parentRun?: string; session: string; turn: number }
	): { end(): void } {
		let resolve!: () => void;
		const promise = new Promise<void>((done) => {
			resolve = done;
		});
		addTracked(startupsByRun, runId, promise);
		const turnKey = parent ? parentTurnKey(parent.session, parent.turn) : undefined;
		if (parent?.parentRun) addTracked(childStartupsByParent, parent.parentRun, promise);
		if (turnKey) addTracked(childStartupsByParent, turnKey, promise);
		let ended = false;
		return {
			end() {
				if (ended) return;
				ended = true;
				removeTracked(startupsByRun, runId, promise);
				if (parent?.parentRun) removeTracked(childStartupsByParent, parent.parentRun, promise);
				if (turnKey) removeTracked(childStartupsByParent, turnKey, promise);
				resolve();
			},
		};
	}
	async function waitStartupsForRun(runId: string): Promise<void> {
		for (;;) {
			const set = startupsByRun.get(runId);
			if (!set || set.size === 0) return;
			await Promise.all([...set]);
		}
	}
	async function waitStartupsForParent(
		parentRunId: string,
		session: string,
		turn: number
	): Promise<void> {
		const turnKey = parentTurnKey(session, turn);
		for (;;) {
			const byRun = childStartupsByParent.get(parentRunId);
			const byTurn = childStartupsByParent.get(turnKey);
			const pending = [...(byRun ?? []), ...(byTurn ?? [])];
			if (pending.length === 0) return;
			await Promise.all(pending);
		}
	}
	const hasPendingStop = (runId?: string, parentRunId?: string): boolean =>
		Boolean(
			(runId && (stopLocks.has(runId) || stopInFlight.has(runId))) ||
				(parentRunId && (stopLocks.has(parentRunId) || stopInFlight.has(parentRunId)))
		);
	const isStopAuthorized = (runId?: string, parentRunId?: string): boolean =>
		Boolean(
			(runId && (authorizedStops.has(runId) || stopInFlight.has(runId))) ||
				(parentRunId && (authorizedStops.has(parentRunId) || stopInFlight.has(parentRunId)))
		);
	async function waitStop(runId?: string, parentRunId?: string): Promise<void> {
		const waits: Promise<void>[] = [];
		for (const id of [runId, parentRunId]) {
			if (!id) continue;
			const lock = stopLocks.get(id);
			if (lock) waits.push(lock);
			const barrier = stopInFlight.get(id);
			if (barrier) waits.push(barrier);
		}
		if (waits.length > 0) await Promise.all(waits);
	}

	const runNotFound = (id: string) =>
		fail('RUN_NOT_FOUND', `No run '${id}' is visible to you`, 'List visible runs with run-list');

	/** The caller's automation run `id` (phase 7's 13.2), or undefined. */
	const automationRun = async (
		id: string,
		person: string,
		context: CommandContext
	): Promise<RunV1 | undefined> => {
		if (!deps.automations || !RUN_ID.test(id)) return undefined;
		const row = (await deps.automations.runs(person)).find((each) => each.id === id);
		// A scoped agent member never reads its sponsor's runs, an automation's included.
		return row &&
			isOwnRunForCaller(row, person, context.actor) &&
			deps.allows?.(context.actor, row.scope) !== false
			? row
			: undefined;
	};
	/** `run-share` and `run-stop` of an automation's run (13.2): a run is one call, and never shared. */
	const automationRefusal = async (
		id: string,
		context: CommandContext,
		stop: boolean
	): Promise<CommandResult<never> | undefined> => {
		if (!(await automationRun(id, kit.personOf(context), context))) return undefined;
		return stop
			? fail(
					'RUN_STOP_FORBIDDEN',
					"An automation's run is one call, which ends within its handler's 30 seconds",
					'Delete the automation with automation-delete to stop its next runs'
				)
			: fail(
					'VALIDATION_ERROR',
					"A run of kind 'automation' is never shared",
					'Share a copilot turn or a delegation run instead'
				);
	};

	const activeCapFailure = () =>
		fail(
			'QUOTA_EXCEEDED',
			`Workspace reached the active run limit (${RUN_CAP})`,
			'Stop an active run with run-stop or wait for a run to finish',
			true
		);

	const isOwnerOfRun = (row: Pick<RunV1, 'person' | 'sponsor'>, person: string): boolean =>
		row.person === person || (row.sponsor !== undefined && row.sponsor === person);

	const canReadSharedProject = (actor: unknown, projectId: string): boolean => {
		if (deps.isProjectActive?.(projectId) === false) return false;
		return deps.allows?.(actor, { workspace: deps.workspace, project: projectId }) !== false;
	};

	/**
	 * Whether `actor` owns `row` as a full owner view (`RunOwnerViewV1`):
	 * - Scoped Phase 3 agent members (`agt_*`) NEVER inherit their sponsor's private runs via `onBehalfOf`;
	 *   only their own runs (`row.agentMember === actor.id`) where `decideAccess` admits `row.scope` count as own.
	 * - Humans and non-`agt_*` agents (`copilot`, desktop `loam-inbound` acting on behalf of the signed-in user per 9.8)
	 *   match `row.person === person || row.sponsor === person`.
	 */
	const isOwnRunForCaller = (
		row: Pick<RunV1, 'person' | 'sponsor' | 'agentMember' | 'scope'>,
		person: string,
		actor: CommandContext['actor']
	): boolean => {
		if (isScopedAgentMember(actor)) {
			return (
				row.agentMember === actor?.id &&
				isOwnerOfRun(row, person) &&
				deps.allows?.(actor, row.scope) !== false
			);
		}
		return isOwnerOfRun(row, person);
	};

	const visibleSharedFor = (
		row: RunV1,
		actor: CommandContext['actor'],
		isRunOwner: boolean
	): string[] =>
		isRunOwner && !isScopedAgentMember(actor)
			? [...row.sharedProjects]
			: row.sharedProjects.filter((projectId) => canReadSharedProject(actor, projectId));

	const isWorkspaceOwner = (person: string, context: CommandContext): boolean => {
		if (deps.isOwner) return deps.isOwner(person, context);
		return deps.provider !== true;
	};

	const resolveRetentionDays = (explicit?: number): number => {
		const configured = explicit ?? deps.runRetentionDays?.();
		return typeof configured === 'number' && Number.isFinite(configured) && configured >= 1
			? Math.min(3_650, Math.floor(configured))
			: RUN_RETENTION_DAYS_DEFAULT;
	};

	/** Count currently active (`running` or `waiting`) runs in this workspace (9.8 cap admission). */
	async function countActiveRuns(excludeId?: string): Promise<number> {
		const listed = await store.list<RunV1>(RUN_TABLE);
		let active = 0;
		for (const row of listed.data) {
			if (
				row.scope?.workspace === deps.workspace &&
				row.id !== excludeId &&
				!TERMINAL_STATES.has(row.state)
			) {
				active += 1;
			}
		}
		return active;
	}

	/** Serialized active-run admission gate so concurrent starts at `RUN_CAP - 1` cannot exceed `RUN_CAP` (9.8). */
	let pendingAdmissions = 0;
	let admissionChain: Promise<unknown> = Promise.resolve();

	function inAdmission<T>(work: () => Promise<T> | T): Promise<T> {
		const mine = admissionChain.then(work, work);
		admissionChain = mine.catch(() => {});
		return mine;
	}

	/** Whether this workspace has an active run slot below {@link RUN_CAP} (never evicts active runs). */
	function canAdmitRun(): Promise<boolean> {
		return inAdmission(async () => (await countActiveRuns()) + pendingAdmissions < RUN_CAP);
	}

	/** Reserve one active-run slot inside the serialized admission gate; release once committed or aborted. */
	function reserveRunSlot(): Promise<(() => void) | undefined> {
		return inAdmission(async () => {
			const active = await countActiveRuns();
			if (active + pendingAdmissions >= RUN_CAP) return undefined;
			pendingAdmissions += 1;
			let released = false;
			return () => {
				if (released) return;
				released = true;
				// Serialize `pendingAdmissions--` through `admissionChain` so an in-flight `countActiveRuns()`
				// can never combine a pre-commit store snapshot with a post-release `pendingAdmissions`.
				void inAdmission(() => {
					pendingAdmissions = Math.max(0, pendingAdmissions - 1);
				});
			};
		});
	}

	const cmpId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

	async function scanPruneTargets(
		now: number,
		explicitDays?: number,
		keepSession?: string
	): Promise<{
		cutoff: number;
		toDelete: Set<string>;
		remainingBySession: Set<string>;
		sessionById: Map<string, CopilotSessionV1>;
		sessionsToPrune: Set<string>;
	}> {
		const cutoff = now - resolveRetentionDays(explicitDays) * DAY_MS;
		const listed = await store.list<RunV1>(RUN_TABLE);
		const workspaceRuns = listed.data.filter((row) => row.scope?.workspace === deps.workspace);
		const toDelete = new Set<string>();
		for (const row of workspaceRuns) {
			if (TERMINAL_STATES.has(row.state)) {
				const ts = row.finishedAt ?? row.updatedAt ?? row.startedAt;
				if (ts < cutoff) toDelete.add(row.id);
			}
		}
		const surviving = workspaceRuns.filter((row) => !toDelete.has(row.id));
		if (surviving.length > RUN_CAP) {
			// NEVER evict active (`running` or `waiting`) runs; only evict oldest terminal runs.
			const evictable = surviving
				.filter((row) => TERMINAL_STATES.has(row.state))
				.sort(
					(a, b) =>
						(a.finishedAt ?? a.updatedAt ?? a.startedAt) -
							(b.finishedAt ?? b.updatedAt ?? b.startedAt) || cmpId(a.id, b.id)
				);
			for (const drop of evictable.slice(0, surviving.length - RUN_CAP)) toDelete.add(drop.id);
		}
		const remainingBySession = new Set(
			listed.data.filter((row) => !toDelete.has(row.id)).map((row) => row.session)
		);
		if (keepSession) remainingBySession.add(keepSession);
		const allSessions = (await store.list<CopilotSessionV1>(ctx.sessionTable)).data;
		const sessionById = new Map(allSessions.map((row) => [row.id, row]));
		const sessionsToPrune = new Set<string>();
		for (const sessionRow of allSessions) {
			if (
				typeof sessionRow.endedAt === 'number' &&
				sessionRow.endedAt < cutoff &&
				!remainingBySession.has(sessionRow.id)
			) {
				sessionsToPrune.add(sessionRow.id);
			}
		}
		return { cutoff, toDelete, remainingBySession, sessionById, sessionsToPrune };
	}

	/**
	 * Prune expired terminal runs (per `copilot.sessions.days`, default 30d) + ended sessions, turns and delegations,
	 * and trim terminal runs to 2,000 per workspace (never evicting active runs). Returns confirmed run deletions.
	 */
	async function pruneRuns(
		now: number,
		explicitDays?: number,
		explicitPrunedSessions?: readonly string[]
	): Promise<number> {
		const { cutoff, toDelete, remainingBySession, sessionById, sessionsToPrune } =
			await scanPruneTargets(now, explicitDays);
		const deleteOps: Array<{ method: 'DELETE'; path: string }> = [];
		const pushDeletes = (table: string, ids: readonly string[]) => {
			for (const id of ids) {
				deleteOps.push({ method: 'DELETE', path: `/${table}/${encodeURIComponent(id)}` });
			}
		};
		pushDeletes(RUN_TABLE, [...toDelete].sort());

		if (explicitPrunedSessions !== undefined) {
			for (const sessionId of explicitPrunedSessions) {
				if (remainingBySession.has(sessionId)) continue;
				const existingSession = sessionById.get(sessionId);
				// When the session row is present, enforce expired `endedAt`; when absent (empty-store replay),
				// still prune its journaled `copilot-turn` and `copilot-delegation` rows!
				if (
					existingSession &&
					!(typeof existingSession.endedAt === 'number' && existingSession.endedAt < cutoff)
				) {
					continue;
				}
				sessionsToPrune.add(sessionId);
			}
		}

		if (sessionsToPrune.size > 0) {
			const [allTurns, allDelegations] = await Promise.all([
				store.list<{ id: string; session: string }>(ctx.turnTable),
				store.list<{ id: string; session: string }>(COPILOT_DELEGATION_TABLE),
			]);
			// Only emit session DELETE when the session row exists so missing rows in empty-store replay
			// never cause an atomic `store.batch` 404 rollback of turn/delegation deletions.
			pushDeletes(
				ctx.sessionTable,
				[...sessionsToPrune].filter((id) => sessionById.has(id)).sort()
			);
			pushDeletes(
				ctx.turnTable,
				allTurns.data
					.filter((row) => sessionsToPrune.has(row.session))
					.map((row) => row.id)
					.sort(cmpId)
			);
			pushDeletes(
				COPILOT_DELEGATION_TABLE,
				allDelegations.data
					.filter((row) => sessionsToPrune.has(row.session))
					.map((row) => row.id)
					.sort(cmpId)
			);
		}

		if (deleteOps.length === 0) return 0;

		let confirmedRunDeletions = 0;
		for (let i = 0; i < deleteOps.length; i += 200) {
			const chunk = deleteOps.slice(i, i + 200);
			const { summary, results } = await store.batch(chunk);
			// `store.batch` is atomic: if any op failed, the entire chunk rolled back.
			if (summary.failed > 0) continue;
			for (let idx = 0; idx < chunk.length; idx += 1) {
				const op = chunk[idx];
				const res = results[idx];
				if (
					op?.path.startsWith(`/${RUN_TABLE}/`) &&
					(!res || (res.status >= 200 && res.status < 300))
				) {
					confirmedRunDeletions += 1;
				}
			}
		}
		return confirmedRunDeletions;
	}

	async function settleRun(
		event: 'started' | 'updated' | 'stopped',
		run: RunV1
	): Promise<SettleRunOutcome> {
		// For `'started'`, `run-stop` awaits our startup barrier first so `run-settle (started)` ALWAYS
		// journals before `run-stop` without deadlocking on `stopInFlight`.
		if (event !== 'started') {
			const barrier = stopInFlight.get(run.id);
			if (barrier) await barrier;
		}
		const retentionDays = event === 'started' ? resolveRetentionDays() : undefined;
		const prunedSessions =
			event === 'started'
				? [
						...(await scanPruneTargets(deps.now(), retentionDays, run.session)).sessionsToPrune,
					].sort()
				: undefined;
		const res = (await deps.runBoot(RUN_SETTLE, {
			event,
			run: structuredClone(run),
			...(retentionDays !== undefined ? { retentionDays } : {}),
			...(prunedSessions && prunedSessions.length > 0 ? { prunedSessions } : {}),
		})) as CommandResult<{ run: RunV1; skipped?: boolean }>;
		if (!res.success) {
			return { ok: false, error: res as CommandResult<never> };
		}
		const settled = res.data?.run ?? run;
		return {
			ok: true,
			run: settled,
			stopped: settled.state === 'stopped',
			skipped: res.data?.skipped === true,
		};
	}

	// ─── Boot-only `run-settle` (9.8 replay parity) ──────────────────────────

	const runSettleInput = z.strictObject({
		event: z.enum(['started', 'updated', 'stopped']),
		run: z.unknown(),
		retentionDays: z.optional(z.int().check(z.minimum(1), z.maximum(3_650))),
		prunedSessions: z.optional(z.array(z.string().check(z.minLength(1), z.maxLength(64)))),
	});
	const runSettle = kit.define<typeof runSettleInput, { run: RunV1; skipped?: boolean }>({
		name: RUN_SETTLE,
		description: "The kernel's durable record of a run lifecycle transition (boot-only)",
		category: 'copilot',
		mutation: true,
		executionTime: 'fast',
		input: runSettleInput,
		jsonSchema: { type: 'object' } as unknown as JsonSchema,
		async handler(input, context) {
			const incoming = input.run as RunV1;
			if (!incoming || typeof incoming !== 'object' || !RUN_ID.test(incoming.id)) {
				return fail(
					'VALIDATION_ERROR',
					'run-settle requires a valid RunV1 record',
					'Only the kernel calls run-settle'
				);
			}
			const outcome = await serial(incoming.id, async () => {
				const existing = await store.get<RunV1>(RUN_TABLE, incoming.id);
				// `'stopped'` is strictly terminal for ALL settle events (including `'started'` racing with `run-stop`).
				if (existing?.state === 'stopped') {
					return { ok: true as const, stored: existing, skipped: true };
				}
				// Never recreate an evicted/missing run row past `RUN_CAP` on a non-`'started'` settle.
				if (!existing && input.event !== 'started') {
					return { ok: true as const, stored: incoming, skipped: true };
				}
				if (input.event === 'started' && !existing) {
					const activeCount = await countActiveRuns(incoming.id);
					if (activeCount >= RUN_CAP) {
						return { ok: false as const, error: activeCapFailure() };
					}
				}
				const sharedProjects = existing
					? [...existing.sharedProjects]
					: [...(incoming.sharedProjects ?? [])];
				const cloned = structuredClone(incoming);
				const safeError =
					cloned.state === 'failed' ? sanitizeErrorCode(cloned.errorCode) : undefined;
				const next: RunV1 = {
					...cloned,
					sharedProjects,
					calls: sanitizeRunCalls(cloned.calls ?? [], sanitizeOpts),
					...(safeError !== undefined ? { errorCode: safeError } : {}),
				};
				if (safeError === undefined) delete next.errorCode;
				if (existing) await store.update(RUN_TABLE, next.id, next as never);
				else await store.create(RUN_TABLE, next as never);
				if (input.event === 'started') {
					await pruneRuns(kit.callNow(context), input.retentionDays, input.prunedSessions);
				}
				return { ok: true as const, stored: next, skipped: false };
			});
			if (!outcome.ok) return outcome.error;
			if (!outcome.skipped) {
				const busKind: RunBusNote['kind'] =
					input.event === 'started'
						? 'run-started'
						: input.event === 'stopped'
							? 'run-stopped'
							: 'run-updated';
				const targetProject = outcome.stored.scope.project ?? outcome.stored.sharedProjects[0];
				noteRunEvent(context, {
					kind: busKind,
					run: outcome.stored.id,
					person: outcome.stored.person,
					...(outcome.stored.sponsor !== undefined ? { sponsor: outcome.stored.sponsor } : {}),
					...(targetProject !== undefined ? { project: targetProject } : {}),
				});
			}
			return kit.success({
				run: structuredClone(outcome.stored),
				...(outcome.skipped ? { skipped: true } : {}),
			});
		},
	});

	// ─── `run-list` (9.8) ────────────────────────────────────────────────────

	const listInput = z.strictObject({
		project: z.optional(z.string().check(z.minLength(1), z.maxLength(256))),
		kind: z.optional(z.enum([...RUN_KINDS] as [RunKindV1, ...RunKindV1[]])),
		state: z.optional(z.enum([...RUN_STATES] as [RunStateV1, ...RunStateV1[]])),
		shared: z.optional(z.boolean()),
		limit: z.optional(z.int().check(z.minimum(1), z.maximum(100))),
		cursor: z.optional(z.string().check(z.minLength(1), z.maxLength(128))),
	});
	const runList = kit.define<typeof listInput, { runs: RunSummaryV1[]; nextCursor?: string }>({
		name: 'run-list',
		title: 'List runs',
		description:
			'List copilot turn and specialist delegation runs you own or that are shared in projects you can enter',
		category: 'copilot',
		mutation: false,
		executionTime: 'fast',
		input: listInput,
		jsonSchema: {
			type: 'object',
			properties: {
				project: { type: 'string', minLength: 1, maxLength: 256 },
				kind: { type: 'string', enum: [...RUN_KINDS] },
				state: { type: 'string', enum: [...RUN_STATES] },
				shared: { type: 'boolean' },
				limit: { type: 'integer', minimum: 1, maximum: 100 },
				cursor: { type: 'string', minLength: 1, maxLength: 128 },
			},
			additionalProperties: false,
		} as unknown as JsonSchema,
		async handler(input, context) {
			let cursorAt: number | undefined;
			let cursorId: string | undefined;
			if (input.cursor !== undefined) {
				const parsed = CURSOR_PATTERN.exec(input.cursor);
				if (!parsed) {
					return fail(
						'VALIDATION_ERROR',
						'Invalid run-list cursor',
						'Pass the nextCursor returned by a previous run-list call, or omit cursor'
					);
				}
				cursorAt = Number(parsed[1]);
				cursorId = parsed[2] as string;
			}
			let projectId: string | undefined;
			if (input.project !== undefined) {
				const resolved = deps.resolveProject?.(input.project);
				if (
					resolved === undefined ||
					deps.allows?.(context.actor, { workspace: deps.workspace, project: resolved }) === false
				) {
					return kit.projectNotFound();
				}
				projectId = resolved;
			}
			const person = kit.personOf(context);
			const listed = await store.list<RunV1>(RUN_TABLE);
			const visible: Array<{ row: RunV1; isRunOwner: boolean; sharedProjects: string[] }> = [];
			for (const row of listed.data) {
				if (row.scope?.workspace !== deps.workspace) continue;
				const isRunOwner = isOwnRunForCaller(row, person, context.actor);
				const sharedProjects = visibleSharedFor(row, context.actor, isRunOwner);
				if (!isRunOwner && sharedProjects.length === 0) continue;
				if (input.kind !== undefined && row.kind !== input.kind) continue;
				if (input.state !== undefined && row.state !== input.state) continue;
				if (input.shared === true) {
					if (sharedProjects.length === 0) continue;
					if (projectId !== undefined && !sharedProjects.includes(projectId)) continue;
				} else if (input.shared === false) {
					if (sharedProjects.length > 0) continue;
					if (projectId !== undefined && (!isRunOwner || row.scope.project !== projectId)) continue;
				} else if (projectId !== undefined) {
					const matches = isRunOwner
						? row.scope.project === projectId || sharedProjects.includes(projectId)
						: sharedProjects.includes(projectId);
					if (!matches) continue;
				}
				visible.push({ row, isRunOwner, sharedProjects });
			}
			// Phase 7's automation runs (13.2): the caller's own, never shared, merged by `startedAt`.
			if (input.shared !== true && (input.kind === undefined || input.kind === 'automation'))
				for (const row of (await deps.automations?.runs(person)) ?? []) {
					if (input.state !== undefined && row.state !== input.state) continue;
					if (projectId !== undefined && row.scope.project !== projectId) continue;
					if (deps.allows?.(context.actor, row.scope) === false) continue;
					if (!isOwnRunForCaller(row, person, context.actor)) continue;
					visible.push({ row, isRunOwner: true, sharedProjects: [] });
				}
			visible.sort(
				(a, b) =>
					b.row.startedAt - a.row.startedAt ||
					(b.row.id < a.row.id ? -1 : b.row.id > a.row.id ? 1 : 0)
			);
			const afterCursor =
				cursorAt !== undefined && cursorId !== undefined
					? visible.filter(
							({ row }) =>
								row.startedAt < cursorAt || (row.startedAt === cursorAt && row.id < cursorId)
						)
					: visible;
			const limit = input.limit ?? 25;
			const page = afterCursor.slice(0, limit);
			const hasMore = afterCursor.length > limit;
			const last = page.at(-1)?.row;
			const runs: RunSummaryV1[] = page.map(({ row, isRunOwner, sharedProjects }) => ({
				id: row.id,
				kind: row.kind,
				state: row.state,
				actor: isRunOwner ? row.actor : viewerActorLabel(row.actor),
				...(row.specialist !== undefined ? { specialist: row.specialist } : {}),
				...(isRunOwner ? { scope: structuredClone(row.scope) } : {}),
				sharedProjects,
				startedAt: row.startedAt,
				updatedAt: row.updatedAt,
				...(row.finishedAt !== undefined ? { finishedAt: row.finishedAt } : {}),
				...(row.stopReason !== undefined ? { stopReason: row.stopReason } : {}),
			}));
			return kit.success({
				runs,
				...(hasMore && last ? { nextCursor: `v1.${last.startedAt}.${last.id}` } : {}),
			});
		},
	});

	// ─── `run-get` (9.8) ─────────────────────────────────────────────────────

	const runRef = z.string().check(z.minLength(1), z.maxLength(64));
	const RUN_REF_FIELD = { type: 'string' as const, minLength: 1, maxLength: 64 };
	const runRefInput = z.strictObject({
		run: runRef,
	});
	const RUN_REF_JSON: JsonSchema = {
		type: 'object',
		properties: {
			run: RUN_REF_FIELD,
		},
		required: ['run'],
		additionalProperties: false,
	};

	async function canSeeParentRun(
		parentRunId: string | undefined,
		person: string,
		actor: CommandContext['actor']
	): Promise<boolean> {
		if (parentRunId === undefined) return false;
		const parentRow = await store.get<RunV1>(RUN_TABLE, parentRunId);
		if (!parentRow || parentRow.scope?.workspace !== deps.workspace) return false;
		return (
			isOwnRunForCaller(parentRow, person, actor) ||
			visibleSharedFor(parentRow, actor, false).length > 0
		);
	}

	const runGet = kit.define<typeof runRefInput, { run: RunOwnerViewV1 | RunViewerViewV1 }>({
		name: 'run-get',
		title: 'Get a run',
		description:
			'Inspect a copilot turn or specialist delegation run summary, budget, spent counts, calls and taint sources',
		category: 'copilot',
		mutation: false,
		executionTime: 'fast',
		input: runRefInput,
		jsonSchema: RUN_REF_JSON,
		async handler(input, context) {
			const row = await store.get<RunV1>(RUN_TABLE, input.run);
			const person = kit.personOf(context);
			if (!row || row.scope?.workspace !== deps.workspace) {
				// An automation's run (13.2), its owner's alone.
				const automated = await automationRun(input.run, person, context);
				return automated ? kit.success({ run: automated }) : runNotFound(input.run);
			}
			const isRunOwner = isOwnRunForCaller(row, person, context.actor);
			if (isRunOwner) {
				const ownerView = structuredClone(row);
				if (isScopedAgentMember(context.actor)) {
					ownerView.sharedProjects = visibleSharedFor(row, context.actor, true);
				}
				if (
					context.actor?.kind !== 'human' &&
					ownerView.parentRun !== undefined &&
					!(await canSeeParentRun(ownerView.parentRun, person, context.actor))
				) {
					delete ownerView.parentRun;
				}
				return kit.success({ run: ownerView });
			}
			const sharedProjects = visibleSharedFor(row, context.actor, false);
			if (sharedProjects.length === 0) return runNotFound(input.run);
			const includeParent = await canSeeParentRun(row.parentRun, person, context.actor);
			const viewerView: RunViewerViewV1 = {
				id: row.id,
				kind: row.kind,
				state: row.state,
				actor: viewerActorLabel(row.actor),
				person: deps.provider ? 'human:person' : 'local',
				...(row.specialist !== undefined ? { specialist: row.specialist } : {}),
				sharedProjects,
				...(row.parentRun !== undefined && includeParent ? { parentRun: row.parentRun } : {}),
				budget: structuredClone(row.budget),
				spent: structuredClone(row.spent),
				calls: structuredClone(row.calls),
				taintSources: [...row.taintSources],
				startedAt: row.startedAt,
				updatedAt: row.updatedAt,
				...(row.finishedAt !== undefined ? { finishedAt: row.finishedAt } : {}),
				...(row.stopReason !== undefined ? { stopReason: row.stopReason } : {}),
				...(row.errorCode !== undefined ? { errorCode: row.errorCode } : {}),
			};
			return kit.success({ run: viewerView });
		},
	});

	// ─── `run-share` (9.8, HUMAN_COMMANDS) ───────────────────────────────────

	const shareInput = z.strictObject({
		run: runRef,
		project: z.string().check(z.minLength(1), z.maxLength(256)),
		unshare: z.optional(z.boolean()),
	});
	const runShare = kit.define<typeof shareInput, { run: string; sharedProjects: string[] }>({
		name: 'run-share',
		title: 'Share a run in a project',
		description: 'Share or unshare a run summary into a project you can enter',
		category: 'copilot',
		mutation: true,
		executionTime: 'fast',
		input: shareInput,
		jsonSchema: {
			type: 'object',
			properties: {
				run: RUN_REF_FIELD,
				project: { type: 'string', minLength: 1, maxLength: 256 },
				unshare: { type: 'boolean' },
			},
			required: ['run', 'project'],
			additionalProperties: false,
		} as unknown as JsonSchema,
		async handler(input, context) {
			if (!isHumanContext(context)) {
				return fail(
					'HUMAN_REQUIRED',
					'Only a person may share or unshare a run',
					'Ask the person to run run-share'
				);
			}
			const automated = await automationRefusal(input.run, context, false);
			if (automated) return automated;
			const barrier = stopInFlight.get(input.run);
			if (barrier) await barrier;
			const person = kit.personOf(context);
			const now = kit.callNow(context);
			const outcome = await serial(input.run, async () => {
				const row = await store.get<RunV1>(RUN_TABLE, input.run);
				if (!row || row.scope?.workspace !== deps.workspace || !isOwnerOfRun(row, person)) {
					return { ok: false as const, error: runNotFound(input.run) };
				}
				const projectId = deps.resolveProject?.(input.project);
				if (
					projectId === undefined ||
					(input.unshare !== true && deps.isProjectActive?.(projectId) === false) ||
					deps.allows?.(context.actor, { workspace: deps.workspace, project: projectId }) === false
				) {
					return { ok: false as const, error: kit.projectNotFound() };
				}
				const nextShared =
					input.unshare === true
						? row.sharedProjects.filter((id) => id !== projectId)
						: row.sharedProjects.includes(projectId)
							? [...row.sharedProjects]
							: [...row.sharedProjects, projectId];
				const updated: RunV1 = { ...row, sharedProjects: nextShared, updatedAt: now };
				await store.update(RUN_TABLE, updated.id, updated as never);
				return { ok: true as const, updated, projectId };
			});
			if (!outcome.ok) return outcome.error;
			noteRunEvent(context, {
				kind: 'run-shared',
				run: outcome.updated.id,
				person: outcome.updated.person,
				...(outcome.updated.sponsor !== undefined ? { sponsor: outcome.updated.sponsor } : {}),
				project: outcome.projectId,
			});
			return kit.success({
				run: outcome.updated.id,
				sharedProjects: [...outcome.updated.sharedProjects],
			});
		},
	});

	// ─── `run-stop` (9.8, HUMAN_COMMANDS, D181) ──────────────────────────────

	const runStop = kit.define<
		typeof runRefInput,
		{
			run: string;
			state: 'stopped';
			stopReason: 'user-stopped';
			withdrawnConfirmations: number;
		}
	>({
		name: 'run-stop',
		title: 'Stop a running run',
		description:
			'Stop an active copilot turn or specialist delegation run immediately and withdraw its pending confirmations',
		category: 'copilot',
		mutation: true,
		executionTime: 'fast',
		input: runRefInput,
		jsonSchema: RUN_REF_JSON,
		async handler(input, context) {
			if (!isHumanContext(context)) {
				return fail(
					'HUMAN_REQUIRED',
					'Only a person may stop a run',
					'Ask the person to run run-stop'
				);
			}
			const automated = await automationRefusal(input.run, context, true);
			if (automated) return automated;
			const person = kit.personOf(context);
			const now = kit.callNow(context);
			// Serialize concurrent `run-stop` calls on the same run BEFORE reading `row.state`, and keep every
			// `await` inside `try/finally` so a read/write error can never leak any stop lock or barrier (9.8).
			const releaseLock = await acquireStopLock(input.run);
			const releaseBarriers: Array<() => void> = [releaseLock];
			let onStopSuccess: (() => void) | undefined;
			let onStopError: (() => void) | undefined;
			let stopSucceeded = false;
			let finalOutcome:
				| {
						stoppedRun: RunV1;
						stoppedChildren: RunV1[];
						withdrawnConfirmations: number;
				  }
				| undefined;

			const runNotActive = (id: string, state?: string) =>
				fail(
					'RUN_NOT_ACTIVE',
					`Run '${id}' is already in terminal state '${state ?? 'done'}'`,
					'Only running or waiting runs can be stopped'
				);
			const patchLiveRun = async (
				target: RunV1,
				livePatch: { calls: RunCallSummaryV1[]; spent: RunV1['spent']; taintSources: string[] }
			): Promise<CommandResult<never> | undefined> => {
				if (!runSnapshotChanged(target, livePatch)) return undefined;
				const snapRes = await deps.runBoot(RUN_SETTLE, {
					event: 'updated',
					run: { ...structuredClone(target), ...livePatch, updatedAt: now },
				});
				return snapRes.success ? undefined : (snapRes as CommandResult<never>);
			};
			const dlgPatchOf = (target: RunV1, snap: CopilotDelegationV1) => ({
				calls: summarizeCalls(snap.calls, sanitizeOpts),
				spent: { ...snap.spent },
				taintSources: [...new Set([...target.taintSources, ...snap.inheritedTaint, ...snap.taint])],
			});

			try {
				await waitStartupsForRun(input.run);
				const initial = await serial(input.run, async () => {
					const row = await store.get<RunV1>(RUN_TABLE, input.run);
					if (!row || row.scope?.workspace !== deps.workspace) {
						return { ok: false as const, error: runNotFound(input.run) };
					}
					const isRunOwner = isOwnerOfRun(row, person);
					const sharedVisible = isRunOwner ? [] : visibleSharedFor(row, context.actor, false);
					if (!isRunOwner && sharedVisible.length === 0) {
						return { ok: false as const, error: runNotFound(input.run) };
					}
					// D181: shared-project collaborator who is neither owner, sponsor, nor workspace owner gets RUN_STOP_FORBIDDEN.
					if (!isRunOwner && !isWorkspaceOwner(person, context)) {
						return {
							ok: false as const,
							error: fail(
								'RUN_STOP_FORBIDDEN',
								'Only the run owner, sponsor, or a workspace owner may stop a shared run',
								'Ask the run owner or a workspace owner to stop it'
							),
						};
					}
					if (TERMINAL_STATES.has(row.state)) {
						return { ok: false as const, error: runNotActive(row.id, row.state) };
					}
					authorizedStops.add(row.id);
					releaseBarriers.push(() => authorizedStops.delete(row.id));
					return { ok: true as const, row };
				});
				if (!initial.ok) return initial.error;

				let row = initial.row;
				const waitSettling: Promise<unknown>[] = [];
				let turnSnapshot: StoppedTurnSnapshot | undefined;
				let childSnapshots: ReadonlyMap<string, CopilotDelegationV1> = new Map();
				let dlgRecord: CopilotDelegationV1 | undefined;
				let directTurn = false;
				let activeChildren: RunV1[] = [];

				if (row.kind === 'copilot-turn') {
					// Await any in-flight child delegation startup batch so both the child run AND its backing
					// `copilot-delegation` row are visible and transition to `'stopped'` together (9.8).
					await waitStartupsForParent(row.id, row.session, row.turn);
					const refreshed = await store.get<RunV1>(RUN_TABLE, row.id);
					if (!refreshed || TERMINAL_STATES.has(refreshed.state)) {
						return runNotActive(row.id, refreshed?.state);
					}
					row = refreshed;
					// Read active children BEFORE cancelling live handles so a store read error leaves both barriers
					// and live handles clean for retry.
					const allRuns = (await store.list<RunV1>(RUN_TABLE)).data;
					activeChildren = allRuns
						.filter(
							(candidate) =>
								candidate.scope?.workspace === deps.workspace &&
								candidate.kind === 'delegation' &&
								candidate.parentRun === row.id &&
								!TERMINAL_STATES.has(candidate.state)
						)
						.sort((a, b) => cmpId(a.id, b.id));
					for (const child of activeChildren) {
						releaseBarriers.push(await acquireStopLock(child.id));
						authorizedStops.add(child.id);
						releaseBarriers.push(() => authorizedStops.delete(child.id));
					}
					const stopped = ctx.stopTurnForRunStop(row.session, row.turn, now);
					turnSnapshot = stopped.snapshot;
					childSnapshots = stopped.childSnapshots;
					waitSettling.push(...stopped.waitSettling);
				} else {
					const stopped = ctx.stopDelegationForRunStop(row.delegation, row.session, row.turn, now);
					directTurn = stopped.directTurn;
					dlgRecord = stopped.record;
					turnSnapshot = stopped.turnSnapshot;
					onStopSuccess = stopped.onStopSuccess;
					onStopError = stopped.onStopError;
					if (stopped.waitSettling) waitSettling.push(stopped.waitSettling);
				}

				// Phase 2: strict lock order — FIRST await any in-flight waiting settle (BEFORE setting
				// `stopInFlight`, eliminating any AB/BA deadlock), THEN acquire `stopInFlight` to block only
				// new `settleRun`/`run-share` calls, THEN re-read durable rows before patching & writing.
				if (waitSettling.length > 0) await Promise.allSettled(waitSettling);
				releaseBarriers.push(acquireStopBarrier(row.id));
				for (const child of activeChildren) releaseBarriers.push(acquireStopBarrier(child.id));
				const postWaitRow = await store.get<RunV1>(RUN_TABLE, row.id);
				if (!postWaitRow || TERMINAL_STATES.has(postWaitRow.state)) {
					return runNotActive(row.id, postWaitRow?.state);
				}
				row = postWaitRow;
				if (activeChildren.length > 0) {
					const freshChildren: RunV1[] = [];
					for (const child of activeChildren) {
						const fresh = await store.get<RunV1>(RUN_TABLE, child.id);
						if (fresh && !TERMINAL_STATES.has(fresh.state)) freshChildren.push(fresh);
					}
					activeChildren = freshChildren;
				}

				if (row.kind === 'copilot-turn') {
					const serverIds = new Set<string>();
					for (const id of turnSnapshot?.pendingIds ?? []) {
						if (id.startsWith('sntf_')) serverIds.add(id);
					}
					for (const call of turnSnapshot?.calls ?? []) {
						if (typeof call.notification === 'string' && call.notification.startsWith('sntf_')) {
							serverIds.add(call.notification);
						}
					}
					const persistedTurn = await store.get<CopilotTurnV1 & { id: string }>(
						ctx.turnTable,
						ctx.turnId(row.session, row.turn)
					);
					for (const call of persistedTurn?.calls ?? []) {
						if (typeof call.notification === 'string' && call.notification.startsWith('sntf_')) {
							serverIds.add(call.notification);
						}
					}
					if (serverIds.size > 0) {
						await ctx.withdrawServer?.(row.session, row.turn, serverIds);
					}
				}

				if (row.kind === 'copilot-turn' && turnSnapshot) {
					const liveTaint = [
						...new Set([...row.taintSources, ...((await ctx.taintSourcesOf?.(row.session)) ?? [])]),
					];
					const err = await patchLiveRun(row, {
						calls: summarizeCalls(turnSnapshot.calls, sanitizeOpts),
						spent: {
							calls: turnSnapshot.spent.calls,
							rounds: turnSnapshot.spent.rounds,
							inputTokens: turnSnapshot.spent.usage.inputTokens,
							outputTokens: turnSnapshot.spent.usage.outputTokens,
							seconds: Number((turnSnapshot.spent.elapsedMs / 1000).toFixed(3)),
						},
						taintSources: liveTaint,
					});
					if (err) return err;
				} else if (row.kind === 'delegation' && dlgRecord) {
					const err = await patchLiveRun(row, dlgPatchOf(row, dlgRecord));
					if (err) return err;
				}

				for (const child of activeChildren) {
					const snap = child.delegation ? childSnapshots.get(child.delegation) : undefined;
					if (!snap) continue;
					const err = await patchLiveRun(child, dlgPatchOf(child, snap));
					if (err) return err;
				}

				// Phase 3: persist terminal `'stopped'` state on run, children, backing rows, and withdraw confirmations.
				finalOutcome = await serial(input.run, async () => {
					const latestRow = (await store.get<RunV1>(RUN_TABLE, row.id)) ?? row;
					const stoppedChildren: RunV1[] = [];
					const stopTurnRow = async (session: string, turn: number) => {
						const turnRowId = ctx.turnId(session, turn);
						const turnRow = await store.get<CopilotTurnV1 & { id: string }>(
							ctx.turnTable,
							turnRowId
						);
						if (turnRow && (turnRow.state === 'running' || turnRow.state === 'waiting')) {
							await store.update(ctx.turnTable, turnRowId, {
								...turnRow,
								...(turnSnapshot ? { calls: turnSnapshot.calls, usage: turnSnapshot.usage } : {}),
								state: 'stopped',
								stoppedBy: 'person',
							} as never);
						}
					};

					if (latestRow.kind === 'copilot-turn') {
						for (const child of activeChildren) {
							const stoppedChild = await serial(child.id, async () => {
								const latest = await store.get<RunV1>(RUN_TABLE, child.id);
								if (!latest || TERMINAL_STATES.has(latest.state)) return undefined;
								const nextChild: RunV1 = {
									...latest,
									state: 'stopped',
									stopReason: 'parent-stopped',
									updatedAt: now,
									finishedAt: now,
								};
								await store.update(RUN_TABLE, nextChild.id, nextChild as never);
								if (latest.delegation) {
									const dlg =
										childSnapshots.get(latest.delegation) ??
										(await store.get<CopilotDelegationV1>(
											COPILOT_DELEGATION_TABLE,
											latest.delegation
										));
									if (dlg) {
										await ctx.stopDelegationRow(latest.session, {
											...dlg,
											state: 'stopped',
											stopReason: 'parent-stopped',
											finishedAt: now,
										});
									}
								}
								return nextChild;
							});
							if (stoppedChild) stoppedChildren.push(stoppedChild);
						}
						await stopTurnRow(latestRow.session, latestRow.turn);
					} else {
						if (latestRow.delegation) {
							const dlg =
								dlgRecord ??
								(await store.get<CopilotDelegationV1>(
									COPILOT_DELEGATION_TABLE,
									latestRow.delegation
								));
							if (dlg) {
								await ctx.stopDelegationRow(latestRow.session, {
									...dlg,
									state: 'stopped',
									stopReason: 'user-stopped',
									finishedAt: now,
								});
							}
						}
						if (directTurn || latestRow.parentRun === undefined) {
							await stopTurnRow(latestRow.session, latestRow.turn);
						}
					}

					const stoppedRun: RunV1 = {
						...latestRow,
						state: 'stopped',
						stopReason: 'user-stopped',
						updatedAt: now,
						finishedAt: now,
					};
					await store.update(RUN_TABLE, stoppedRun.id, stoppedRun as never);
					const withdrawnConfirmations =
						(await deps.withdraw?.(
							context,
							latestRow.kind === 'copilot-turn'
								? { session: latestRow.session, turn: latestRow.turn }
								: {
										session: latestRow.session,
										turn: latestRow.turn,
										...(latestRow.delegation !== undefined
											? { delegation: latestRow.delegation }
											: {}),
									},
							latestRow.person
						)) ?? 0;
					return { stoppedRun, stoppedChildren, withdrawnConfirmations };
				});
				stopSucceeded = true;

				// Emit compact, bounded bus notes (no sharedProjects array or redundant scope object, staying well under 4 KB).
				const mainProject =
					finalOutcome.stoppedRun.scope.project ?? finalOutcome.stoppedRun.sharedProjects[0];
				noteRunEvent(context, {
					kind: 'run-stopped',
					run: finalOutcome.stoppedRun.id,
					...(mainProject !== undefined ? { project: mainProject } : {}),
				});
				for (const child of finalOutcome.stoppedChildren) {
					const childProject = child.scope.project ?? child.sharedProjects[0];
					noteRunEvent(context, {
						kind: 'run-stopped',
						run: child.id,
						...(childProject !== undefined ? { project: childProject } : {}),
					});
				}
			} finally {
				for (let i = releaseBarriers.length - 1; i >= 0; i -= 1) releaseBarriers[i]?.();
				// Resume parent ONLY when durable stop writes & withdrawals succeeded; on error only decrement `stoppingChildren`.
				if (stopSucceeded) onStopSuccess?.();
				else onStopError?.();
			}

			return kit.success({
				run: finalOutcome.stoppedRun.id,
				state: 'stopped' as const,
				stopReason: 'user-stopped' as const,
				withdrawnConfirmations: finalOutcome.withdrawnConfirmations,
			});
		},
	});

	return {
		commands: [runList, runGet, runShare, runStop] as unknown as ZodCommandDefinition[],
		bootOnly: [runSettle] as unknown as ZodCommandDefinition[],
		sanitizeOpts,
		canAdmitRun,
		reserveRunSlot,
		activeCapFailure,
		beginStartup,
		hasPendingStop,
		isStopAuthorized,
		waitStop,
		newRunId: (context?: CommandContext) => `run_${randomHex16(context)}`,
		recordStarted: (run: RunV1) => settleRun('started', run),
		recordUpdated: (run: RunV1) => settleRun('updated', run),
		recordStopped: (run: RunV1) => settleRun('stopped', run),
		pruneRuns,
		/** Phase 7's automation runs keep a call's code as a turn's do (9.8): an app's own words never reach one. */
		sanitizeCode: (command: string, code: string | undefined) =>
			sanitizeErrorCode(code, deps.isMounted(command)),
	};
}

export type RunManager = ReturnType<typeof createRunManager>;
