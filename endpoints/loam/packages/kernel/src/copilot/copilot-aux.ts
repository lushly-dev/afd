/**
 * @fileoverview Auxiliary copilot commands (`copilot-session-list`, `copilot-provider-list`,
 * `approval-health-get`, `copilot-port-refuse`, `copilot-turn-settle`), kept apart from `commands.ts`
 * so `commands.ts` stays well under the file-size ceiling. Lives in the `late-copilot` chunk.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import { runBatch, type TypedBatchOperation } from '@lushly-dev/local-db';
import type { AppSpecialistRuntimeV1 } from '../apps-runtime.js';
import type { ScopeV1 } from '../scope/records.js';
import type { DirectTurnOps } from './delegate-command.js';
import {
	stoppedDelegationContinuation,
	upsertTurnDelegationSummary,
} from './delegation-helpers.js';
import type { DelegationManager, TurnDelegationHandle } from './delegations.js';
import type { CopilotDeps } from './deps.js';
import { type Enforcement, SUGGESTION_ID, SUGGESTION_TABLE, type SuggestionV1 } from './enforce.js';
import type { ApprovalHealthV1, Health } from './health.js';
import { listTools } from './labels.js';
import { CHROME_ONLY, SUGGESTIONS } from './pending.js';
import { buildTurnRun, type RunManager, type SettleRunOutcome } from './runs.js';
import type {
	CopilotAgentCapabilityV1,
	CopilotConfirmationCardV1,
	CopilotDelegationV1,
	CopilotProviderV1,
	CopilotSessionV1,
	CopilotSuggestionCardV1,
	CopilotTurnLimitsV1,
	CopilotTurnV1,
	ToolDescriptorV1,
} from './types.js';

/** Wrap an agent capability so a direct delegation run can only journal port refusals, never dispatch parent commands (9.5). */
export function directDelegationRefusalCapability(
	refuse: CopilotAgentCapabilityV1['refuse']
): CopilotAgentCapabilityV1 {
	const deny = (key: string) =>
		refuse('Parent agent dispatch is refused during a direct delegation run', [key]);
	return {
		refuse,
		call: () => deny('call'),
		listCommands: async () => [],
		confirmation: () => deny('confirmation'),
		unit: () => deny('unit'),
		composing: () => undefined,
		delegateBegin: async () => ({
			ok: false,
			error: {
				code: 'COPILOT_PORT_REFUSED',
				message: 'Parent agent dispatch is refused during a direct delegation run',
			},
		}),
	};
}

/** Build the withdrawal payload for `copilot-turn-settle` (3.5, 9.5). */
export const withdrawalOf = (
	session: CopilotSessionV1,
	pending: ReadonlyMap<string, number>,
	extraIds: readonly string[] = []
) => ({
	person: session.person,
	ids: [...new Set([...pending.keys(), ...extraIds])],
});

/** Turn history formatted for `ContextMessageV1[]` (3.5). */
export const historyOf = (turns: readonly CopilotTurnV1[]) =>
	turns.flatMap((earlier) => [
		{ role: 'user' as const, text: earlier.text },
		...(earlier.reply ? [{ role: 'assistant' as const, text: earlier.reply }] : []),
	]);

export const newCopilotSessionId = (context: CommandContext): string => {
	const hex = () =>
		Math.floor((context.random?.next() ?? Math.random()) * 0x100000000)
			.toString(16)
			.padStart(8, '0');
	return `cps_${hex()}${hex()}`;
};

export const copilotScopeOf = (context: CommandContext): { project?: string } => {
	const project = (context as { scope?: ScopeV1 }).scope?.project;
	return project ? { project } : {};
};

/**
 * 4.5's list: agent commands (app/mounted before shell so installed tools stay within TOOLS_MAX = 128). A profile's own
 * tools come first (phase 7's section 8: a builder session's `BUILDER_TOOLS`), then the shell's `automation-*` commands
 * (#4720) so deployments past the 128-tool cap keep them visible, and `drops` leaves out what the session may not list.
 * Past the cap, whole apps give way to their specialists (`apps/specialists.ts`' `giveWay`, #5634), so their commands
 * stay in reach, where the list would have ended before the last ones.
 */
export function buildCopilotTools(
	deps: CopilotDeps,
	toolsMax: number,
	specialists: ReadonlyArray<Pick<AppSpecialistRuntimeV1, 'tools' | 'pack'>> = [],
	drops: (name: string) => boolean = () => false,
	first: readonly string[] = []
): ToolDescriptorV1[] {
	const rank = (name: string) =>
		first.includes(name)
			? 0
			: deps.instanceOf(name) === undefined
				? name.startsWith('automation-') || name === 'event-list'
					? 1
					: 3
				: 2;
	const ordered = [...deps.agentCommands()].sort((a, b) => rank(a.name) - rank(b.name));
	const listed = listTools(
		ordered,
		(name) =>
			deps.internal(name) ||
			deps.humanOnly(name) ||
			name.startsWith('auth-') ||
			name.startsWith('confirmation-') ||
			(!deps.provider &&
				(name === 'member-list' || name === 'agent-member-list' || name === 'agent-member-get')) ||
			CHROME_ONLY.includes(name) ||
			drops(name),
		(name) => (deps.isMounted(name) ? (deps.mountOf?.(name) ?? null) : undefined),
		Number.POSITIVE_INFINITY
	);
	const max = Math.max(1, toolsMax - 1 - specialists.length);
	return (deps.giveWay?.(listed, specialists, max, first) ?? listed).slice(0, max);
}

