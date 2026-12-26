/**
 * @fileoverview The copilot's records and commands (phase 5 specification, 3.4 and 3.5), the agent port's kernel
 * half (3.2), autonomy enforced on the agent interface (6.1, `enforce.ts`), a turn that waits on the person and
 * continues once they answer (3.5), approval health (6.3, `health.ts`), and labels and taint (5.1, 5.3, `labels.ts`,
 * `taint.ts`). In the
 * `late-copilot` chunk, which `late/` loads in stage B: it imports types alone, and every function it shares with
 * first paint or `late` reaches it through {@link CopilotDeps}' kit, as `late-documents`' does (2.4).
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import type { ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { ScopeV1 } from '../scope/records.js';
import {
	ATTACH_JSON,
	attachSchema,
	readAttachments,
	rebuildAttachments,
	validateAttachments,
} from './attachments.js';
import {
	buildCopilotTools,
	buildRunStopCallbacks,
	buildTurnHandle,
	copilotScopeOf,
	createAuxCopilotCommands,
	createRunningState,
	createTurnRunSync,
	directDelegationRefusalCapability,
	historyOf,
	makeDirectStartLive,
	newCopilotSessionId,
	type CopilotRunning as Running,
	recordStartOrCleanup,
	type CopilotSpent as Spent,
	type CopilotWaiting as Waiting,
	withdrawalOf,
} from './copilot-aux.js';
import { createDelegateCommand, resumeWaitingDelegationForTurn } from './delegate-command.js';
import {
	COPILOT_DELEGATION_TABLE,
	createDelegationManager,
	type TurnDelegationHandle,
} from './delegations.js';
import type { CopilotDeps, CopilotParts } from './deps.js';
import { createEnforcement, type DecisionV1, gateHooksOf } from './enforce.js';
import { copilotContextFields } from './fields.js';
import { createHealth } from './health.js';
import { forRuntime, mountedListing } from './labels.js';
import {
	COPILOT_EXPOSE,
	COPILOT_PORT_REFUSE,
	COPILOT_SESSION_TABLE,
	COPILOT_TURN_SETTLE,
	COPILOT_TURN_TABLE,
	MESSAGE_WAIT_MS,
	TOOLS_MAX,
} from './names.js';
import {
	AGENT_CHANNELS,
	CHROME_ONLY,
	CONFIRMATION_OWN,
	continuation,
	createConfirmationTracker,
	SUGGESTIONS,
	writesRecords,
} from './pending.js';
import {
	buildDelegationRun,
	buildTurnRun,
	createRunManager,
	RUN_SETTLE,
	RUN_TABLE,
} from './runs.js';
import { createTaint } from './taint.js';
import {
	type AttachedContentV1,
	COPILOT_TURN_LIMITS_DEFAULTS,
	type CopilotAgentCapabilityV1,
	type CopilotCallV1,
	type CopilotProviderV1,
	type CopilotSessionV1,
	type CopilotTraceV1,
	type CopilotTurnLimitsV1,
	type CopilotTurnOutcomeV1,
	type CopilotTurnV1,
	type ToolDescriptorV1,
} from './types.js';
import { createUnits, unitInvalid } from './units.js';

export type { CopilotDeps, CopilotParts } from './deps.js';
export * from './names.js';
export type { CopilotConfirmationCardV1, CopilotSuggestionCardV1 } from './types.js';
export { COPILOT_DELEGATION_TABLE, RUN_SETTLE, RUN_TABLE };

const TEXT_MAX = 32_768;
const REPLY_MAX = 65_536;
const SESSION_ID = /^cps_[0-9a-f]{16}$/;

/** The `builder` profile's chunk (phase 7's section 8), loaded by the first `app-*` call or tool list. */
const profile = () => import('./builder.js');
/** A builder session's preamble, its skills' text (section 8); none for any other session. */
const preambleOf = async (session: CopilotSessionV1): Promise<string | undefined> =>
	session.profile === 'builder' ? (await profile()).preamble() : undefined;

const turnId = (session: string, seq: number) => `${session}~${String(seq).padStart(6, '0')}`;