/** A turn's spending across its runs (4.4). */
export interface CopilotSpent {
	calls: number;
	rounds: number;
	/** Its unit composers' output tokens, within `usage` (7.3). */
	unitOutput?: number;
	elapsedMs: number;
	usage: { inputTokens: number; outputTokens: number };
}

/** One turn while it runs: what 3.4 records, kept in memory until it settles. */
export interface CopilotRunning {
	turn: CopilotTurnV1;
	session: CopilotSessionV1;
	controller: AbortController;
	revoked: boolean;
	settled: Promise<CopilotTurnV1>;
	resolve(turn: CopilotTurnV1): void;
	timer?: ReturnType<typeof setTimeout>;
	/** What the turn spent before this run: a continuation keeps the turn's limits (3.5, 4.4). */
	spent: CopilotSpent;
	/** Effective `copilot.turn.*` limits snapshotted when the turn started (4.4 / 9.5). */
	limits: CopilotTurnLimitsV1;
	/** When this run started, on the kernel's clock. */
	startedAt: number;
	/** The confirmations this turn raised that may still wait, with their `expiresAt` (3.5). */
	pending: Map<string, number>;
	/** The reply before this run, which a continuation's text follows. */
	replyBefore: string;
	/** Count of delegations launched during this turn (enforced against `copilot.turn.delegations`, 9.5). */
	delegationsStarted: number;
	/** True when this turn was started directly by `copilot-delegate` (no parent chat loop). */
	directDelegation?: boolean;
	/** Durable `RunV1.id` for this `copilot-turn` run (9.8). */
	runId?: string;
	/** Initial start timestamp of this durable run (9.8). */
	runStartedAt?: number;
	/** Set synchronously when `run-stop` stops this turn directly so `finish` skips duplicate `run-settle`. */
	stoppedByRunStop?: boolean;
	/** Synchronous live round/token reader registered by the host runner (`host.ts`, 9.8). */
	readLiveUsage?(): {
		rounds: number;
		usage: { inputTokens: number; outputTokens: number };
		unitOutput: number;
	};
}

/** A turn that waits on the person's answers: it continues, once, when every one of them has ended (3.5). */
export interface CopilotWaiting {
	turn: CopilotTurnV1;
	session: CopilotSessionV1;
	pending: Map<string, number>;
	spent: CopilotSpent;
	/** Effective `copilot.turn.*` limits carried across continuations of this turn. */
	limits: CopilotTurnLimitsV1;
	timer?: ReturnType<typeof setTimeout>;
	checking?: Promise<void>;
	/** The write that made it `waiting`, which an end waits for, so its own write lands last. */
	settling?: Promise<unknown>;
	delegationsStarted?: number;
	directDelegation?: boolean;
	runId?: string;
	runStartedAt?: number;
	stoppedByRunStop?: boolean;
	stoppedDelegations?: string[];
	/** Count of child delegation `run-stop` durable writes in flight; blocks timer/observer resumption until 0. */
	stoppingChildren?: number;
}

/** Live turn counters captured when `run-stop` cancels a running or waiting turn (9.8). */
export interface StoppedTurnSnapshot {
	calls: CopilotTurnV1['calls'];
	usage: CopilotTurnV1['usage'];
	spent: {
		calls: number;
		rounds: number;
		elapsedMs: number;
		usage: { inputTokens: number; outputTokens: number };
	};
	waitSettling?: Promise<unknown>;
	/** Tracked confirmation ids held on the cancelled turn (for server `sntf_*` withdrawal on `run-stop`). */
	pendingIds?: string[];
}

/** Synchronously cancel a live/waiting turn in memory for `run-stop` without side-band `run-settle` (9.8). */
export function cancelTurnMapsForRunStop<
	R extends {
		turn: CopilotTurnV1;
		controller: AbortController;
		revoked: boolean;
		pending: Map<string, number>;
		spent: {
			calls: number;
			rounds: number;
			elapsedMs: number;
			usage: { inputTokens: number; outputTokens: number };
		};
		startedAt: number;
		stoppedByRunStop?: boolean;
		directDelegation?: boolean;
		timer?: ReturnType<typeof setTimeout>;
		readLiveUsage?(): {
			rounds: number;
			usage: { inputTokens: number; outputTokens: number };
			unitOutput: number;
		};
		resolve(turn: CopilotTurnV1): void;
	},
	W extends {
		turn: CopilotTurnV1;
		pending: Map<string, number>;
		spent: {
			calls: number;
			rounds: number;
			elapsedMs: number;
			usage: { inputTokens: number; outputTokens: number };
		};
		settling?: Promise<unknown>;
		stoppedByRunStop?: boolean;
		directDelegation?: boolean;
		timer?: ReturnType<typeof setTimeout>;
	},
>(params: {
	running: Map<string, R>;
	waiting: Map<string, W>;
	sessionId: string;
	seq: number;
	now: number;
	onlyDirect?: boolean;
	endUnits(sessionId: string, seq: number): void;
}): StoppedTurnSnapshot | undefined {
	const { running, waiting, sessionId, seq, now, onlyDirect, endUnits } = params;
	let snapshot: StoppedTurnSnapshot | undefined;
	const live = running.get(sessionId);
	if (live && live.turn.seq === seq && (!onlyDirect || live.directDelegation)) {
		const liveUsage = live.readLiveUsage?.();
		const rounds = Math.max(live.spent.rounds, liveUsage?.rounds ?? 0);
		const usage = {
			inputTokens: Math.max(live.turn.usage.inputTokens, liveUsage?.usage.inputTokens ?? 0),
			outputTokens: Math.max(live.turn.usage.outputTokens, liveUsage?.usage.outputTokens ?? 0),
		};
		live.stoppedByRunStop = true;
		live.revoked = true;
		running.delete(sessionId);
		endUnits(sessionId, seq);
		if (live.timer) clearTimeout(live.timer);
		const elapsedMs = live.spent.elapsedMs + Math.max(0, now - live.startedAt);
		snapshot = {
			calls: structuredClone(live.turn.calls),
			usage: structuredClone(usage),
			spent: {
				calls: live.spent.calls,
				rounds,
				elapsedMs,
				usage: structuredClone(usage),
			},
			pendingIds: [...live.pending.keys()],
		};
		live.controller.abort();
		live.resolve({ ...live.turn, usage, state: 'stopped', stoppedBy: 'person' });
	}
	const held = waiting.get(sessionId);
	if (held && held.turn.seq === seq && (!onlyDirect || held.directDelegation)) {
		held.stoppedByRunStop = true;
		waiting.delete(sessionId);
		if (held.timer) clearTimeout(held.timer);
		const heldPending = [...held.pending.keys()];
		if (snapshot) {
			snapshot = {
				...snapshot,
				pendingIds: [...new Set([...(snapshot.pendingIds ?? []), ...heldPending])],
			};
		} else {
			snapshot = {
				calls: structuredClone(held.turn.calls),
				usage: structuredClone(held.turn.usage),
				spent: structuredClone(held.spent),
				...(held.settling ? { waitSettling: held.settling } : {}),
				pendingIds: heldPending,
			};
		}
	}
	return snapshot;
}

/** Build the `stopTurnForRunStop` and `stopDelegationForRunStop` callbacks for `createRunManager` (9.8). */
export function buildRunStopCallbacks<
	R extends {
		turn: CopilotTurnV1;
		controller: AbortController;
		revoked: boolean;
		pending: Map<string, number>;
		spent: {
			calls: number;
			rounds: number;
			elapsedMs: number;
			usage: { inputTokens: number; outputTokens: number };
		};
		startedAt: number;
		stoppedByRunStop?: boolean;
		directDelegation?: boolean;
		timer?: ReturnType<typeof setTimeout>;
		readLiveUsage?(): {
			rounds: number;
			usage: { inputTokens: number; outputTokens: number };
			unitOutput: number;
		};
		resolve(turn: CopilotTurnV1): void;
	},
	W extends {
		turn: CopilotTurnV1;
		pending: Map<string, number>;
		spent: {
			calls: number;
			rounds: number;
			elapsedMs: number;
			usage: { inputTokens: number; outputTokens: number };
		};
		settling?: Promise<unknown>;
		stoppedByRunStop?: boolean;
		directDelegation?: boolean;
		stoppedDelegations?: string[];
		stoppingChildren?: number;
		timer?: ReturnType<typeof setTimeout>;
	},
>(params: {
	running: Map<string, R>;
	waiting: Map<string, W>;
	delegations: () => DelegationManager;
	endUnits(sessionId: string, seq: number): void;
	check(sessionId: string): Promise<void>;
}) {
	const { running, waiting, delegations, endUnits, check } = params;
	return {
		stopTurnForRunStop(sessionId: string, seq: number, now: number) {
			const dlgRes = delegations().stopTurnDelegationsForRunStop(sessionId, seq, now);
			const snapshot = cancelTurnMapsForRunStop({
				running,
				waiting,
				sessionId,
				seq,
				now,
				endUnits,
			});
			return {
				...(snapshot ? { snapshot } : {}),
				childSnapshots: dlgRes.childSnapshots,
				waitSettling: [
					...dlgRes.waitSettling,
					...(snapshot?.waitSettling ? [snapshot.waitSettling] : []),
				],
			};
		},
		stopDelegationForRunStop(
			delegationId: string | undefined,
			sessionId: string,
			seq: number,
			now: number
		) {
			const res = delegations().stopOneForRunStop(delegationId, sessionId, seq, now);
			let turnSnapshot: StoppedTurnSnapshot | undefined;
			let onStopSuccess: (() => void) | undefined;
			let onStopError: (() => void) | undefined;
			if (res.directTurn) {
				turnSnapshot = cancelTurnMapsForRunStop({
					running,
					waiting,
					sessionId,
					seq,
					now,
					onlyDirect: true,
					endUnits,
				});
			} else {
				const live = running.get(sessionId);
				if (live && live.turn.seq === seq) {
					for (const id of res.pendingIds) live.pending.delete(id);
					if (res.record) upsertTurnDelegationSummary(live.turn, res.record);
				}
				const held = waiting.get(sessionId);
				if (held && held.turn.seq === seq) {
					// Keep `held` ineligible for timer/observer resumption until durable stop writes & withdrawals commit.
					held.stoppingChildren = (held.stoppingChildren ?? 0) + 1;
					const pendingToClear = [...res.pendingIds];
					const stoppedRecord = res.record;
					const stoppedNote =
						res.specialist || res.record
							? stoppedDelegationContinuation(
									res.specialist ?? res.record?.specialist ?? 'specialist'
								)
							: undefined;
					onStopSuccess = () => {
						if (stoppedRecord) upsertTurnDelegationSummary(held.turn, stoppedRecord);
						if (stoppedNote !== undefined) {
							held.stoppedDelegations ??= [];
							held.stoppedDelegations.push(stoppedNote);
						}
						for (const id of pendingToClear) held.pending.delete(id);
						held.stoppingChildren = Math.max(0, (held.stoppingChildren ?? 1) - 1);
						if (waiting.get(sessionId) === held && held.stoppingChildren === 0) {
							void check(sessionId);
						}
					};
					onStopError = () => {
						// Do NOT clear `held.pending` or resume parent while the durable child run remains `'waiting'`.
						held.stoppingChildren = Math.max(0, (held.stoppingChildren ?? 1) - 1);
						if (waiting.get(sessionId) === held && held.stoppingChildren === 0) {
							void check(sessionId);
						}
					};
				}
			}
			if (res.commitWaitingStop || res.rollbackWaitingStop) {
				const prevSuccess = onStopSuccess;
				const prevError = onStopError;
				onStopSuccess = () => {
					res.commitWaitingStop?.();
					prevSuccess?.();
				};
				onStopError = () => {
					res.rollbackWaitingStop?.();
					prevError?.();
				};
			}
			return {
				directTurn: res.directTurn,
				...(res.record ? { record: res.record } : {}),
				...(turnSnapshot ? { turnSnapshot } : {}),
				...(res.waitSettling ? { waitSettling: res.waitSettling } : {}),
				...(onStopSuccess ? { onStopSuccess } : {}),
				...(onStopError ? { onStopError } : {}),
			};
		},
	};
}