export function createCopilotParts(deps: CopilotDeps): CopilotParts {
	const { store, kit } = deps;
	const { z } = kit;
	const providers = (): readonly CopilotProviderV1[] => deps.options?.providers ?? [];
	const running = new Map<string, Running>();
	/** Sessions whose turn is being created: the second message of a pair is `COPILOT_TURN_RUNNING`. */
	const starting = new Set<string>();
	/** Moved by every change of person: a turn whose start began before one never launches (step 2's trust review). */
	let epoch = 0;
	/** Turns that wait on the person's answers, by session (3.5). */
	const waiting = new Map<string, Waiting>();
	/** Waiting turns whose end is being written: their confirmations are still held (re-check 6). */
	const ending = new Set<Waiting>();
	/** Kernel-verified confirmations raised per session and reshow replacement mappings (#2307). */
	const tracker = createConfirmationTracker();
	/** What the gate decided for each copilot call, by its trace, until the port's half records it (3.4). */
	const decisions = new Map<string, DecisionV1>();
	const traceKey = (trace: CopilotTraceV1) =>
		`${trace.session}/${trace.turn}/${trace.delegation ?? ''}/${trace.call}`;
	const health = createHealth({ store, workspace: deps.workspace });
	const taint = createTaint({
		store,
		sessionTable: COPILOT_SESSION_TABLE,
		delegationTable: COPILOT_DELEGATION_TABLE,
		onDelegationTainted: (delegationId, sources) =>
			delegations.onDelegationTainted(delegationId, sources),
		commandOf: (name) => ({
			instance: deps.instanceOf(name),
			mounted: deps.isMounted(name),
			labels: deps.mountOf?.(name)?.labels,
		}),
		mountWordsOf: (name, input, result) =>
			deps.mountWordsOf?.(name, input, result) ?? { whole: [], vouched: [] },
		appWordsOf: deps.appWordsOf,
		personOf: (context) => kit.personOf(context),
		now: (context) => kit.callNow(context),
		submitting: (trace) => units.submitting(trace),
	});
	/** Fresh-context units (7.3): the composer's unit, and its submit, apart from the parent. */
	const units = createUnits({
		instanceOf: deps.instanceOf,
		commandOfTool: (instance, tool) => deps.commandOfTool?.(instance, tool),
		mountOf: (name) => deps.mountOf?.(name),
		heldBy: (name) => deps.heldBy?.(name),
		declares: (name) => deps.declares?.(name) === true,
		callAsCopilot: deps.callAsCopilot,
		forget(trace) {
			decisions.delete(traceKey(trace));
			nestedRaised.delete(traceKey(trace));
			taint.take(trace);
		},
	});
	/** The confirmations calls nested in a copilot call raised, by its trace, until the port's half reads them (B8). */
	const nestedRaised = new Map<string, string[]>();
	/** Each confirmation read of the port gets a trace of its own, so two reads' labels never meet (B10). */
	let reads = 0;
	const exempt = (name: string, input: unknown): boolean =>
		name === COPILOT_PORT_REFUSE ||
		deps.humanOnly(name) ||
		// A person-session command moves the person's view; signing in or out is refused in the gate (6.1).
		(deps.personSession?.(name) === true && !name.startsWith('auth-')) ||
		deps.handlerRefuses?.(name, input) === true ||
		deps.internal(name) ||
		CONFIRMATION_OWN.includes(name) ||
		(AGENT_CHANNELS.includes(name) && !writesRecords(name, input)) ||
		CHROME_ONLY.includes(name);
	const enforcement = createEnforcement({
		store,
		workspace: deps.workspace,
		...(deps.gated ? { gated: true } : {}),
		health,
		resolve: (name, context, targets) =>
			deps.resolve?.(name, context, targets) ?? Promise.resolve(undefined),
		isMutation: deps.isMutation,
		isMounted: deps.isMounted,
		heldBy: (name, call) => deps.heldBy?.(name, call),
		preflight: (name, context) => deps.preflight?.(name, context),
		...gateHooksOf(deps),
		loopExempt: async (id, name, input, context, sources) =>
			name.startsWith('app-') &&
			(await profile()).exempt(
				await store.get<CopilotSessionV1>(COPILOT_SESSION_TABLE, id),
				name,
				input,
				sources,
				() => deps.builder?.narrowLoop(name, input, context)
			),
		journaled: (name, context) => deps.journaled?.(name, context) ?? true,
		// Marking read or archiving one notice that is a pending confirmation: refused as its handler refuses an agent
		// (10.2), on the call's own clock, so nothing ends between the decision and a write (re-check 2, B3).
		async handOff(name, input, context) {
			if (name !== 'notification-read' && name !== 'notification-archive') return undefined;
			const id = (input as { notification?: unknown } | null)?.notification;
			if (typeof id !== 'string') return undefined;
			// As the caller may read it now: one of a project they left is no answer at all (re-check 3).
			const card = await deps.confirmationOf?.(id, kit.personOf(context), {
				now: kit.callNow(context),
				reader: { actor: context.actor },
				traceId: context.traceId,
			});
			return card?.state === 'pending'
				? fail(
						'HUMAN_REQUIRED',
						'A confirmation waiting for the person is read or archived only by the person',
						'Tell the person it is in their inbox'
					)
				: undefined;
		},
		declares: (name) => deps.declares?.(name) === true,
		refusesAgent: (name) => deps.humanOnly(name),
		exempt,
		instanceOf: deps.instanceOf,
		taintOf: (session) => taint.sourcesOf(session),
		unitOf: (trace) => units.unitOf(trace),
		labelsOf: (name) => deps.mountOf?.(name)?.labels,
		holdsHttp: (name) => deps.holdsHttp?.(name) === true,
		instanceHoldsHttp: (instance) => deps.instanceHoldsHttp?.(instance) === true,
		personOf: (context) => kit.personOf(context),
		now: (context) => kit.callNow(context),
		decided(trace, decision) {
			decisions.set(traceKey(trace), decision);
			// Bounded: a decision the port never read (a nested or refused path) goes with the oldest.
			if (decisions.size > 256) decisions.delete(decisions.keys().next().value as string);
		},
		nestedRaised(trace, notification) {
			nestedRaised.set(traceKey(trace), [
				...(nestedRaised.get(traceKey(trace)) ?? []),
				notification,
			]);
			if (nestedRaised.size > 256) nestedRaised.delete(nestedRaised.keys().next().value as string);
		},
		kernelFailure: kit.kernelFailure,
		enterable: (context) => deps.enterable?.(context) ?? true,
		letGo: ({ traceId }) => void (traceId !== undefined && deps.suspendOrder?.(traceId, true)),
		...(deps.deferredToServer ? { deferredToServer: deps.deferredToServer } : {}),
		projectNotFound: () => kit.projectNotFound(),
	});

	const fail = (
		code: Parameters<CopilotDeps['kit']['kernelFailure']>[0],
		message: string,
		suggestion: string,
		retryable = false
	): CommandResult<never> => kit.kernelFailure(code, message, suggestion, { retryable });

	const runs = createRunManager({
		deps,
		sessionTable: COPILOT_SESSION_TABLE,
		turnTable: COPILOT_TURN_TABLE,
		turnId,
		fail,
		...buildRunStopCallbacks({
			running,
			waiting,
			delegations: () => delegations,
			endUnits: units.end,
			check,
		}),
		stopDelegationRow: (session, record) =>
			taint.writeDelegation(session, record).then(() => undefined),
		taintSourcesOf: (session) => taint.sourcesOf(session),
		async withdrawServer(sessionId, seq, ids) {
			if (deps.canWithdrawServer?.() !== true) return;
			const session = await store.get<CopilotSessionV1>(COPILOT_SESSION_TABLE, sessionId);
			if (!session) return;
			await withdrawServer(session, seq, ids);
		},
	});

	const delegations = createDelegationManager({
		deps,
		taint,
		decisions,
		nestedRaised,
		tracker,
		fail,
		turnSettleName: COPILOT_TURN_SETTLE,
		reserveRunSlot: runs.reserveRunSlot,
		activeCapFailure: runs.activeCapFailure,
		beginRunStartup: runs.beginStartup,
		hasPendingRunStop: runs.hasPendingStop,
		isRunStopAuthorized: runs.isStopAuthorized,
		waitRunStop: runs.waitStop,
		sanitizeOpts: runs.sanitizeOpts,
		async onRunEvent(event, record, parentRun) {
			const run = buildDelegationRun(record, parentRun, deps.now(), undefined, runs.sanitizeOpts);
			const settled =
				event === 'started'
					? await runs.recordStarted(run)
					: event === 'stopped'
						? await runs.recordStopped(run)
						: await runs.recordUpdated(run);
			if (!settled.ok && event !== 'started' && settled.error.error?.code !== 'KERNEL_DISPOSED') {
				throw Object.assign(
					new Error(settled.error.error?.message ?? `Failed to persist delegation run '${run.id}'`),
					{ code: settled.error.error?.code, result: settled.error }
				);
			}
			return settled;
		},
		async isHeldBySession(sessionId, notification) {
			if (
				waiting.get(sessionId)?.pending.has(notification) ||
				running.get(sessionId)?.pending.has(notification) ||
				[...ending].some((each) => each.session.id === sessionId && each.pending.has(notification))
			)
				return true;
			return (await turnsOf(sessionId)).some((turn) =>
				turn.calls.some((each) => each.notification === notification)
			);
		},
		async onDirectDelegationRevoked(sessionId, seq) {
			const live = running.get(sessionId);
			if (live?.directDelegation && live.turn.seq === seq) {
				await finish(sessionId, seq, { state: 'stopped', stoppedBy: 'person' });
			}
		},
		async onWaitingDelegationRevoked(sessionId, stopped) {
			const held = waiting.get(sessionId);
			// Its turn may still be running, past the specialist that waits.
			const { turn } = held ?? running.get(sessionId) ?? {};
			const summary = turn?.delegations?.find((item) => item.id === stopped.id);
			if (summary) summary.state = stopped.state;
			if (held?.directDelegation) {
				await endWaiting(sessionId, held.turn.seq, 'stopped', 'person');
				return true;
			}
			return false;
		},
	});

	const syncTurnRun = createTurnRunSync({
		runs,
		workspace: deps.workspace,
		taintSourcesOf: (id) => taint.sourcesOf(id),
		now: deps.now,
	});

	const turnHandleFor = (live: Running): TurnDelegationHandle =>
		buildTurnHandle(
			live,
			() => void finish(live.session.id, live.turn.seq, { state: 'stopped', stoppedBy: 'limit' }),
			(notification) => raisedBy(live, notification)
		);

	const sessionNotFound = (id: string) =>
		fail('COPILOT_SESSION_NOT_FOUND', `No session '${id}' of yours`, SUGGESTIONS.SESSION_NOT_FOUND);

	/** The caller's own session, or nothing: another person's answers as one that does not exist. */
	async function own(person: string, id: string): Promise<CopilotSessionV1 | undefined> {
		if (!SESSION_ID.test(id)) return undefined;
		const row = await store.get<CopilotSessionV1>(COPILOT_SESSION_TABLE, id);
		return row && row.person === person ? row : undefined;
	}

	async function turnsOf(session: string): Promise<CopilotTurnV1[]> {
		const listed = await store.list<CopilotTurnV1 & { id: string }>(COPILOT_TURN_TABLE, {
			session,
		} as never);
		const turns = listed.data
			.filter((row) => row.session === session)
			.map(({ id: _id, ...turn }) => turn as CopilotTurnV1)
			.sort((a, b) => a.seq - b.seq);
		// A running or waiting turn's in-memory calls (including reshow replacements) lead the stored copy.
		const active = running.get(session) ?? waiting.get(session);
		return active
			? turns.map((turn) => (turn.seq === active.turn.seq ? copy(active.turn) : turn))
			: turns;
	}

	const copy = (turn: CopilotTurnV1): CopilotTurnV1 => structuredClone(turn);
	const newSessionId = newCopilotSessionId;
	const scopeOf = copilotScopeOf;
	const sessionScopeArg = (session: CopilotSessionV1): ScopeV1 | 'workspace' =>
		session.scope.project
			? { workspace: deps.workspace, project: session.scope.project }
			: 'workspace';

	/**
	 * Withdraw server-owned `sntf_*` confirmations on the hosted server through `confirmation-withdraw` (10.2.5):
	 * local `confirmations.withdraw` skips rows stripped of `ckey`/`cbucket`, so stopping/ending a hosted turn must
	 * withdraw tracked `sntf_*` ids on the server so they cannot subsequently be confirmed.
	 */
	async function withdrawServer(
		session: CopilotSessionV1,
		seq: number,
		ids: Iterable<string>
	): Promise<void> {
		if (deps.person() !== session.person) return;
		const scopeArg = sessionScopeArg(session);
		for (const id of ids) {
			if (!id.startsWith('sntf_')) continue;
			reads += 1;
			try {
				await deps.callAsCopilot(
					'confirmation-withdraw',
					{ notification: id },
					{ session: session.id, turn: seq, call: `withdraw-${reads}` },
					scopeArg
				);
			} catch {
				// Best effort: the turn still settles stopped even if the server is unreachable.
			}
		}
	}

	// ─── Settling ─────────────────────────────────────────────────────────────

	/**
	 * End a running turn once: revoke its capability, abort its run, and write the record through the kernel's own
	 * `copilot-turn-settle`. A later report for the same turn is ignored.
	 */
	async function finish(
		session: string,
		seq: number,
		outcome: Partial<CopilotTurnOutcomeV1> & { state: CopilotTurnOutcomeV1['state'] }
	): Promise<CopilotTurnV1 | undefined> {
		const live = running.get(session);
		if (!live || live.turn.seq !== seq || live.revoked) return undefined;
		live.revoked = true;
		running.delete(session);
		units.end(session, seq);
		if (live.timer) clearTimeout(live.timer);
		const liveUsage = live.readLiveUsage?.();
		live.controller.abort();
		const spent: Spent = {
			calls: live.spent.calls,
			rounds: outcome.rounds ?? liveUsage?.rounds ?? live.spent.rounds,
			unitOutput: outcome.unitOutput ?? liveUsage?.unitOutput ?? live.spent.unitOutput,
			elapsedMs: live.spent.elapsedMs + Math.max(0, deps.now() - live.startedAt),
			usage: outcome.usage ?? liveUsage?.usage ?? live.turn.usage,
		};
		// A turn whose call is pending a confirmation waits, and continues once every one has ended (3.5).
		const waits = outcome.state === 'done' && live.pending.size > 0;
		const dlgIds = waits
			? []
			: await delegations.stopSessionDelegations(
					session,
					outcome.stoppedBy === 'session-changed'
						? 'session-changed'
						: outcome.stoppedBy === 'person'
							? 'user-stopped'
							: 'parent-stopped',
					live.turn,
					{ withdraw: false }
				);
		const said = outcome.reply ?? '';
		const reply =
			live.replyBefore && said ? `${live.replyBefore}\n\n${said}` : live.replyBefore || said;
		const turn: CopilotTurnV1 = {
			...live.turn,
			state: waits ? 'waiting' : outcome.state,
			reply: (reply || live.turn.reply).slice(0, REPLY_MAX),
			usage: spent.usage,
			...(outcome.stoppedBy ? { stoppedBy: outcome.stoppedBy } : {}),
			...(outcome.failure ? { failure: { code: outcome.failure.code } } : {}),
		};
		// Held as waiting from before the write, so a stop or a new message during it finds the turn (the review's gap).
		const held: Waiting | undefined = waits
			? {
					turn: copy(turn),
					session: live.session,
					pending: live.pending,
					spent,
					limits: { ...live.limits },
					delegationsStarted: live.delegationsStarted,
					...(live.directDelegation ? { directDelegation: true } : {}),
					...(live.runId !== undefined ? { runId: live.runId } : {}),
					...(live.runStartedAt !== undefined ? { runStartedAt: live.runStartedAt } : {}),
				}
			: undefined;
		if (held) waiting.set(session, held);
		// Any other end withdraws the turn's pending confirmations (3.5): server-owned `sntf_*` rows on the server
		// first, then local `ntf_*` rows in the settle's own journaled entry so a replay withdraws the same (I3).
		if (!waits) await withdrawServer(live.session, seq, live.pending.keys());
		const settling = deps.runBoot(COPILOT_TURN_SETTLE, {
			turn,
			...(waits ? {} : { withdraw: withdrawalOf(live.session, live.pending, dlgIds) }),
		});
		if (held) held.settling = settling;
		await settling;
		if (!live.directDelegation && !live.stoppedByRunStop && live.runId !== undefined) {
			const runState = waits ? 'waiting' : outcome.stoppedBy === 'limit' ? 'limit' : outcome.state;
			const stopReason =
				outcome.stoppedBy === 'person'
					? ('user-stopped' as const)
					: outcome.stoppedBy === 'session-changed'
						? ('session-changed' as const)
						: undefined;
			await syncTurnRun(
				live.session,
				turn,
				live.runId,
				live.runStartedAt ?? live.startedAt,
				live.limits,
				spent,
				runState,
				{
					...(stopReason !== undefined ? { stopReason } : {}),
					...(outcome.failure?.code !== undefined ? { errorCode: outcome.failure.code } : {}),
				}
			);
		}
		if (held && waiting.get(session) === held) void check(session);
		live.resolve(turn);
		return turn;
	}

	/** The outcome of each confirmation a waiting turn raised, once every one has ended; undefined while one waits. */
	async function check(session: string): Promise<void> {
		const held = waiting.get(session);
		if (!held) return;
		const run = async () => {
			if (waiting.get(session) !== held || (held.stoppingChildren ?? 0) > 0) return;
			let ended: Array<{ id: string; command: string; state: string }> = [];
			let latest = 0;
			let replaced = false;
			// Re-scan if a changed-preview reshow swaps `held.pending` while a read is in flight (#2307).
			for (let scan = 0; scan < 16; scan += 1) {
				ended = [];
				latest = 0;
				replaced = false;
				for (const [id, expiresAt] of [...held.pending]) {
					const card = await deps.confirmationOf?.(id, held.session.person);
					if (waiting.get(session) !== held || (held.stoppingChildren ?? 0) > 0) return;
					if (!held.pending.has(id)) {
						replaced = true;
						break;
					}
					if (card?.state === 'pending') {
						latest = Math.max(latest, card.expiresAt, expiresAt);
						continue;
					}
					// A row that has gone ended long ago.
					ended.push({
						id,
						command: card?.command ?? 'the command',
						state: card?.state ?? 'expired',
					});
				}
				if (!replaced) break;
			}
			if (
				waiting.get(session) !== held ||
				replaced ||
				starting.has(session) ||
				(held.stoppingChildren ?? 0) > 0
			)
				return;
			if (latest > 0) {
				if (held.timer) clearTimeout(held.timer);
				held.timer = setTimeout(() => void check(session), Math.max(0, latest - deps.now()) + 50);
				return;
			}
			waiting.delete(session);
			if (held.timer) clearTimeout(held.timer);
			await resume(held, ended);
		};
		held.checking = (held.checking ?? Promise.resolve()).then(run, run);
		await held.checking;
	}

	/** Continue a waiting turn, once its confirmations have all ended, within the turn's limits (3.5, 4.4). */
	async function resume(
		held: Waiting,
		ended: ReadonlyArray<{ id: string; command: string; state: string }>
	): Promise<void> {
		const { session } = held;
		const provider = providers().find((entry) => entry.id === session.provider);
		const runner = deps.options?.runner;
		const sessionScope: ScopeV1 = session.scope.project
			? { workspace: deps.workspace, project: session.scope.project }
			: { workspace: deps.workspace };
		const scopeAllowed = () =>
			deps.allows?.({ kind: 'human' as const, id: session.person }, sessionScope) !== false;
		// Re-authorize the session's target scope before resuming or rebuilding history (9.5).
		if (!scopeAllowed()) {
			const dlgIds = await delegations.stopSessionDelegations(
				session.id,
				'sponsor-access-lost',
				held.turn,
				{ withdraw: false }
			);
			await withdrawServer(session, held.turn.seq, held.pending.keys());
			await deps.runBoot(COPILOT_TURN_SETTLE, {
				turn: { ...held.turn, state: 'stopped', stoppedBy: 'person' },
				withdraw: withdrawalOf(session, held.pending, dlgIds),
			});
			if (!held.directDelegation && !held.stoppedByRunStop && held.runId !== undefined) {
				await syncTurnRun(
					session,
					{ ...held.turn, state: 'stopped', stoppedBy: 'person' },
					held.runId,
					held.runStartedAt ?? deps.now(),
					held.limits,
					held.spent,
					'stopped',
					{ stopReason: 'sponsor-access-lost' }
				);
			}
			return;
		}
		// A turn that cannot continue ends as it stands: done, its calls recorded.
		if (
			!provider ||
			!runner ||
			running.has(session.id) ||
			starting.has(session.id) ||
			deps.person() !== session.person
		) {
			await deps.runBoot(COPILOT_TURN_SETTLE, { turn: { ...held.turn, state: 'done' } });
			if (!held.directDelegation && !held.stoppedByRunStop && held.runId !== undefined) {
				await syncTurnRun(
					session,
					{ ...held.turn, state: 'done' },
					held.runId,
					held.runStartedAt ?? deps.now(),
					held.limits,
					held.spent,
					'done'
				);
			}
			return;
		}
		const seq = held.turn.seq;
		const live = runningFor(
			session,
			{ ...copy(held.turn), state: 'running' },
			held.spent,
			held.limits
		);
		live.replyBefore = held.turn.reply;
		live.delegationsStarted = held.delegationsStarted ?? 0;
		if (held.directDelegation) live.directDelegation = true;
		if (held.runId !== undefined) live.runId = held.runId;
		if (held.runStartedAt !== undefined) live.runStartedAt = held.runStartedAt;
		running.set(session.id, live);
		if (!live.directDelegation && live.runId !== undefined) {
			await syncTurnRun(
				session,
				live.turn,
				live.runId,
				live.runStartedAt ?? live.startedAt,
				live.limits,
				live.spent,
				'running'
			);
		}
		armTimer(live);
		// Waiting delegation resumes FIRST before the parent turn (9.5).
		const resumedDelegation = await resumeWaitingDelegationForTurn({
			delegations,
			session,
			seq,
			provider,
			runner,
			ended,
			directDelegation: held.directDelegation === true,
			turnHandle: turnHandleFor(live),
			agent: capabilityFor(live),
			signal: live.controller.signal,
			spent: held.spent,
			limits: live.limits,
			finish: (outcome) => finish(session.id, seq, outcome),
		});
		if (resumedDelegation.done) return;
		// A direct-delegation turn never falls through to `agent:copilot` chat if its delegation was already settled/revoked.
		if (held.directDelegation) {
			await finish(session.id, seq, { state: 'stopped', stoppedBy: 'person' });
			return;
		}
		const { extraContinuation } = resumedDelegation;
		const [previous, rebuilt, preamble] = await Promise.all([
			turnsOf(session.id).then((all) => all.filter((turn) => turn.seq < seq)),
			rebuildAttachments(held.turn.attach, deps.readAttachment, fail),
			preambleOf(session),
		]);
		const history = [
			...historyOf(previous),
			{
				role: 'user' as const,
				text: held.turn.text,
				...(rebuilt.length > 0 ? { attachments: rebuilt } : {}),
			},
			...(held.turn.reply ? [{ role: 'assistant' as const, text: held.turn.reply }] : []),
		];
		// Stopped, access lost, or person changed while history was read: it never starts.
		if (
			running.get(session.id) !== live ||
			live.revoked ||
			deps.person() !== session.person ||
			!scopeAllowed()
		) {
			await finish(session.id, seq, {
				state: 'stopped',
				stoppedBy: deps.person() !== session.person ? 'session-changed' : 'person',
			});
			return;
		}
		const stoppedNotes = (held.stoppedDelegations ?? []).join('');
		const resumeText =
			ended.length > 0
				? `${continuation(ended)}${extraContinuation}${stoppedNotes}`
				: `[Loam] A delegated specialist was stopped by the user.${extraContinuation}${stoppedNotes}\nTell the person what happened.`;
		try {
			runner.start({
				session,
				turn: seq,
				runId: `run_${session.id}_${seq}_${live.spent.rounds}`,
				provider: { id: provider.id, kind: provider.kind, model: provider.model },
				history,
				text: resumeText,
				agent: capabilityFor(live),
				settle: (outcome) => void finish(session.id, seq, outcome),
				signal: live.controller.signal,
				onLiveUsage: (read) => {
					live.readLiveUsage = read;
				},
				spent: {
					usage: { ...live.spent.usage },
					rounds: live.spent.rounds,
					unitOutput: held.spent.unitOutput ?? 0,
				},
				limits: { ...live.limits },
				specialists: delegations.descriptorsFor(sessionScope),
				...(() => {
					const ps = deps.packSkills?.(sessionScope, held.turn.text);
					return ps && ps.length > 0 ? { packSkills: ps } : {};
				})(),
				...(preamble !== undefined ? { preamble } : {}),
			});
		} catch {
			await finish(session.id, seq, {
				state: 'failed',
				failure: { code: 'COPILOT_RUNTIME_FAILED' },
			});
		}
	}

	/** Effective `copilot.turn.*` limits for a new turn (4.4 / 9.5). */
	const currentLimits = (): CopilotTurnLimitsV1 => ({
		...COPILOT_TURN_LIMITS_DEFAULTS,
		...(deps.turnLimits?.() ?? {}),
	});

	const runningFor = (
		session: CopilotSessionV1,
		turn: CopilotTurnV1,
		spent: Spent,
		limits: CopilotTurnLimitsV1
	): Running => createRunningState(session, turn, spent, limits, deps.now());

	/** 4.4's seconds, less what the turn spent before: past them it stops with `stoppedBy: 'limit'`. */
	function armTimer(live: Running): void {
		const left = Math.max(0, live.limits.seconds * 1000 - live.spent.elapsedMs);
		live.timer = setTimeout(
			() => void finish(live.session.id, live.turn.seq, { state: 'stopped', stoppedBy: 'limit' }),
			left
		);
	}

	/** Whether this session raised the confirmation: this turn's, or one a turn of it recorded (6.2). */
	async function raisedBy(live: Running, notification: string): Promise<boolean> {
		if (live.pending.has(notification) || tracker.hasRaised(live.session.id, notification))
			return true;
		if (live.turn.calls.some((call) => call.notification === notification)) return true;
		return (await turnsOf(live.session.id)).some((turn) =>
			turn.calls.some((call) => call.notification === notification)
		);
	}

	/** End a waiting turn as `state`, and say whether there was one (3.5). */
	async function endWaiting(
		session: string,
		seq: number | undefined,
		state: 'done' | 'stopped',
		stoppedBy?: 'person' | 'session-changed'
	): Promise<CopilotTurnV1 | undefined> {
		const held = waiting.get(session);
		if (!held || (seq !== undefined && held.turn.seq !== seq)) return undefined;
		waiting.delete(session);
		// Its confirmations stay held while its end is written (re-check 6): a late call's cleanup must still see them.
		ending.add(held);
		if (held.timer) clearTimeout(held.timer);
		try {
			await held.settling;
			const dlgIds = await delegations.stopSessionDelegations(
				session,
				stoppedBy === 'session-changed' ? 'session-changed' : 'user-stopped',
				held.turn,
				{ withdraw: false }
			);
			const turn: CopilotTurnV1 = { ...held.turn, state, ...(stoppedBy ? { stoppedBy } : {}) };
			if (state === 'stopped')
				await withdrawServer(held.session, held.turn.seq, held.pending.keys());
			await deps.runBoot(COPILOT_TURN_SETTLE, {
				turn,
				...(state === 'stopped'
					? { withdraw: withdrawalOf(held.session, held.pending, dlgIds) }
					: dlgIds.length > 0
						? { withdraw: { person: held.session.person, ids: dlgIds } }
						: {}),
			});
			if (!held.directDelegation && !held.stoppedByRunStop && held.runId !== undefined) {
				await syncTurnRun(
					held.session,
					turn,
					held.runId,
					held.runStartedAt ?? deps.now(),
					held.limits,
					held.spent,
					state,
					stoppedBy === 'person'
						? { stopReason: 'user-stopped' }
						: stoppedBy === 'session-changed'
							? { stopReason: 'session-changed' }
							: {}
				);
			}
			return turn;
		} finally {
			ending.delete(held);
		}
	}

	// ─── The agent port's kernel half (3.2) ───────────────────────────────────

	function capabilityFor(live: Running): CopilotAgentCapabilityV1 {
		const { session } = live;
		const scope: ScopeV1 | 'workspace' = session.scope.project
			? { workspace: deps.workspace, project: session.scope.project }
			: 'workspace';
		/**
		 * Whether the person the kernel decides for is still the session's: on a change of person every turn stops, and
		 * a call that races the change is refused rather than run for the next person (3.2).
		 */
		const samePerson = (): boolean => {
			if (deps.person() === session.person) return true;
			void finish(session.id, live.turn.seq, { state: 'stopped', stoppedBy: 'session-changed' });
			return false;
		};
		const refuse = (reason: string, keys: readonly string[]) =>
			deps.callAsCopilot(
				COPILOT_PORT_REFUSE,
				{ reason: reason.slice(0, 128), keys: keys.slice(0, 32).map((key) => key.slice(0, 64)) },
				{ session: session.id, turn: live.turn.seq, call: 'port' },
				scope
			);
		if (live.directDelegation) return directDelegationRefusalCapability(refuse);
		const told = delegations.toldIn(scope === 'workspace' ? { workspace: deps.workspace } : scope);
		return {
			refuse,
			async call(name, input) {
				if (live.revoked) return refuse('The turn has ended', ['call']);
				if (!samePerson()) return refuse('The person changed', ['call']);
				// The session's limit cannot be skipped: a confirmation is read through `confirmation` alone (3.2), and
				// chrome-only or internal commands are never reachable through the copilot's port (4.5, #1869).
				if (
					typeof name !== 'string' ||
					name.startsWith('confirmation-') ||
					CHROME_ONLY.includes(name) ||
					deps.internal(name)
				)
					return refuse('Not a command the copilot calls', ['name']);
				live.spent.calls += 1;
				const callId = `cpc_${String(live.spent.calls).padStart(4, '0')}`;
				if (live.spent.calls > live.limits.calls) {
					void finish(session.id, live.turn.seq, {
						state: 'stopped',
						stoppedBy: 'limit',
					});
					return refuse('The turn reached its limit of calls', ['call']);
				}
				const trace = { session: session.id, turn: live.turn.seq, call: callId };
				// D219 on the host: a builder session's calls are bound to its artifact, and its tools are the profile's.
				const bound = name.startsWith('app-')
					? (await profile()).bind(session, name, input, (each) =>
							buildCopilotTools(deps, Number.POSITIVE_INFINITY).some((tool) => tool.name === each)
						)
					: { input };
				if ('tool' in bound) return refuse('Not a tool of this session', ['name']);
				const inputDigest = await deps.digest(('input' in bound ? bound.input : input) ?? {});
				// Again after the await, with none between this and the dispatch (the re-check's B2): a stop or a change of
				// person while the digest was made sends nothing.
				if (live.revoked) return refuse('The turn has ended', ['call']);
				if (!samePerson()) return refuse('The person changed', ['call']);
				const answered =
					'input' in bound
						? await deps.callAsCopilot(name, bound.input, trace, scope)
						: fail('APP_NOT_BOUND', ...bound.error);
				const decided = decisions.get(traceKey(trace));
				decisions.delete(traceKey(trace));
				const labels = taint.take(trace);
				const instance = deps.instanceOf(name);
				// A unit (7.3): the runtime's composer is given it, and the parent nothing of it but its id and state.
				const opened = labels?.unit
					? units.decide(name, answered, labels, trace, live.revoked, live.limits.units)
					: undefined;
				if (opened?.limit)
					void finish(session.id, live.turn.seq, { state: 'stopped', stoppedBy: 'limit' });
				const result = opened?.result ?? answered;
				const inner = nestedRaised.get(traceKey(trace)) ?? [];
				nestedRaised.delete(traceKey(trace));
				const code = result.success ? undefined : (result.error?.code ?? 'UNKNOWN');
				// A result's own words never make a confirmation or a suggestion (the reviews' I1): only the id the
				// confirmations' gate issued or found pending for this very call, or for a call nested in it (B8), read back
				// to be this session's, or the suggestion the gate recorded for it.
				const raisedId =
					code === 'CONFIRMATION_PENDING' && decided?.notification !== undefined
						? decided.notification
						: inner[0];
				const resolvedId = raisedId !== undefined ? tracker.latest(raisedId).id : undefined;
				const claimed =
					resolvedId !== undefined
						? await deps.confirmationOf?.(resolvedId, session.person)
						: undefined;
				const currentClaim =
					claimed?.session === session.id
						? tracker.latest(claimed.id, claimed.expiresAt)
						: undefined;
				const notification = currentClaim?.id;
				const suggestion = code === 'AUTONOMY_SUGGEST_ONLY' ? decided?.suggestion : undefined;
				const entry: CopilotCallV1 = {
					callId,
					command: name,
					...(instance ? { instance } : {}),
					inputDigest,
					// A command's own `confirm_prompt` asks in `act` too: what reached the person is an ask (3.4).
					mode: notification !== undefined ? 'ask' : (decided?.mode ?? 'act'),
					...(notification !== undefined && raisedId === inner[0] && claimed?.asked
						? { reason: claimed.asked.reason }
						: decided
							? { reason: decided.reason }
							: {}),
					outcome:
						notification !== undefined
							? 'pending'
							: suggestion !== undefined
								? 'suggested'
								: result.success
									? 'ok'
									: 'error',
					...(code !== undefined ? { code } : {}),
					...(notification !== undefined ? { notification } : {}),
					...(suggestion !== undefined ? { suggestion } : {}),
					...(result.success && typeof result.undoCommand === 'string'
						? { undo: result.undoCommand }
						: {}),
					// 5.1's parts by label, nested calls' content included (5.3).
					labels: labels ? { ...labels.counts } : { content: 0, server: 0, trusted: 1 },
					...(opened ? { unit: opened.unit } : {}),
				};
				if (!live.revoked) {
					// In the order the calls were made, not the order they settled: one model round's calls run together,
					// so a slower earlier call would otherwise land after a later one (#2647). Ids are zero-padded.
					const after = live.turn.calls.findIndex((each) => each.callId > callId);
					if (after === -1) live.turn.calls.push(entry);
					else live.turn.calls.splice(after, 0, entry);
					if (currentClaim !== undefined) {
						live.pending.set(currentClaim.id, currentClaim.expiresAt);
						tracker.noteRaised(session.id, currentClaim.id);
					}
					// The rest a nested call raised wait too, each this session's (B8).
					for (const id of inner.slice(1)) {
						const card = await deps.confirmationOf?.(tracker.latest(id).id, session.person);
						if (card?.session === session.id) {
							const latest = tracker.latest(card.id, card.expiresAt);
							live.pending.set(latest.id, latest.expiresAt);
							tracker.noteRaised(session.id, latest.id);
						}
					}
				} else if (
					notification !== undefined &&
					// Only one this very call raised, and no live turn of the session holds (re-check 4): a confirmation
					// found pending on the key may be one another turn waits on. Server `sntf_*` rows carry no `trace`,
					// so match by session when no live or recorded turn of the session holds the id (10.2.5).
					((claimed?.raisedBy?.turn === live.turn.seq && claimed.raisedBy.call === callId) ||
						(notification.startsWith('sntf_') && claimed?.session === session.id)) &&
					!waiting.get(session.id)?.pending.has(notification) &&
					!running.get(session.id)?.pending.has(notification) &&
					![...ending].some(
						(each) => each.session.id === session.id && each.pending.has(notification)
					) &&
					// Nor one a turn of the session recorded, an ended one too: a waiting turn a new message ended left its
					// confirmations in the inbox on purpose (re-check 5).
					!(await turnsOf(session.id)).some((turn) =>
						turn.calls.some((each) => each.notification === notification)
					)
				) {
					if (notification.startsWith('sntf_')) {
						await withdrawServer(session, live.turn.seq, [notification]);
					} else {
						// The turn ended while this call asked: what it raised goes with the turn (3.5), through the settle's
						// journaled entry again, with the turn as it was stored, so a replay withdraws it too (re-check 2).
						// That id alone, and the turn's record left as it is (re-check 3): another of its confirmations may
						// still be waiting for the person.
						await deps.runBoot(COPILOT_TURN_SETTLE, {
							withdraw: { person: session.person, ids: [notification] },
						});
					}
				}
				return opened ? opened.result : forRuntime(result, labels);
			},
			async unit(id, text) {
				if (live.revoked) return refuse('The turn has ended', ['unit']);
				if (!samePerson()) return refuse('The person changed', ['unit']);
				const done = await units.submit(session.id, live.turn.seq, id, text, scope);
				return done ?? refuse('No unit of this turn is being composed with that id', ['unit']);
			},
			composing: (id) =>
				live.revoked ? undefined : units.composing(session.id, live.turn.seq, id),
			async listCommands() {
				if (live.revoked || !samePerson()) return [];
				const { listing } = await profile();
				return toolsFor(told(), ...listing(session));
			},
			async delegateBegin(request, liveSpent) {
				if (live.revoked) {
					return {
						ok: false,
						error: { code: 'COPILOT_PORT_REFUSED', message: 'The turn has ended' },
					};
				}
				if (!samePerson()) {
					return {
						ok: false,
						error: { code: 'COPILOT_PORT_REFUSED', message: 'The person changed' },
					};
				}
				const begun = await delegations.beginDelegation(turnHandleFor(live), request, liveSpent);
				if (!begun.ok) {
					return {
						ok: false,
						error: {
							code: begun.error.error?.code ?? 'DELEGATION_LIMIT_EXCEEDED',
							message: begun.error.error?.message ?? 'Delegation refused',
							...(begun.error.error?.suggestion !== undefined
								? { suggestion: begun.error.error.suggestion }
								: {}),
						},
					};
				}
				return { ok: true, child: begun.capability };
			},
			async confirmation(notification) {
				if (live.revoked) return refuse('The turn has ended', ['confirmation']);
				if (!samePerson()) return refuse('The person changed', ['confirmation']);
				// Only a confirmation this session raised (6.2); the kernel's own read checks the session again.
				// A read is a call of the turn's, under its limit (4.4), charged before its lookup (the re-check's B6).
				live.spent.calls += 1;
				if (live.spent.calls > live.limits.calls) {
					void finish(session.id, live.turn.seq, { state: 'stopped', stoppedBy: 'limit' });
					return refuse('The turn reached its limit of calls', ['confirmation']);
				}
				if (typeof notification !== 'string' || !(await raisedBy(live, notification)))
					return refuse('No confirmation of this session has that id', ['notification']);
				// Again after the lookup, with none between this and the read (re-check 2, B5).
				if (live.revoked) return refuse('The turn has ended', ['confirmation']);
				if (!samePerson()) return refuse('The person changed', ['confirmation']);
				reads += 1;
				const trace = { session: session.id, turn: live.turn.seq, call: `confirmation-${reads}` };
				const read = await deps.callAsCopilot('confirmation-get', { notification }, trace, scope);
				// A stored outcome keeps the labels of the run it was (5.1): given to the model as they say. A unit's, the run
				// of a call the person confirmed, is never composed or given to the parent (7.3).
				const kept = taint.take(trace);
				return kept?.unit
					? unitInvalid('a unit whose call was confirmed is not composed', kept.source)
					: forRuntime(read, kept);
			},
		};
	}

	const toolsFor = (
		specialists?: Parameters<typeof buildCopilotTools>[2],
		drops?: (name: string) => boolean,
		first?: readonly string[]
	): ToolDescriptorV1[] => buildCopilotTools(deps, TOOLS_MAX, specialists, drops, first);

	// ─── The commands (3.5) ───────────────────────────────────────────────────

	const sessionRef = z.string().check(z.minLength(1), z.maxLength(64));
	const SESSION_JSON = { type: 'string' as const, minLength: 1, maxLength: 64 };

	const sendInput = z.strictObject({
		session: sessionRef,
		text: z.string().check(z.minLength(1), z.maxLength(TEXT_MAX)),
		attach: attachSchema(z),
		wait: z.optional(z.boolean()),
	});
	const messageSend = kit.define<typeof sendInput, { turn: CopilotTurnV1; run: string }>({
		name: 'copilot-message-send',
		title: 'Send the copilot a message',
		description:
			'Send a message to a copilot session; the copilot answers with the commands you could run yourself',
		category: 'copilot',
		mutation: true,
		executionTime: 'slow',
		input: sendInput,
		jsonSchema: {
			type: 'object',
			properties: {
				session: SESSION_JSON,
				text: { type: 'string', minLength: 1, maxLength: TEXT_MAX },
				attach: ATTACH_JSON,
				wait: { type: 'boolean' },
			},
			required: ['session', 'text'],
			additionalProperties: false,
		},
		async handler(input, context) {
			const enteredAt = deps.now();
			const person = kit.personOf(context);
			const found = await own(person, input.session);
			if (!found) return sessionNotFound(input.session);
			let session = found;
			const configured = providers();
			if (configured.length === 0 || !deps.options?.runner) {
				return fail(
					'COPILOT_PROVIDER_MISSING',
					'No model is configured for the copilot',
					deps.providerMissing?.() ?? SUGGESTIONS.PROVIDER_MISSING
				);
			}
			const provider = configured.find((entry) => entry.id === session.provider);
			if (!provider) {
				return fail(
					'COPILOT_PROVIDER_UNKNOWN',
					`The session's provider '${session.provider}' is not configured here`,
					SUGGESTIONS.PROVIDER_UNKNOWN
				);
			}
			if (running.has(session.id) || starting.has(session.id)) {
				return fail(
					'COPILOT_TURN_RUNNING',
					'A turn of this session is still running',
					SUGGESTIONS.TURN_RUNNING,
					true
				);
			}
			const validated = validateAttachments(input.attach, deps.workspace, fail);
			if (!Array.isArray(validated)) return validated;
			const changed = () =>
				fail(
					'SESSION_CHANGED',
					'Who is signed in changed before the message could be sent',
					'Start a new session and try again'
				);
			starting.add(session.id);
			const startedAt = epoch;
			let attachments: AttachedContentV1[];
			let previous: CopilotTurnV1[];
			let preamble: string | undefined;
			let turn: CopilotTurnV1;
			let live: Running | undefined;
			let published = false;
			const turnLimits = currentLimits();
			const runId = runs.newRunId(context);
			const runStartedAt = kit.callNow(context);
			let releaseSlot: (() => void) | undefined;
			let startup: { end(): void } | undefined;
			try {
				releaseSlot = await runs.reserveRunSlot();
				if (!releaseSlot) return runs.activeCapFailure();
				const read = await readAttachments(validated, context, deps.readAttachment, fail);
				if (!Array.isArray(read)) return read;
				// What an attached app, or one that wrote its title or tags, holds may be in it too (5.3, T20, D200).
				const attached = read.map((each) => each.source);
				const held = await Promise.all(
					read.flatMap((each) => [each.source, ...(each.writers ?? [])]).map(taint.heldBy)
				);
				const attachedSources = [...attached, ...held.flat()];
				if (epoch !== startedAt || deps.person() !== session.person) return changed();
				attachments = read;
				await endWaiting(session.id, undefined, 'done');
				[previous, preamble] = await Promise.all([turnsOf(session.id), preambleOf(session)]);
				if (epoch !== startedAt || deps.person() !== session.person) return changed();
				const seq = (previous.at(-1)?.seq ?? 0) + 1;
				turn = {
					session: session.id,
					seq,
					text: input.text,
					attach: validated,
					state: 'running',
					calls: [],
					reply: '',
					usage: { inputTokens: 0, outputTokens: 0 },
				};
				const initialTaint = [
					...new Set([...session.taint.map((each) => each.source), ...attachedSources]),
				];
				const initialRun = buildTurnRun({
					id: runId,
					workspace: deps.workspace,
					session,
					turn,
					state: 'running',
					limits: turnLimits,
					spent: { calls: 0, rounds: 0, elapsedMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
					taintSources: initialTaint,
					startedAt: runStartedAt,
					now: runStartedAt,
					sanitize: runs.sanitizeOpts,
				});
				// Track startup & register cancellable handle BEFORE publishing `RUN_TABLE` so `run-stop` awaits
				// `run-settle (started)` first (journal ordering) and cancels startup cleanly.
				startup = runs.beginStartup(runId);
				live = runningFor(
					session,
					copy(turn),
					{ calls: 0, rounds: 0, elapsedMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
					turnLimits
				);
				live.runId = runId;
				live.runStartedAt = runStartedAt;
				running.set(session.id, live);
				const committed = await taint.commitTurn(
					session.id,
					attachedSources,
					runStartedAt,
					COPILOT_TURN_TABLE,
					turnId(session.id, seq),
					{ id: turnId(session.id, seq), ...turn },
					{
						table: RUN_TABLE,
						id: initialRun.id,
						row: initialRun as unknown as Record<string, unknown>,
					}
				);
				if (!committed) return sessionNotFound(input.session);
				releaseSlot();
				session = committed;
				live.session = committed;
				const startedOutcome = await recordStartOrCleanup({
					recordStarted: () => runs.recordStarted(initialRun),
					store,
					backingTable: COPILOT_TURN_TABLE,
					backingId: turnId(session.id, seq),
					runTable: RUN_TABLE,
					runId,
					now: deps.now,
				});
				if (startedOutcome && !startedOutcome.ok) return startedOutcome.error;
				startup.end();
				if (runs.hasPendingStop(runId)) await runs.waitStop(runId);
				if (live.stoppedByRunStop || live.revoked || startedOutcome?.stopped) {
					return kit.success({
						turn: { ...copy(live.turn), state: 'stopped', stoppedBy: 'person' },
						run: runId,
					});
				}
				published = true;
			} finally {
				startup?.end();
				releaseSlot?.();
				if (!published && live && running.get(session.id) === live) {
					running.delete(session.id);
				}
				starting.delete(session.id);
				if (waiting.has(session.id)) void check(session.id);
			}
			const { settled } = live;
			if (epoch !== startedAt || deps.person() !== session.person) {
				await finish(session.id, turn.seq, { state: 'stopped', stoppedBy: 'session-changed' });
				return kit.success({ turn: copy(live.turn), run: runId });
			}
			if (live.stoppedByRunStop || live.revoked) {
				return kit.success({
					turn: { ...copy(live.turn), state: 'stopped', stoppedBy: 'person' },
					run: runId,
				});
			}
			armTimer(live);
			const sessionScope: ScopeV1 = session.scope.project
				? { workspace: deps.workspace, project: session.scope.project }
				: { workspace: deps.workspace };
			const packSkills = deps.packSkills?.(sessionScope, input.text);
			try {
				deps.options.runner.start({
					session,
					turn: turn.seq,
					runId: deps.options.takeRunId?.(session.id) ?? `run_${session.id}_${turn.seq}`,
					provider: { id: provider.id, kind: provider.kind, model: provider.model },
					history: historyOf(previous),
					text: input.text,
					...(attachments.length > 0 ? { attachments } : {}),
					agent: capabilityFor(live),
					settle: (outcome) => void finish(session.id, turn.seq, outcome),
					signal: live.controller.signal,
					onLiveUsage: (read) => {
						live.readLiveUsage = read;
					},
					limits: { ...live.limits },
					specialists: delegations.descriptorsFor(sessionScope),
					...(packSkills && packSkills.length > 0 ? { packSkills } : {}),
					...(preamble !== undefined ? { preamble } : {}),
				});
			} catch {
				await finish(session.id, turn.seq, {
					state: 'failed',
					failure: { code: 'COPILOT_RUNTIME_FAILED' },
				});
			}
			if (input.wait === false) return kit.success({ turn: copy(live.turn), run: runId });
			let timer: ReturnType<typeof setTimeout> | undefined;
			const waitMs = Math.max(0, MESSAGE_WAIT_MS - Math.max(0, deps.now() - enteredAt));
			const waited = await Promise.race([
				settled,
				new Promise<undefined>((done) => {
					timer = setTimeout(() => done(undefined), waitMs);
				}),
			]);
			clearTimeout(timer);
			return kit.success({ turn: waited ?? copy(live.turn), run: runId });
		},
	});

	const {
		sessionStart,
		turnStop,
		sessionList,
		sessionGet,
		providerList,
		approvalHealth,
		portRefuse,
		turnSettle,
	} = createAuxCopilotCommands({
		deps,
		health,
		enforcement,
		providers,
		sessionTable: COPILOT_SESSION_TABLE,
		turnTable: COPILOT_TURN_TABLE,
		turnId,
		expose: COPILOT_EXPOSE,
		portRefuseName: COPILOT_PORT_REFUSE,
		turnSettleName: COPILOT_TURN_SETTLE,
		own,
		sessionNotFound,
		newSessionId,
		scopeOf,
		turnsOf,
		delegationsOf: (sessionId, loadedTurns) => delegations.listForSession(sessionId, loadedTurns),
		stopTurn: async (sessionId, seq) =>
			(await finish(sessionId, seq, { state: 'stopped', stoppedBy: 'person' })) ??
			(await endWaiting(sessionId, seq, 'stopped', 'person')),
		fail,
	});

	const delegateCommand = createDelegateCommand({
		deps,
		delegations,
		providers,
		own,
		sessionNotFound,
		newSessionId,
		scopeOf,
		currentLimits,
		isBusy: (id) => running.has(id) || starting.has(id),
		reserveRunSlot: runs.reserveRunSlot,
		activeCapFailure: runs.activeCapFailure,
		fail,
		directOps: {
			sessionTable: COPILOT_SESSION_TABLE,
			turnTable: COPILOT_TURN_TABLE,
			waitMs: MESSAGE_WAIT_MS,
			turnId,
			epoch: () => epoch,
			markStarting: (id) => starting.add(id),
			unmarkStarting: (id) => starting.delete(id),
			endWaiting,
			turnsOf,
			startLive: makeDirectStartLive({
				running,
				runningFor,
				turnHandleFor,
				capabilityFor,
				armTimer,
				finish,
			}),
		},
	});

	const contextFields = copilotContextFields(z);

	return {
		commands: [
			sessionStart,
			messageSend,
			turnStop,
			delegateCommand,
			...runs.commands,
			sessionList,
			sessionGet,
			providerList,
			approvalHealth,
		] as unknown as ZodCommandDefinition[],
		internal: [portRefuse] as unknown as ZodCommandDefinition[],
		listed: mountedListing(deps),
		sanitizeCode: runs.sanitizeCode,
		bootOnly: [turnSettle, ...runs.bootOnly] as unknown as ZodCommandDefinition[],
		contextFields,
		// Taint's record outermost, so it reads every traced call's result, nested and confirmed runs too (5.3).
		gate: (name, input, context, next) =>
			taint.record(name, input, context, () => enforcement.gate(name, input, context, next)),
		suggestions: { suggestion: enforcement.suggestion, ran: enforcement.ran },
		taintOf: (session) => taint.sourcesOf(session),
		async recordTaint(name, input, context, result) {
			const trace = (context as { trace?: CopilotTraceV1 }).trace;
			await taint.record(name, input, context, async () => result);
			if (trace) taint.take(trace);
		},
		recheck(rows) {
			for (const row of rows) {
				const session = row.confirmation?.session;
				const state = row.confirmation?.state;
				if (
					session !== undefined &&
					state !== undefined &&
					state !== 'pending' &&
					waiting.get(session)?.pending.has(row.id)
				) {
					void check(session);
				}
			}
		},
		onCommitted: delegations.onCommitted,
		async observe(event, row, replacedBy) {
			// A changed preview replaces the confirmation in place (7.2): swap the tracked id before any
			// await so a concurrent check never sees the withdrawn original, resumes the turn early and
			// withdraws the replacement when settling (#2307).
			const session = row.confirmation.session;
			if (event === 'withdrawn' && replacedBy !== undefined && session !== undefined) {
				tracker.replace(
					session,
					row.id,
					{ id: replacedBy.id, expiresAt: replacedBy.confirmation.expiresAt },
					[running.get(session), waiting.get(session)]
				);
				delegations.replaceConfirmation(session, row.id, {
					id: replacedBy.id,
					expiresAt: replacedBy.confirmation.expiresAt,
				});
			}
			const asked = row.confirmation.asked;
			// Approval health counts an agent's confirmations alone, by the day it was raised (6.3).
			if (asked !== undefined && event !== 'expired') {
				await health.bump(
					enforcement.keyOf(
						row.person,
						row.confirmation.command,
						row.scope,
						asked.reason,
						row.createdAt
					),
					event
				);
			}
			// A waiting turn hears its confirmation end, and continues once all have (3.5).
			if (event === 'withdrawn' && replacedBy !== undefined && session !== undefined) {
				await waiting.get(session)?.settling;
				await taint.replaceNotification(session, COPILOT_TURN_TABLE, row.id, replacedBy.id);
				if (waiting.get(session)?.pending.has(replacedBy.id)) void check(session);
				return;
			}
			if (event !== 'asked' && session !== undefined && waiting.get(session)?.pending.has(row.id))
				void check(session);
		},
		async stopAll(stoppedBy) {
			if (stoppedBy === 'session-changed') epoch += 1;
			await Promise.all([
				...[...running.values()].map((live) =>
					finish(live.session.id, live.turn.seq, { state: 'stopped', stoppedBy })
				),
				...[...waiting.keys()].map((session) =>
					endWaiting(session, undefined, 'stopped', stoppedBy)
				),
			]);
			await delegations.stopAll(
				stoppedBy === 'session-changed' ? 'session-changed' : 'user-stopped'
			);
			// A change of person also removes every runtime: the frame goes, with whatever it held (3.2).
			if (stoppedBy === 'session-changed') {
				tracker.clear();
				deps.options?.runner?.reset?.();
			}
		},
	};
}

export type {
	ApprovalCountersV1,
	ApprovalHealthRowV1,
	ApprovalHealthV1,
} from './health.js';