/** Clean up durable turn/delegation & run rows left in `'running'` when `run-settle (started)` fails (9.8). */
export async function cleanupFailedStartupRows(params: {
	store: CopilotDeps['store'];
	backingTable: string;
	backingId: string;
	runTable: string;
	runId: string;
	now: number;
}): Promise<void> {
	const { store, backingTable, backingId, runTable, runId, now } = params;
	try {
		const [backing, run] = await Promise.all([
			store.get<{ state?: string } & Record<string, unknown>>(backingTable, backingId),
			store.get<{ state?: string } & Record<string, unknown>>(runTable, runId),
		]);
		const ops: TypedBatchOperation[] = [];
		if (backing?.state === 'running') {
			ops.push({ op: 'remove', table: backingTable, id: backingId });
		}
		if (run?.state === 'running') {
			ops.push({ op: 'remove', table: runTable, id: runId });
		}
		if (ops.length > 0) {
			let batchFailed = false;
			try {
				const { summary } = await runBatch(store, ops);
				if (summary.failed === 0) return;
				batchFailed = true;
			} catch {
				batchFailed = true;
			}
			if (!batchFailed) return;
		}
		if (backing?.state === 'running') {
			await store
				.remove(backingTable, backingId)
				.catch(() =>
					store.update(backingTable, backingId, {
						...backing,
						state: 'failed',
						...(backingTable === 'copilot-delegation' ? { finishedAt: now } : {}),
					} as never)
				)
				.catch(() => {});
		}
		if (run?.state === 'running') {
			await store
				.remove(runTable, runId)
				.catch(() =>
					store.update(runTable, runId, {
						...run,
						state: 'failed',
						updatedAt: now,
						finishedAt: now,
					} as never)
				)
				.catch(() => {});
		}
	} catch {
		// Best-effort startup rollback; never mask the original start-settle error.
	}
}

/** Run `recordStarted` and roll back durable `'running'` rows on any failure or thrown error (9.8). */
export async function recordStartOrCleanup(params: {
	recordStarted(): Promise<SettleRunOutcome | undefined>;
	store: CopilotDeps['store'];
	backingTable: string;
	backingId: string;
	runTable: string;
	runId: string;
	now(): number;
}): Promise<SettleRunOutcome | undefined> {
	const rollback = () =>
		cleanupFailedStartupRows({
			store: params.store,
			backingTable: params.backingTable,
			backingId: params.backingId,
			runTable: params.runTable,
			runId: params.runId,
			now: params.now(),
		});
	let outcome: SettleRunOutcome | undefined;
	try {
		outcome = await params.recordStarted();
	} catch (error) {
		await rollback();
		throw error;
	}
	if (outcome && !outcome.ok) await rollback();
	return outcome;
}

/** Persist a turn's durable `RunV1` transition through `runs` and surface any persistence failure (9.8). */
export async function syncTurnRunWith(params: {
	runs: RunManager;
	workspace: string;
	taintSourcesOf(session: string): Promise<string[]>;
	now(): number;
	session: CopilotSessionV1;
	turn: CopilotTurnV1;
	runId: string;
	startedAt: number;
	limits: CopilotTurnLimitsV1;
	spent: {
		calls: number;
		rounds: number;
		elapsedMs: number;
		usage: { inputTokens: number; outputTokens: number };
	};
	state: 'running' | 'waiting' | 'done' | 'limit' | 'stopped' | 'failed';
	stopReason?: 'user-stopped' | 'session-changed' | 'sponsor-access-lost';
	errorCode?: string;
}): Promise<void> {
	const turnRun = buildTurnRun({
		id: params.runId,
		workspace: params.workspace,
		session: params.session,
		turn: params.turn,
		state: params.state,
		limits: params.limits,
		spent: params.spent,
		taintSources: await params.taintSourcesOf(params.session.id),
		startedAt: params.startedAt,
		now: params.now(),
		sanitize: params.runs.sanitizeOpts,
		...(params.stopReason !== undefined ? { stopReason: params.stopReason } : {}),
		...(params.errorCode !== undefined ? { errorCode: params.errorCode } : {}),
	});
	const settled =
		params.state === 'stopped'
			? await params.runs.recordStopped(turnRun)
			: await params.runs.recordUpdated(turnRun);
	if (!settled.ok && settled.error.error?.code !== 'KERNEL_DISPOSED') {
		throw Object.assign(
			new Error(settled.error.error?.message ?? `Failed to persist turn run '${params.runId}'`),
			{ code: settled.error.error?.code, result: settled.error }
		);
	}
}

/** Bind a `syncTurnRun` helper over a workspace's `RunManager` and taint reader (9.8). */
export function createTurnRunSync(base: {
	runs: RunManager;
	workspace: string;
	taintSourcesOf(session: string): Promise<string[]>;
	now(): number;
}) {
	return (
		session: CopilotSessionV1,
		turn: CopilotTurnV1,
		runId: string,
		startedAt: number,
		limits: CopilotTurnLimitsV1,
		spent: {
			calls: number;
			rounds: number;
			elapsedMs: number;
			usage: { inputTokens: number; outputTokens: number };
		},
		state: 'running' | 'waiting' | 'done' | 'limit' | 'stopped' | 'failed',
		extra: {
			stopReason?: 'user-stopped' | 'session-changed' | 'sponsor-access-lost';
			errorCode?: string;
		} = {}
	) =>
		syncTurnRunWith({
			...base,
			session,
			turn,
			runId,
			startedAt,
			limits,
			spent,
			state,
			...extra,
		});
}

/** Build a direct-delegation `startLive` handle factory for `createDelegateCommand` (9.5, 9.8). */
export function makeDirectStartLive<
	R extends {
		controller: AbortController;
		settled: Promise<CopilotTurnV1>;
		revoked: boolean;
		stoppedByRunStop?: boolean;
		directDelegation?: boolean;
	},
>(ctx: {
	running: Map<string, R>;
	runningFor(
		session: CopilotSessionV1,
		turn: CopilotTurnV1,
		spent: {
			calls: number;
			rounds: number;
			elapsedMs: number;
			usage: { inputTokens: number; outputTokens: number };
		},
		limits: CopilotTurnLimitsV1
	): R;
	turnHandleFor(live: R): TurnDelegationHandle;
	capabilityFor(live: R): CopilotAgentCapabilityV1;
	armTimer(live: R): void;
	finish(
		session: string,
		seq: number,
		outcome: Partial<import('./types.js').CopilotTurnOutcomeV1> & {
			state: import('./types.js').CopilotTurnOutcomeV1['state'];
		}
	): Promise<unknown>;
}): DirectTurnOps['startLive'] {
	return (session: CopilotSessionV1, turn: CopilotTurnV1, limits: CopilotTurnLimitsV1) => {
		const live = ctx.runningFor(
			session,
			structuredClone(turn),
			{ calls: 0, rounds: 0, elapsedMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
			limits
		);
		live.directDelegation = true;
		return {
			handle: ctx.turnHandleFor(live),
			settled: live.settled,
			signal: live.controller.signal,
			agent: ctx.capabilityFor(live),
			register: () => {
				ctx.running.set(session.id, live);
			},
			unregister: () => {
				if (ctx.running.get(session.id) === live) ctx.running.delete(session.id);
			},
			isStopped: () => live.stoppedByRunStop === true || live.revoked,
			activate: () => {
				ctx.running.set(session.id, live);
				ctx.armTimer(live);
			},
			finish: (
				outcome: Partial<import('./types.js').CopilotTurnOutcomeV1> & {
					state: import('./types.js').CopilotTurnOutcomeV1['state'];
				}
			) => ctx.finish(session.id, turn.seq, outcome),
		};
	};
}

/** Build a fresh in-memory running turn record (4.4). */
export function createRunningState<S>(
	session: CopilotSessionV1,
	turn: CopilotTurnV1,
	spent: S,
	limits: CopilotTurnLimitsV1,
	now: number
) {
	let resolve!: (turn: CopilotTurnV1) => void;
	const settled = new Promise<CopilotTurnV1>((done) => {
		resolve = done;
	});
	return {
		turn,
		session,
		controller: new AbortController(),
		revoked: false,
		settled,
		resolve,
		spent: structuredClone(spent),
		limits: { ...limits },
		startedAt: now,
		pending: new Map<string, number>(),
		replyBefore: '',
		delegationsStarted: 0,
	};
}

/** Build a live {@link TurnDelegationHandle} facade over a running turn record (9.5, 9.8). */
export function buildTurnHandle<
	L extends {
		session: CopilotSessionV1;
		turn: CopilotTurnV1;
		runId?: string;
		limits: import('./types.js').CopilotTurnLimitsV1;
		spent: {
			calls: number;
			rounds: number;
			elapsedMs: number;
			usage: { inputTokens: number; outputTokens: number };
		};
		startedAt: number;
		pending: Map<string, number>;
		revoked: boolean;
		delegationsStarted: number;
	},
>(
	live: L,
	onParentLimit: () => void,
	raisedBy: (notification: string) => Promise<boolean>
): TurnDelegationHandle {
	return {
		get session() {
			return live.session;
		},
		get turn() {
			return live.turn;
		},
		get runId() {
			return live.runId;
		},
		get limits() {
			return live.limits;
		},
		get spent() {
			return live.spent;
		},
		get startedAt() {
			return live.startedAt;
		},
		get pending() {
			return live.pending;
		},
		get revoked() {
			return live.revoked;
		},
		get delegationsStarted() {
			return live.delegationsStarted;
		},
		set delegationsStarted(value: number) {
			live.delegationsStarted = value;
		},
		onParentLimit,
		raisedBy,
	};
}

export interface AuxCommandsDeps {
	deps: CopilotDeps;
	health: Health;
	enforcement: Pick<Enforcement, 'keyOf'>;
	providers(): readonly CopilotProviderV1[];
	sessionTable: string;
	turnTable: string;
	turnId(session: string, seq: number): string;
	expose: Readonly<{ palette: true; agent: false; mcp: false; cli: false }>;
	portRefuseName: string;
	turnSettleName: string;
	own(person: string, id: string): Promise<CopilotSessionV1 | undefined>;
	sessionNotFound(id: string): CommandResult<never>;
	newSessionId(context: CommandContext): string;
	scopeOf(context: CommandContext): { project?: string };
	turnsOf(session: string): Promise<CopilotTurnV1[]>;
	delegationsOf(session: string, loadedTurns: ReadonlySet<number>): Promise<CopilotDelegationV1[]>;
	stopTurn(session: string, seq: number): Promise<CopilotTurnV1 | undefined>;
	fail: (
		code: Parameters<CopilotDeps['kit']['kernelFailure']>[0],
		message: string,
		suggestion: string,
		retryable?: boolean
	) => CommandResult<never>;
}

export function createAuxCopilotCommands(ctx: AuxCommandsDeps) {
	const { deps, health, enforcement, providers, fail } = ctx;
	const { store, kit } = deps;
	const { z } = kit;
	const sessionRef = z.string().check(z.minLength(1), z.maxLength(64));
	const SESSION_JSON = { type: 'string' as const, minLength: 1, maxLength: 64 };

	const listInput = z.strictObject({
		limit: z.optional(z.int().check(z.minimum(1), z.maximum(50))),
		before: z.optional(sessionRef),
	});
	const sessionList = kit.define<typeof listInput, { sessions: CopilotSessionV1[]; next?: string }>(
		{
			name: 'copilot-session-list',
			title: 'List copilot sessions',
			description: 'List your copilot sessions, newest first',
			category: 'copilot',
			mutation: false,
			executionTime: 'fast',
			input: listInput,
			jsonSchema: {
				type: 'object',
				properties: {
					limit: { type: 'integer', minimum: 1, maximum: 50 },
					before: SESSION_JSON,
				},
				additionalProperties: false,
			},
			expose: ctx.expose,
			async handler(input, context) {
				const person = kit.personOf(context);
				const listed = await store.list<CopilotSessionV1>(ctx.sessionTable, { person } as never);
				const all = listed.data
					.filter((row) => row.person === person)
					.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
				const at = input.before ? all.findIndex((row) => row.id === input.before) : -1;
				if (input.before && at < 0) return kit.success({ sessions: [] });
				const from = input.before ? at + 1 : 0;
				const limit = input.limit ?? 20;
				const sessions = all.slice(from, from + limit);
				const next = from + limit < all.length ? sessions.at(-1)?.id : undefined;
				return kit.success({ sessions, ...(next ? { next } : {}) });
			},
		}
	);

	const empty = z.strictObject({});
	const providerList = kit.define<
		typeof empty,
		{ providers: Array<CopilotProviderV1 & { default: boolean }> }
	>({
		name: 'copilot-provider-list',
		title: 'List copilot models',
		description: 'List the models this deployment offers the copilot, never a key or an endpoint',
		category: 'copilot',
		mutation: false,
		executionTime: 'fast',
		input: empty,
		jsonSchema: { type: 'object', properties: {}, additionalProperties: false },
		expose: ctx.expose,
		async handler() {
			const configured = providers();
			const chosen = configured.some((entry) => entry.id === deps.options?.default)
				? deps.options?.default
				: configured[0]?.id;
			return kit.success({
				providers: configured.map(({ id, kind, model }) => ({
					id,
					kind,
					model,
					default: id === chosen,
				})),
			});
		},
	});

	const healthInput = z.strictObject({
		project: z.optional(sessionRef),
		since: z.optional(z.number().check(z.minimum(0))),
	});
	const approvalHealth = kit.define<typeof healthInput, ApprovalHealthV1>({
		name: 'approval-health-get',
		title: 'Show approval health',
		description:
			'How often agents asked you, what you approved and what ran without asking, per command',
		category: 'copilot',
		mutation: false,
		executionTime: 'fast',
		input: healthInput,
		jsonSchema: {
			type: 'object',
			properties: {
				project: { type: 'string', minLength: 1, maxLength: 64 },
				since: { type: 'number', minimum: 0 },
			},
			additionalProperties: false,
		},
		expose: ctx.expose,
		async handler(input, context) {
			const person = kit.personOf(context);
			const pending = (await deps.pendingAsked?.(person, context.traceId)) ?? [];
			const keys = pending.map((row) =>
				enforcement.keyOf(person, row.command, row.scope, row.reason, row.createdAt)
			);
			const read = await health.read(
				person,
				{ project: input.project, since: input.since, now: kit.callNow(context) },
				keys
			);
			const fixed = (command: string) =>
				deps.heldBy?.(command) !== undefined || deps.declares?.(command) === true;
			return kit.success({ ...read, flags: read.flags.filter((flag) => !fixed(flag.command)) });
		},
	});

	const refuseInput = z.strictObject({
		reason: z.string().check(z.maxLength(128)),
		keys: z.array(z.string().check(z.maxLength(64))).check(z.maxLength(32)),
	});
	const portRefuse = kit.define<typeof refuseInput, never>({
		name: ctx.portRefuseName,
		description: 'The agent port’s refusal of a message it does not define, journaled (internal)',
		category: 'copilot',
		mutation: false,
		executionTime: 'fast',
		input: refuseInput,
		jsonSchema: { type: 'object' },
		async handler(input) {
			return fail(
				'COPILOT_PORT_REFUSED',
				`The copilot's port refused a message: ${input.reason}${input.keys.length ? ` (${input.keys.join(', ')})` : ''}`,
				SUGGESTIONS.PORT_REFUSED
			);
		},
	});

	const settleInput = z.strictObject({
		turn: z.optional(z.unknown()),
		withdraw: z.optional(
			z.strictObject({
				person: z.string().check(z.minLength(1), z.maxLength(256)),
				ids: z.array(z.string().check(z.maxLength(64))).check(z.maxLength(200)),
			})
		),
	});
	const turnSettle = kit.define<typeof settleInput, { turn: CopilotTurnV1 }>({
		name: ctx.turnSettleName,
		description: 'The kernel’s record of how a copilot turn ended (boot-only)',
		category: 'copilot',
		mutation: true,
		executionTime: 'fast',
		input: settleInput,
		jsonSchema: { type: 'object' },
		async handler(input, context) {
			const ended = input.withdraw as { person: string; ids: string[] } | undefined;
			if (input.turn === undefined) {
				for (const each of ended?.ids ?? [])
					await deps.withdraw?.(context, { id: each }, ended?.person ?? '');
				return kit.success({ turn: undefined as never });
			}
			const turn = input.turn as CopilotTurnV1;
			const id = ctx.turnId(turn.session, turn.seq);
			const existing = await store.get<CopilotTurnV1 & { id: string }>(ctx.turnTable, id);
			// Never let an in-flight `'waiting'`/`'running'` settle overwrite a terminal `'stopped'` turn.
			if (existing?.state === 'stopped' && turn.state !== 'stopped') {
				if (ended) {
					for (const each of ended.ids) await deps.withdraw?.(context, { id: each }, ended.person);
				}
				const { id: _id, ...kept } = existing;
				return kit.success({ turn: kept as CopilotTurnV1 });
			}
			const row = { id, ...turn };
			if (existing) await store.update(ctx.turnTable, id, row);
			else await store.create(ctx.turnTable, row);
			if (ended) {
				if (turn.state !== 'done') {
					await deps.withdraw?.(context, { session: turn.session, turn: turn.seq }, ended.person);
				}
				for (const each of ended.ids) await deps.withdraw?.(context, { id: each }, ended.person);
			}
			return kit.success({ turn });
		},
	});

	const stopInput = z.strictObject({
		session: sessionRef,
		turn: z.int().check(z.minimum(1)),
	});
	const turnStop = kit.define<typeof stopInput, { turn: CopilotTurnV1 }>({
		name: 'copilot-turn-stop',
		title: 'Stop the copilot',
		description: 'Stop a running copilot turn at once, and list every call it had made',
		category: 'copilot',
		mutation: true,
		executionTime: 'fast',
		input: stopInput,
		jsonSchema: {
			type: 'object',
			properties: {
				session: SESSION_JSON,
				turn: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
			},
			required: ['session', 'turn'],
			additionalProperties: false,
		},
		async handler(input, context) {
			const session = await ctx.own(kit.personOf(context), input.session);
			if (!session) return ctx.sessionNotFound(input.session);
			const stopped = await ctx.stopTurn(session.id, input.turn);
			if (stopped) return kit.success({ turn: stopped });
			const found = (await ctx.turnsOf(session.id)).find((turn) => turn.seq === input.turn);
			if (!found) {
				return fail(
					'COPILOT_SESSION_NOT_FOUND',
					`Session '${session.id}' has no turn ${input.turn}`,
					SUGGESTIONS.SESSION_NOT_FOUND
				);
			}
			return kit.success({ turn: found });
		},
	});

	const TITLE_MAX = 80;
	const startInput = z.strictObject({
		title: z.optional(z.string().check(z.minLength(1), z.maxLength(TITLE_MAX))),
		profile: z.optional(z.enum(['builder'])),
		artifact: z.optional(z.string().check(z.minLength(1), z.maxLength(64))),
	});
	const sessionStart = kit.define<typeof startInput, { session: CopilotSessionV1 }>({
		name: 'copilot-session-start',
		title: 'Start a copilot session',
		description:
			'Start a copilot conversation in the current scope, or the builder on one of your apps',
		category: 'copilot',
		mutation: true,
		executionTime: 'fast',
		input: startInput,
		jsonSchema: {
			type: 'object',
			properties: {
				title: { type: 'string', minLength: 1, maxLength: TITLE_MAX },
				profile: { type: 'string', enum: ['builder'] },
				artifact: { type: 'string', minLength: 1, maxLength: 64 },
			},
			additionalProperties: false,
		},
		async handler(input, context) {
			const person = kit.personOf(context);
			// Phase 7's section 8: a builder session is bound to an artifact of its person's, stored here and never changed.
			if (input.profile ?? input.artifact) {
				const refused = deps.builder
					? await deps.builder.startRefusal(input, context)
					: fail(
							'APP_ARTIFACT_NOT_FOUND',
							'This shell has no builder',
							'Start a session without a profile'
						);
				if (refused) return refused;
			}
			const configured = providers();
			const provider = configured.some((entry) => entry.id === deps.options?.default)
				? (deps.options?.default as string)
				: (configured[0]?.id ?? '');
			const session: CopilotSessionV1 = {
				id: ctx.newSessionId(context),
				scope: ctx.scopeOf(context),
				person,
				provider,
				title: input.title ?? 'Untitled',
				taint: [],
				createdAt: kit.callNow(context),
				...(input.artifact !== undefined ? { profile: 'builder', artifact: input.artifact } : {}),
			};
			await store.create(ctx.sessionTable, session);
			return kit.success({ session });
		},
	});

	const getInput = z.strictObject({
		session: sessionRef,
		from: z.optional(z.int().check(z.minimum(1))),
		limit: z.optional(z.int().check(z.minimum(1), z.maximum(20))),
	});
	const sessionGet = kit.define<
		typeof getInput,
		{
			session: CopilotSessionV1;
			turns: CopilotTurnV1[];
			delegations: CopilotDelegationV1[];
			confirmations: CopilotConfirmationCardV1[];
			suggestions: CopilotSuggestionCardV1[];
		}
	>({
		name: 'copilot-session-get',
		title: 'Show a copilot session',
		description: 'Show a copilot session with its turns, the calls each made and how each ended',
		category: 'copilot',
		mutation: false,
		executionTime: 'fast',
		input: getInput,
		jsonSchema: {
			type: 'object',
			properties: {
				session: SESSION_JSON,
				from: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
				limit: { type: 'integer', minimum: 1, maximum: 20 },
			},
			required: ['session'],
			additionalProperties: false,
		},
		expose: ctx.expose,
		async handler(input, context) {
			const session = await ctx.own(kit.personOf(context), input.session);
			if (!session) return ctx.sessionNotFound(input.session);
			const from = input.from ?? 1;
			const turns = (await ctx.turnsOf(session.id))
				.filter((turn) => turn.seq >= from)
				.slice(0, input.limit ?? 20);
			const sessionDelegations = await ctx.delegationsOf(
				session.id,
				new Set(turns.map((turn) => turn.seq))
			);
			const confirmations: CopilotConfirmationCardV1[] = [];
			const suggestions: CopilotSuggestionCardV1[] = [];
			const now = kit.callNow(context);
			const seen = new Set<string>();
			const allCalls = [
				...turns.flatMap((turn) => turn.calls),
				...sessionDelegations.flatMap((dlg) => dlg.calls),
			];
			for (const call of allCalls) {
				if (call.notification !== undefined && !seen.has(call.notification)) {
					seen.add(call.notification);
					const card = await deps.confirmationOf?.(call.notification, session.person, {
						reader: { actor: context.actor },
						traceId: context.traceId,
					});
					if (card && card.session === session.id) confirmations.push(card);
				}
				if (call.suggestion !== undefined && SUGGESTION_ID.test(call.suggestion)) {
					const row = await store.get<SuggestionV1>(SUGGESTION_TABLE, call.suggestion);
					if (
						row &&
						row.person === session.person &&
						row.session === session.id &&
						deps.allows?.(context.actor, row.scope) !== false
					) {
						suggestions.push({
							id: row.id,
							command: row.command,
							input: structuredClone(row.input),
							scope: row.scope,
							reasons: [...row.reasons],
							sources: [...row.sources],
							expiresAt: row.expiresAt,
							ran: row.ranAt !== undefined || now >= row.expiresAt,
						});
					}
				}
			}
			return kit.success({
				session,
				turns,
				delegations: sessionDelegations,
				confirmations,
				suggestions,
			});
		},
	});

	return {
		sessionStart: sessionStart as unknown as ZodCommandDefinition,
		turnStop: turnStop as unknown as ZodCommandDefinition,
		sessionList: sessionList as unknown as ZodCommandDefinition,
		sessionGet: sessionGet as unknown as ZodCommandDefinition,
		providerList: providerList as unknown as ZodCommandDefinition,
		approvalHealth: approvalHealth as unknown as ZodCommandDefinition,
		portRefuse: portRefuse as unknown as ZodCommandDefinition,
		turnSettle: turnSettle as unknown as ZodCommandDefinition,
	};
}
