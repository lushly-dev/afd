/**
 * @fileoverview Specialist delegations (phase 5 specification, 9.5, T39, T41, D179):
 * host-owned child capabilities, budget clamping against `copilot.turn.*`, specialist tool subsetting,
 * bidirectional taint flow, waiting-delegation tracking, and live revocation across all 6 mutators.
 * Lives in the `late-copilot` chunk and imports types alone from outside `copilot/`.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { AppSpecialistRuntimeV1 } from '../apps-runtime.js';
import type { AgentMemberV1, ScopeV1 } from '../scope/records.js';
import { recordStartOrCleanup } from './copilot-aux.js';
import {
	AGENT_MEMBER_ID,
	admitAgentMemberWith,
	checkAgentLiveWith,
	checkDelegationLiveWith,
	checkResumeAccessWith,
	computeDelegationBudget,
	DELEGATION_BUDGET_DEFAULTS,
	DELEGATION_INPUT_MAX_BYTES,
	DELEGATION_OUTPUT_MAX,
	descriptorsForWith,
	endedCodeOf,
	findSpecialistWith,
	frameDelegationOutput,
	isPinnedToolLiveWith,
	REVOCATION_MUTATORS,
	type RevokedReason,
	randomHex16,
	SPECIALISTS_MAX,
	sanitizeDelegationOutput,
	stopOneDelegationForRunStop,
	stopTurnDelegationsForRunStopWith,
	turnOutputMax,
	upsertTurnDelegationSummary,
	validateSpecialistInput as validateSpecialistInputWith,
} from './delegation-helpers.js';
import type { CopilotDeps } from './deps.js';
import type { DecisionV1 } from './enforce.js';
import { forRuntime, listTools } from './labels.js';
import { CHROME_ONLY, type createConfirmationTracker } from './pending.js';
import { buildDelegationRun, RUN_TABLE, type SettleRunOutcome } from './runs.js';
import type { RunSanitizeOptions } from './runs-sanitize.js';
import { COPILOT_DELEGATION_TABLE, type Taint } from './taint.js';
import type {
	CopilotCallV1,
	CopilotDelegationCapabilityV1,
	CopilotDelegationV1,
	CopilotSessionV1,
	CopilotTraceV1,
	CopilotTurnLimitsV1,
	CopilotTurnV1,
	DelegationBudgetV1,
	ToolDescriptorV1,
} from './types.js';

export {
	AGENT_MEMBER_ID,
	COPILOT_DELEGATION_TABLE,
	computeDelegationBudget,
	DELEGATION_BUDGET_DEFAULTS,
	DELEGATION_INPUT_MAX_BYTES,
	DELEGATION_OUTPUT_MAX,
	frameDelegationOutput,
	REVOCATION_MUTATORS,
	SPECIALISTS_MAX,
	sanitizeDelegationOutput,
	upsertTurnDelegationSummary,
};

/** Settled result returned by `settleActive` and `capability.end` (never carries raw unframed output). */
export interface DelegationSettleResult {
	ok: boolean;
	state: CopilotDelegationV1['state'];
	output?: string;
	tainted: boolean;
	error?: { code: string; message: string; suggestion?: string };
}

/** Live state for a currently running delegation. */
export interface ActiveDelegation {
	record: CopilotDelegationV1;
	specialist: AppSpecialistRuntimeV1;
	input: unknown;
	guidance?: string;
	tools: ToolDescriptorV1[];
	controller: AbortController;
	revoked: boolean;
	settled: boolean;
	isWaiting: boolean;
	/** Set synchronously when `run-stop` stops this delegation directly so settle skips duplicate `run-settle`. */
	stoppedByRunStop?: boolean;
	/** Parent turn's durable `RunV1.id` when launched inside a `copilot-turn` run (9.8). */
	parentRun?: string;
	settlingPromise?: Promise<DelegationSettleResult>;
	startedMs: number;
	priorElapsedMs: number;
	pending: Map<string, number>;
	lastRawOutput?: string;
	lastFramedOutput?: string;
	timer?: ReturnType<typeof setTimeout>;
	turnHandle: TurnDelegationHandle;
	onSettled?: (
		record: CopilotDelegationV1,
		output: string | undefined,
		framedOutput: string | undefined
	) => void;
}

/** State kept for a delegation paused in `waiting` while its confirmations await human answers. */
export interface WaitingDelegation {
	record: CopilotDelegationV1;
	specialist: AppSpecialistRuntimeV1;
	input: unknown;
	guidance?: string;
	tools: ToolDescriptorV1[];
	replyBefore: string;
	elapsedMs: number;
	pending: Map<string, number>;
	directTurn: boolean;
	/** Parent turn's durable `RunV1.id` when launched inside a `copilot-turn` run (9.8). */
	parentRun?: string;
	/** Set synchronously when revoked or stopped so an in-flight `'waiting'` write never overwrites `'stopped'`. */
	stopped?: boolean;
	/** In-flight `'waiting'` settle promise awaited by `run-stop` before finalizing backing rows. */
	settling?: Promise<unknown>;
}

/** Turn-level hooks passed into the delegation manager by `commands.ts`. */
export interface TurnDelegationHandle {
	readonly session: CopilotSessionV1;
	readonly turn: CopilotTurnV1;
	/** Durable `RunV1.id` of the parent `copilot-turn` run, undefined for direct `copilot-delegate` turns (9.8). */
	readonly runId?: string;
	readonly limits: CopilotTurnLimitsV1;
	readonly spent: {
		calls: number;
		rounds: number;
		elapsedMs: number;
		usage: { inputTokens: number; outputTokens: number };
	};
	readonly startedAt: number;
	readonly pending: Map<string, number>;
	readonly revoked: boolean;
	delegationsStarted: number;
	onParentLimit(): void;
	raisedBy(notification: string): Promise<boolean>;
}

export interface DelegationManagerDeps {
	deps: CopilotDeps;
	taint: Taint;
	decisions: Map<string, DecisionV1>;
	nestedRaised: Map<string, string[]>;
	tracker: ReturnType<typeof createConfirmationTracker>;
	fail: (
		code: Parameters<CopilotDeps['kit']['kernelFailure']>[0],
		message: string,
		suggestion: string,
		retryable?: boolean
	) => CommandResult<never>;
	turnSettleName: string;
	isHeldBySession?(sessionId: string, notification: string): Promise<boolean>;
	onWaitingDelegationRevoked?(session: string, delegation: CopilotDelegationV1): Promise<boolean>;
	onDirectDelegationRevoked?(
		session: string,
		seq: number,
		stopReason: RevokedReason
	): Promise<void>;
	/** Durable run lifecycle hook (`run-settle`, phase 5 specification, 9.8). */
	onRunEvent?(
		event: 'started' | 'updated' | 'stopped',
		record: CopilotDelegationV1,
		parentRun: string | undefined
	): Promise<SettleRunOutcome | undefined>;
	/** Active run cap admission reservation (`RUN_CAP = 2,000`, 9.8). */
	reserveRunSlot?(): Promise<(() => void) | undefined>;
	activeCapFailure?(): CommandResult<never>;
	/** Track in-flight run startup so `run-stop` awaits initial batch + `run-settle (started)` (9.8). */
	beginRunStartup?(
		runId: string,
		parent?: { parentRun?: string; session: string; turn: number }
	): { end(): void };
	hasPendingRunStop?(runId?: string, parentRunId?: string): boolean;
	isRunStopAuthorized?(runId?: string, parentRunId?: string): boolean;
	waitRunStop?(runId?: string, parentRunId?: string): Promise<void>;
	sanitizeOpts?: RunSanitizeOptions;
}

/** Loam's own commands for one that runs as a task (Mail step F8), which a specialist is given with it. */
const TASK_TOOLS: readonly string[] = ['task-start', 'task-get', 'task-cancel'];

const traceKey = (trace: CopilotTraceV1) =>
	`${trace.session}/${trace.turn}/${trace.delegation ?? ''}/${trace.call}`;

export function createDelegationManager(ctx: DelegationManagerDeps) {
	const { deps, taint, decisions, nestedRaised, tracker, fail } = ctx;
	const activeBySession = new Map<string, ActiveDelegation>();
	const startingBySession = new Set<string>();
	const activeById = new Map<string, ActiveDelegation>();
	const waitingBySession = new Map<string, WaitingDelegation[]>();
	let confirmationReads = 0;

	const addWaiting = (sessionId: string, item: WaitingDelegation) => {
		const list = waitingBySession.get(sessionId) ?? [];
		list.push(item);
		waitingBySession.set(sessionId, list);
	};

	const isPinnedToolLive = (specialist: AppSpecialistRuntimeV1, name: string, scope: ScopeV1) =>
		isPinnedToolLiveWith(deps, specialist, name, scope);

	const descriptorsFor = (scope: ScopeV1, maxCount = SPECIALISTS_MAX) =>
		descriptorsForWith(deps, scope, maxCount);

	const findSpecialist = (qualifiedId: string, scope: ScopeV1) =>
		findSpecialistWith(deps, qualifiedId, scope);

	/**
	 * The specialists a run's agent is told of as it starts, as they are each time its tools are listed (4.5): an app that
	 * gained some since keeps its commands in the list, and one that lost them hides none.
	 */
	const toldIn = (scope: ScopeV1) => {
		const told = descriptorsFor(scope);
		return (): Array<Pick<AppSpecialistRuntimeV1, 'tools' | 'pack'>> =>
			told.map(({ qualifiedId }) => findSpecialist(qualifiedId, scope) ?? { tools: [] });
	};

	const specialistNotFound = (qualifiedId: string) =>
		fail(
			'SPECIALIST_NOT_FOUND',
			`No eligible specialist '${qualifiedId}' is available in this scope`,
			'Check installed ready apps with app-get to list available specialists'
		);

	/** The tools `specialist` was given that it may still use: it has them now, and they are still its app's or pack's. */
	const liveToolsOf = (specialist: AppSpecialistRuntimeV1, scope: ScopeV1): Set<string> => {
		const now = findSpecialist(specialist.qualifiedId, scope)?.tools;
		return new Set(
			specialist.tools.filter(
				(name) => now?.includes(name) && isPinnedToolLive(specialist, name, scope)
			)
		);
	};

	function specialistToolsFor(
		specialist: AppSpecialistRuntimeV1,
		scope: ScopeV1
	): ToolDescriptorV1[] {
		const allowed = liveToolsOf(specialist, scope);
		// What a command that runs as a task needs beside itself; the call path holds each to the specialist's own commands.
		const tasks = specialist.tools.some((name) => deps.mountOf?.(name)?.task) ? TASK_TOOLS : [];
		return listTools(
			deps.agentCommands(),
			(name) =>
				!(allowed.has(name) || tasks.includes(name)) ||
				deps.internal(name) ||
				deps.humanOnly(name) ||
				name.startsWith('auth-') ||
				name.startsWith('confirmation-') ||
				CHROME_ONLY.includes(name),
			(name) => (deps.isMounted(name) ? (deps.mountOf?.(name) ?? null) : undefined),
			specialist.tools.length + tasks.length
		);
	}

	const validateSpecialistInput = (specialist: AppSpecialistRuntimeV1, rawInput: unknown) =>
		validateSpecialistInputWith(specialist, rawInput, fail);

	const admitAgentMember = (agentMemberId: string, person: string, scope: ScopeV1) =>
		admitAgentMemberWith(deps, fail, agentMemberId, person, scope);

	const checkAgentLive = (
		agentMember: string | undefined,
		sponsor: string | undefined,
		scope: ScopeV1
	) => checkAgentLiveWith(deps, agentMember, sponsor, scope);

	const checkDelegationLive = (record: CopilotDelegationV1) =>
		checkDelegationLiveWith(deps, record);

	const checkResumeAccess = (record: CopilotDelegationV1) => checkResumeAccessWith(deps, record);

	async function withdrawPending(
		session: CopilotSessionV1,
		pending: ReadonlyMap<string, number>
	): Promise<void> {
		const ids = [...pending.keys()];
		if (ids.length === 0) return;
		await deps.runBoot(ctx.turnSettleName, {
			withdraw: { person: session.person, ids },
		});
	}

	function settleActive(
		active: ActiveDelegation,
		state: CopilotDelegationV1['state'],
		extra: {
			limitReason?: 'DELEGATION_LIMIT_EXCEEDED';
			parentLimitExceeded?: boolean;
			stopReason?: CopilotDelegationV1['stopReason'];
			errorCode?: string;
			output?: string;
			nonce?: string;
			directTurn?: boolean;
			deferAbort?: boolean;
			skipWithdraw?: boolean;
		} = {}
	): Promise<DelegationSettleResult> {
		if (active.settlingPromise) return active.settlingPromise;
		active.settled = true;
		active.revoked = true;
		const waits = (state === 'done' || state === 'waiting') && active.pending.size > 0;
		const finalState: CopilotDelegationV1['state'] = waits ? 'waiting' : state;
		if (waits) active.isWaiting = true;
		if (active.timer) clearTimeout(active.timer);

		const elapsedMs = active.priorElapsedMs + Math.max(0, deps.now() - active.startedMs);
		active.record.spent.seconds = Number((elapsedMs / 1000).toFixed(3));
		const bounded = sanitizeDelegationOutput(extra.output ?? '');
		active.record.state = finalState;
		if (extra.limitReason) active.record.limitReason = extra.limitReason;
		if (extra.stopReason) active.record.stopReason = extra.stopReason;
		if (extra.errorCode && finalState === 'failed') active.record.errorCode = extra.errorCode;
		if (!waits) active.record.finishedAt = deps.now();

		// Register in `waitingBySession` SYNCHRONOUSLY BEFORE deleting from `activeBySession` so revocation/stop has zero visibility gap.
		const waitingEntry: WaitingDelegation | undefined = waits
			? {
					record: structuredClone(active.record),
					specialist: active.specialist,
					input: structuredClone(active.input),
					...(active.guidance !== undefined ? { guidance: active.guidance } : {}),
					tools: [...active.tools],
					replyBefore: bounded,
					elapsedMs,
					pending: new Map(active.pending),
					directTurn: extra.directTurn === true,
					...(active.parentRun !== undefined ? { parentRun: active.parentRun } : {}),
				}
			: undefined;
		if (waitingEntry) addWaiting(active.record.session, waitingEntry);

		if (activeBySession.get(active.record.session) === active) {
			activeBySession.delete(active.record.session);
		}
		activeById.delete(active.record.id);

		const run = async (): Promise<DelegationSettleResult> => {
			if (waitingEntry?.stopped) {
				return {
					ok: false,
					state: 'stopped',
					tainted: active.record.tainted,
					error: {
						code: 'COPILOT_PORT_REFUSED',
						message: 'The delegation stopped before completing',
					},
				};
			}
			const persisted = await taint.writeDelegation(
				active.record.session,
				structuredClone(active.record)
			);
			active.record.taint = [...persisted.taint];
			active.record.tainted = persisted.tainted;

			if (waitingEntry) {
				// If revoked or stopped while the `'waiting'` write was in flight, never re-insert or overwrite `'stopped'`.
				if (waitingEntry.stopped) {
					return {
						ok: false,
						state: 'stopped',
						tainted: active.record.tainted,
						error: {
							code: 'COPILOT_PORT_REFUSED',
							message: 'The delegation stopped before completing',
						},
					};
				}
				waitingEntry.record.taint = [...persisted.taint];
				waitingEntry.record.tainted = persisted.tainted;
				if (!active.stoppedByRunStop) {
					await ctx.onRunEvent?.('updated', structuredClone(active.record), active.parentRun);
				}
				upsertTurnDelegationSummary(active.turnHandle.turn, active.record);
				const waitingMessage = JSON.stringify({
					success: false,
					error: {
						code: 'CONFIRMATION_PENDING',
						message: 'Specialist is waiting for confirmation.',
					},
				});
				active.lastRawOutput = bounded;
				active.lastFramedOutput = waitingMessage;
				active.onSettled?.(structuredClone(active.record), bounded, undefined);
				if (extra.deferAbort) {
					setTimeout(() => {
						if (!active.controller.signal.aborted) active.controller.abort('CONFIRMATION_PENDING');
					}, 0);
				}
				return {
					ok: true,
					state: 'waiting',
					output: waitingMessage,
					tainted: active.record.tainted,
				};
			}

			upsertTurnDelegationSummary(active.turnHandle.turn, active.record);

			if (finalState !== 'done' && active.pending.size > 0) {
				if (!extra.skipWithdraw) {
					await withdrawPending(active.turnHandle.session, active.pending);
					for (const id of active.pending.keys()) active.turnHandle.pending.delete(id);
				}
				active.pending.clear();
			}

			if (!active.stoppedByRunStop) {
				await ctx.onRunEvent?.(
					finalState === 'stopped' ? 'stopped' : 'updated',
					structuredClone(active.record),
					active.parentRun
				);
			}

			const framed =
				finalState === 'done'
					? active.record.tainted && extra.nonce
						? frameDelegationOutput(active.record.specialist, bounded, extra.nonce)
						: bounded
					: undefined;
			active.lastRawOutput = bounded;
			active.lastFramedOutput = framed;
			active.onSettled?.(
				structuredClone(active.record),
				finalState === 'done' ? bounded : undefined,
				finalState === 'done' ? framed : undefined
			);
			if (finalState === 'done') {
				return {
					ok: true,
					state: 'done',
					output: framed ?? bounded,
					tainted: active.record.tainted,
				};
			}
			return {
				ok: false,
				state: finalState,
				tainted: active.record.tainted,
				error: {
					code: endedCodeOf(active.record, extra.errorCode, 'COPILOT_PORT_REFUSED'),
					message:
						active.record.limitReason === 'DELEGATION_LIMIT_EXCEEDED'
							? 'The specialist reached its delegation budget limit'
							: 'The delegation stopped before completing',
				},
			};
		};

		// Assign `settlingPromise` SYNCHRONOUSLY BEFORE aborting `controller` so reentrant abort listeners share the single settlement.
		let startRun!: () => void;
		const ready = new Promise<void>((resolve) => {
			startRun = resolve;
		});
		active.settlingPromise = ready.then(run);
		if (waitingEntry) waitingEntry.settling = active.settlingPromise;

		const abortReason = extra.parentLimitExceeded
			? 'PARENT_LIMIT_EXCEEDED'
			: (extra.limitReason ??
				(finalState === 'limit'
					? 'DELEGATION_LIMIT_EXCEEDED'
					: finalState === 'waiting'
						? 'CONFIRMATION_PENDING'
						: 'COPILOT_STOPPED'));
		if (!extra.deferAbort && !active.controller.signal.aborted) {
			active.controller.abort(abortReason);
		}
		startRun();
		return active.settlingPromise;
	}

	function buildCapability(
		active: ActiveDelegation,
		options: { directTurn?: boolean } = {}
	): CopilotDelegationCapabilityV1 {
		const { record, specialist, turnHandle } = active;
		const { session } = turnHandle;
		const scopeArg: ScopeV1 | 'workspace' = record.scope.project ? record.scope : 'workspace';
		const agentActor =
			record.agentMember && record.sponsor
				? { id: record.agentMember, onBehalfOf: record.sponsor }
				: undefined;
		const samePerson = () => deps.person() === session.person;
		const wallClockExceeded = () =>
			active.priorElapsedMs + Math.max(0, deps.now() - active.startedMs) >=
			record.budget.seconds * 1000;
		const ownedByDelegation = (id: string): boolean => {
			if (active.pending.has(id)) return true;
			if (record.calls.some((call) => call.notification === id)) return true;
			const latest = tracker.latest(id).id;
			return (
				latest !== id &&
				(active.pending.has(latest) || record.calls.some((call) => call.notification === latest))
			);
		};

		const refuse = (reason: string, keys: readonly string[]) =>
			deps.callAsCopilot(
				'copilot-port-refuse',
				{ reason: reason.slice(0, 128), keys: keys.slice(0, 32).map((key) => key.slice(0, 64)) },
				{ session: session.id, turn: record.turn, call: 'port', delegation: record.id },
				scopeArg
			);

		/** Ends a delegation whose agent member or specialist is gone, and says which. */
		const stopRevoked = async (reason: RevokedReason): Promise<CommandResult<never>> => {
			await settleActive(active, 'stopped', {
				stopReason: reason,
				directTurn: options.directTurn,
			});
			if (reason === 'sponsor-access-lost') return deps.kit.projectNotFound();
			if (reason === 'specialist-removed') return specialistNotFound(record.specialist);
			return fail(
				'AGENT_SPONSOR_MISMATCH',
				'The agent member is no longer active',
				'Check agent member standing with agent-member-list'
			);
		};

		const armDelegationTimer = () => {
			const remainingMs = Math.max(0, record.budget.seconds * 1000 - active.priorElapsedMs);
			active.timer = setTimeout(() => {
				void settleActive(active, 'limit', {
					limitReason: 'DELEGATION_LIMIT_EXCEEDED',
					directTurn: options.directTurn,
				});
			}, remainingMs);
		};
		armDelegationTimer();

		return {
			id: record.id,
			specialist: record.specialist,
			budget: { ...record.budget },
			tools: [...active.tools],
			instructions: specialist.instructions,
			...(active.guidance !== undefined ? { guidance: active.guidance } : {}),
			input: structuredClone(active.input),
			signal: active.controller.signal,
			initialSpent: {
				rounds: record.spent.rounds,
				inputTokens: record.spent.inputTokens,
				outputTokens: record.spent.outputTokens,
				elapsedMs: active.priorElapsedMs,
			},
			isExpired: wallClockExceeded,
			revoked() {
				const reason = checkDelegationLive(record);
				if (reason) void stopRevoked(reason);
				return reason !== undefined;
			},
			waiting: () => active.isWaiting,
			refuse,
			recordModelSpent(delta) {
				if (delta.rounds) record.spent.rounds += delta.rounds;
				if (delta.inputTokens) record.spent.inputTokens += delta.inputTokens;
				if (delta.outputTokens) record.spent.outputTokens += delta.outputTokens;
			},
			async limitExceeded(parentLimitExceeded?: boolean) {
				await settleActive(active, 'limit', {
					limitReason: 'DELEGATION_LIMIT_EXCEEDED',
					parentLimitExceeded: parentLimitExceeded === true,
					directTurn: options.directTurn,
				});
			},
			async end(state, output, errorCode, nonce) {
				return settleActive(active, state, {
					...(state === 'limit' ? { limitReason: 'DELEGATION_LIMIT_EXCEEDED' as const } : {}),
					...(state === 'stopped' ? { stopReason: 'parent-stopped' as const } : {}),
					...(errorCode !== undefined ? { errorCode } : {}),
					...(output !== undefined ? { output } : {}),
					nonce,
					directTurn: options.directTurn,
				});
			},
			async call(name, input) {
				if (active.revoked || turnHandle.revoked)
					return refuse('The delegation has ended', ['call']);
				if (!samePerson()) {
					await settleActive(active, 'stopped', {
						stopReason: 'session-changed',
						directTurn: options.directTurn,
					});
					return refuse('The person changed', ['call']);
				}
				const revokedReason = checkDelegationLive(record);
				if (revokedReason) return stopRevoked(revokedReason);
				if (wallClockExceeded()) {
					await settleActive(active, 'limit', {
						limitReason: 'DELEGATION_LIMIT_EXCEEDED',
						directTurn: options.directTurn,
					});
					return fail(
						'DELEGATION_LIMIT_EXCEEDED',
						`Delegation '${record.id}' reached its time limit (${record.budget.seconds}s)`,
						'Increase the delegation seconds budget'
					);
				}
				if (typeof name !== 'string' || name.trim().length === 0 || name.length > 128) {
					return refuse('A command name is needed', ['name']);
				}
				// Synchronously check and reserve BOTH delegation and parent call budgets BEFORE any await (9.5, job 14).
				const parentCallsHit = turnHandle.spent.calls >= turnHandle.limits.calls;
				if (record.spent.calls >= record.budget.calls) {
					await settleActive(active, 'limit', {
						limitReason: 'DELEGATION_LIMIT_EXCEEDED',
						parentLimitExceeded: parentCallsHit,
						directTurn: options.directTurn,
					});
					if (parentCallsHit) turnHandle.onParentLimit();
					return fail(
						'DELEGATION_LIMIT_EXCEEDED',
						`Delegation '${record.id}' reached its call limit (${record.budget.calls})`,
						'Increase the delegation budget or reduce tool calls'
					);
				}
				if (parentCallsHit) {
					await settleActive(active, 'limit', {
						limitReason: 'DELEGATION_LIMIT_EXCEEDED',
						parentLimitExceeded: true,
						directTurn: options.directTurn,
					});
					turnHandle.onParentLimit();
					return fail(
						'DELEGATION_LIMIT_EXCEEDED',
						'The parent turn reached its call limit',
						'Start a new turn to continue'
					);
				}
				record.spent.calls += 1;
				turnHandle.spent.calls += 1;
				const callId = `dgc_${String(record.spent.calls).padStart(4, '0')}`;

				const inputDigest = await deps.digest(input ?? {});
				// Re-check liveness, person, agent-member standing, and wall-clock limit immediately after await.
				if (active.revoked || turnHandle.revoked)
					return refuse('The delegation has ended', ['call']);
				if (!samePerson()) {
					await settleActive(active, 'stopped', {
						stopReason: 'session-changed',
						directTurn: options.directTurn,
					});
					return refuse('The person changed', ['call']);
				}
				const postRevoked = checkDelegationLive(record);
				if (postRevoked) return stopRevoked(postRevoked);
				if (wallClockExceeded()) {
					await settleActive(active, 'limit', {
						limitReason: 'DELEGATION_LIMIT_EXCEEDED',
						directTurn: options.directTurn,
					});
					return fail(
						'DELEGATION_LIMIT_EXCEEDED',
						`Delegation '${record.id}' reached its time limit (${record.budget.seconds}s)`,
						'Increase the delegation seconds budget'
					);
				}

				const agentCommandNames = new Set(deps.agentCommands().map((cmd) => cmd.name));
				const taskStartTarget =
					name === 'task-start' &&
					typeof input === 'object' &&
					input !== null &&
					typeof (input as { command?: unknown }).command === 'string'
						? (input as { command: string }).command
						: undefined;
				const checkedName = taskStartTarget ?? name;
				const liveSpecialistTools = liveToolsOf(specialist, record.scope);
				const taskReadAllowed =
					(name === 'task-get' || name === 'task-list' || name === 'task-cancel') &&
					[...liveSpecialistTools].some((tool) => deps.isMounted(tool));
				const isAllowed =
					(taskStartTarget !== undefined
						? liveSpecialistTools.has(taskStartTarget) && agentCommandNames.has('task-start')
						: taskReadAllowed
							? agentCommandNames.has(name)
							: liveSpecialistTools.has(name) && agentCommandNames.has(name)) &&
					!deps.internal(checkedName) &&
					!deps.humanOnly(checkedName) &&
					!checkedName.startsWith('auth-') &&
					!checkedName.startsWith('confirmation-') &&
					!CHROME_ONLY.includes(checkedName);

				const instance = deps.instanceOf(checkedName);

				if (!isAllowed) {
					const refusedEntry: CopilotCallV1 = {
						callId,
						command: checkedName,
						...(instance ? { instance } : {}),
						inputDigest,
						mode: 'act',
						outcome: 'error',
						code: 'SPECIALIST_TOOL_REFUSED',
						labels: { content: 0, server: 0, trusted: 1 },
					};
					record.calls.push(refusedEntry);
					await taint.writeDelegation(session.id, structuredClone(record));
					return fail(
						'SPECIALIST_TOOL_REFUSED',
						`Specialist '${record.specialist}' is not allowed to call '${checkedName}'`,
						`Use only this specialist's declared tools: ${specialist.tools.join(', ')}`
					);
				}

				const trace: CopilotTraceV1 = {
					session: session.id,
					turn: record.turn,
					call: callId,
					delegation: record.id,
				};
				const answered = await deps.callAsCopilot(
					name,
					input,
					trace,
					scopeArg,
					agentActor,
					liveSpecialistTools
				);
				const decided = decisions.get(traceKey(trace));
				decisions.delete(traceKey(trace));
				const labels = taint.take(trace);
				const inner = nestedRaised.get(traceKey(trace)) ?? [];
				nestedRaised.delete(traceKey(trace));

				const code = answered.success ? undefined : (answered.error?.code ?? 'UNKNOWN');
				const raisedId =
					code === 'CONFIRMATION_PENDING' && decided?.notification !== undefined
						? decided.notification
						: inner[0];
				const resolvedId = raisedId !== undefined ? tracker.latest(raisedId).id : undefined;
				const claimed =
					resolvedId !== undefined
						? await deps.confirmationOf?.(resolvedId, session.person)
						: undefined;
				const expectedGroup = `${session.id}/${record.turn}/${record.id}`;
				const ownsCard = (card: typeof claimed): card is NonNullable<typeof claimed> =>
					card !== undefined &&
					card.session === session.id &&
					card.raisedBy?.delegation === record.id &&
					card.group === expectedGroup;
				const currentClaim = ownsCard(claimed)
					? tracker.latest(claimed.id, claimed.expiresAt)
					: undefined;
				const notification = currentClaim?.id;
				const suggestion = code === 'AUTONOMY_SUGGEST_ONLY' ? decided?.suggestion : undefined;

				const entry: CopilotCallV1 = {
					callId,
					command: name,
					...(instance ? { instance } : {}),
					inputDigest,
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
								: answered.success
									? 'ok'
									: 'error',
					...(code !== undefined ? { code } : {}),
					...(notification !== undefined ? { notification } : {}),
					...(suggestion !== undefined ? { suggestion } : {}),
					...(answered.success && typeof answered.undoCommand === 'string'
						? { undo: answered.undoCommand }
						: {}),
					labels: labels ? { ...labels.counts } : { content: 0, server: 0, trusted: 1 },
				};

				if (!active.revoked) {
					record.calls.push(entry);
					if (currentClaim !== undefined) {
						active.pending.set(currentClaim.id, currentClaim.expiresAt);
						turnHandle.pending.set(currentClaim.id, currentClaim.expiresAt);
						tracker.noteRaised(session.id, currentClaim.id);
					}
					for (const id of inner.slice(1)) {
						const card = await deps.confirmationOf?.(tracker.latest(id).id, session.person);
						if (ownsCard(card)) {
							const latest = tracker.latest(card.id, card.expiresAt);
							active.pending.set(latest.id, latest.expiresAt);
							turnHandle.pending.set(latest.id, latest.expiresAt);
							tracker.noteRaised(session.id, latest.id);
						}
					}
					// Host-driven waiting transition: suspend child dispatch immediately once CONFIRMATION_PENDING is raised (9.5).
					if (active.pending.size > 0) {
						await settleActive(active, 'waiting', {
							directTurn: options.directTurn,
							deferAbort: true,
						});
					} else {
						await taint.writeDelegation(session.id, structuredClone(record));
					}
				} else if (
					notification !== undefined &&
					claimed?.raisedBy?.turn === record.turn &&
					claimed.raisedBy.call === callId &&
					claimed.raisedBy.delegation === record.id &&
					!(await ctx.isHeldBySession?.(session.id, notification))
				) {
					await deps.runBoot(ctx.turnSettleName, {
						withdraw: { person: session.person, ids: [notification] },
					});
				}
				return forRuntime(answered, labels);
			},
			async confirmation(notification) {
				if (active.revoked || turnHandle.revoked)
					return refuse('The delegation has ended', ['confirmation']);
				if (!samePerson()) {
					await settleActive(active, 'stopped', {
						stopReason: 'session-changed',
						directTurn: options.directTurn,
					});
					return refuse('The person changed', ['confirmation']);
				}
				const revokedReason = checkDelegationLive(record);
				if (revokedReason) return stopRevoked(revokedReason);
				if (wallClockExceeded()) {
					await settleActive(active, 'limit', {
						limitReason: 'DELEGATION_LIMIT_EXCEEDED',
						directTurn: options.directTurn,
					});
					return fail(
						'DELEGATION_LIMIT_EXCEEDED',
						`Delegation '${record.id}' reached its time limit (${record.budget.seconds}s)`,
						'Increase the delegation seconds budget'
					);
				}
				// Synchronously check and reserve BOTH delegation and parent call budgets BEFORE ownership lookup (9.5).
				const parentCallsHit = turnHandle.spent.calls >= turnHandle.limits.calls;
				if (record.spent.calls >= record.budget.calls) {
					await settleActive(active, 'limit', {
						limitReason: 'DELEGATION_LIMIT_EXCEEDED',
						parentLimitExceeded: parentCallsHit,
						directTurn: options.directTurn,
					});
					if (parentCallsHit) turnHandle.onParentLimit();
					return fail(
						'DELEGATION_LIMIT_EXCEEDED',
						`Delegation '${record.id}' reached its call limit (${record.budget.calls})`,
						'Increase the delegation budget or reduce tool calls'
					);
				}
				if (parentCallsHit) {
					await settleActive(active, 'limit', {
						limitReason: 'DELEGATION_LIMIT_EXCEEDED',
						parentLimitExceeded: true,
						directTurn: options.directTurn,
					});
					turnHandle.onParentLimit();
					return fail(
						'DELEGATION_LIMIT_EXCEEDED',
						'The parent turn reached its call limit',
						'Start a new turn to continue'
					);
				}
				record.spent.calls += 1;
				turnHandle.spent.calls += 1;
				// Strictly delegation-scoped ownership: never let a child specialist read parent or sibling confirmations.
				if (typeof notification !== 'string' || !ownedByDelegation(notification)) {
					return refuse('No confirmation of this delegation has that id', ['notification']);
				}
				confirmationReads += 1;
				const trace: CopilotTraceV1 = {
					session: session.id,
					turn: record.turn,
					call: `dgc-confirmation-${confirmationReads}`,
					delegation: record.id,
				};
				const read = await deps.callAsCopilot(
					'confirmation-get',
					{ notification },
					trace,
					scopeArg,
					agentActor
				);
				const kept = taint.take(trace);
				return forRuntime(read, kept);
			},
		};
	}

	async function beginDelegation(
		turnHandle: TurnDelegationHandle,
		request: {
			specialist: string;
			input: unknown;
			budget?: Partial<DelegationBudgetV1>;
			agentMember?: string;
			scope?: ScopeV1;
		},
		liveSpent: { rounds: number; inputTokens: number; outputTokens: number },
		options: {
			context?: CommandContext;
			directTurn?: boolean;
			slotReserved?: boolean;
			onSlotCommitted?: () => void;
			onSettled?: ActiveDelegation['onSettled'];
		} = {}
	): Promise<
		| {
				ok: true;
				capability: CopilotDelegationCapabilityV1;
				record: CopilotDelegationV1;
				validatedInput: Record<string, unknown>;
		  }
		| {
				ok: false;
				error: CommandResult<never>;
				stoppedByRunStop?: boolean;
				record?: CopilotDelegationV1;
		  }
	> {
		const { session, limits } = turnHandle;
		if (turnHandle.revoked) {
			return {
				ok: false,
				error: fail(
					'COPILOT_PORT_REFUSED',
					'The turn has ended',
					'Start a new turn to delegate work'
				),
			};
		}
		if (activeBySession.has(session.id) || startingBySession.has(session.id)) {
			return {
				ok: false,
				error: fail(
					'DELEGATION_LIMIT_EXCEEDED',
					'A specialist delegation is already running in this turn',
					'Wait for the active delegation to finish'
				),
			};
		}
		if (turnHandle.delegationsStarted >= limits.delegations) {
			return {
				ok: false,
				error: fail(
					'DELEGATION_LIMIT_EXCEEDED',
					`This turn reached its delegation limit (${limits.delegations})`,
					'Start a new turn or raise copilot.turn.delegations'
				),
			};
		}
		const targetScope: ScopeV1 =
			request.scope ??
			(session.scope.project
				? { workspace: deps.workspace, project: session.scope.project }
				: { workspace: deps.workspace });

		let agent: AgentMemberV1 | undefined;
		if (request.agentMember !== undefined) {
			const admitted = admitAgentMember(request.agentMember, session.person, targetScope);
			if (!admitted.ok) return admitted;
			agent = admitted.agent;
		}

		const specialist = findSpecialist(request.specialist, targetScope);
		if (!specialist) {
			return { ok: false, error: specialistNotFound(request.specialist) };
		}

		const checkedInput = validateSpecialistInput(specialist, request.input);
		if (!checkedInput.ok) return checkedInput;

		const elapsedTurnMs =
			turnHandle.spent.elapsedMs + Math.max(0, deps.now() - turnHandle.startedAt);
		const remainingTurn = {
			calls: Math.max(0, limits.calls - turnHandle.spent.calls),
			rounds: Math.max(0, limits.iterations - liveSpent.rounds),
			inputTokens: Math.max(0, limits.inputTokens - liveSpent.inputTokens),
			outputTokens: Math.max(0, turnOutputMax(limits) - liveSpent.outputTokens),
			seconds: Math.max(0, Math.ceil((limits.seconds * 1000 - elapsedTurnMs) / 1000)),
		};
		const budget = computeDelegationBudget(
			request.budget,
			{ ...DELEGATION_BUDGET_DEFAULTS, ...specialist.budget },
			remainingTurn,
			limits
		);
		if (!budget) {
			return {
				ok: false,
				error: fail(
					'DELEGATION_LIMIT_EXCEEDED',
					'Insufficient remaining turn budget for this delegation',
					'Start a new turn or raise copilot.turn limits'
				),
			};
		}

		// Reserve session and delegation slot synchronously BEFORE any await (rolls back on failure).
		startingBySession.add(session.id);
		turnHandle.delegationsStarted += 1;
		let committed = false;
		let publishedActive: ActiveDelegation | undefined;
		const postAwaitFailure = (): CommandResult<never> | undefined => {
			if (turnHandle.revoked || deps.person() !== session.person) {
				return fail(
					'COPILOT_PORT_REFUSED',
					'The turn ended before delegation could start',
					'Start a new turn to try again'
				);
			}
			if (agent) {
				const reason = checkAgentLive(agent.id, agent.sponsor, targetScope);
				if (reason === 'sponsor-access-lost') return deps.kit.projectNotFound();
				if (reason === 'agent-suspended') {
					return fail(
						'AGENT_SPONSOR_MISMATCH',
						'The agent member is no longer active',
						'Check agent member standing with agent-member-list'
					);
				}
			}
			return findSpecialist(request.specialist, targetScope)
				? undefined
				: specialistNotFound(request.specialist);
		};
		let releaseSlot: (() => void) | undefined;
		let startup: { end(): void } | undefined;
		try {
			if (!options.slotReserved && ctx.reserveRunSlot) {
				releaseSlot = await ctx.reserveRunSlot();
				if (!releaseSlot) {
					return {
						ok: false,
						error:
							ctx.activeCapFailure?.() ??
							fail(
								'QUOTA_EXCEEDED',
								'Workspace reached the active run limit',
								'Stop an active run with run-stop or wait for a run to finish',
								true
							),
					};
				}
			}
			const inheritedTaint = await taint.sourcesOf(session.id);
			const parentRun = options.directTurn ? undefined : turnHandle.runId;
			const preWriteFail = postAwaitFailure();
			if (preWriteFail || ctx.isRunStopAuthorized?.(undefined, parentRun)) {
				return {
					ok: false,
					error:
						preWriteFail ??
						fail(
							'COPILOT_PORT_REFUSED',
							'The turn ended before delegation could start',
							'Start a new turn to try again'
						),
				};
			}

			const id = `dlg_${randomHex16(options.context)}`;
			const runId = `run_${randomHex16(options.context)}`;
			const now = deps.now();
			const record: CopilotDelegationV1 = {
				id,
				runId,
				session: session.id,
				turn: turnHandle.turn.seq,
				person: session.person,
				specialist: specialist.qualifiedId,
				...(agent ? { agentMember: agent.id, sponsor: agent.sponsor } : {}),
				scope: targetScope,
				state: 'running',
				budget,
				spent: { calls: 0, rounds: 0, inputTokens: 0, outputTokens: 0, seconds: 0 },
				calls: [],
				inheritedTaint: [...inheritedTaint],
				taint: [],
				tainted: inheritedTaint.length > 0,
				startedAt: now,
			};

			const tools = specialistToolsFor(specialist, targetScope);
			const initialRun = buildDelegationRun(record, parentRun, now, undefined, ctx.sanitizeOpts);
			const active: ActiveDelegation = {
				record,
				specialist,
				input: checkedInput.value,
				...(agent?.guidance !== undefined ? { guidance: agent.guidance } : {}),
				tools,
				controller: new AbortController(),
				revoked: false,
				settled: false,
				isWaiting: false,
				...(parentRun !== undefined ? { parentRun } : {}),
				startedMs: now,
				priorElapsedMs: 0,
				pending: new Map(),
				turnHandle,
				...(options.onSettled ? { onSettled: options.onSettled } : {}),
			};
			// Track startup & register cancellable handle BEFORE publishing the run row so `run-stop` awaits
			// the initial batch + `run-settle (started)` and cancels both child run and delegation row cleanly.
			startup = ctx.beginRunStartup?.(runId, {
				...(parentRun !== undefined ? { parentRun } : {}),
				session: session.id,
				turn: turnHandle.turn.seq,
			});
			publishedActive = active;
			activeBySession.set(session.id, active);
			activeById.set(record.id, active);

			await taint.writeDelegation(session.id, structuredClone(record), {
				table: RUN_TABLE,
				id: initialRun.id,
				row: initialRun as unknown as Record<string, unknown>,
			});
			releaseSlot?.();
			options.onSlotCommitted?.();
			const startedOutcome = await recordStartOrCleanup({
				recordStarted: () =>
					ctx.onRunEvent?.('started', structuredClone(record), parentRun) ??
					Promise.resolve(undefined),
				store: deps.store,
				backingTable: COPILOT_DELEGATION_TABLE,
				backingId: record.id,
				runTable: RUN_TABLE,
				runId,
				now: deps.now,
			});
			if (startedOutcome && !startedOutcome.ok) return { ok: false, error: startedOutcome.error };
			startup?.end();
			if (ctx.hasPendingRunStop?.(runId, parentRun)) await ctx.waitRunStop?.(runId, parentRun);
			if (active.stoppedByRunStop || active.revoked || startedOutcome?.stopped) {
				const stoppedRecord: CopilotDelegationV1 = {
					...active.record,
					state: 'stopped',
					stopReason: active.record.stopReason ?? 'user-stopped',
					finishedAt: active.record.finishedAt ?? deps.now(),
				};
				return {
					ok: false,
					stoppedByRunStop: true,
					record: stoppedRecord,
					error: fail(
						'COPILOT_PORT_REFUSED',
						'The delegation was stopped before starting',
						'Start a new delegation if needed'
					),
				};
			}
			const postWriteFail = postAwaitFailure();
			if (postWriteFail) {
				const reason = agent ? checkAgentLive(agent.id, agent.sponsor, targetScope) : undefined;
				const stopReason: CopilotDelegationV1['stopReason'] =
					reason ?? (deps.person() !== session.person ? 'session-changed' : 'parent-stopped');
				const stoppedRecord: CopilotDelegationV1 = {
					...record,
					state: 'stopped',
					stopReason,
					finishedAt: deps.now(),
				};
				await taint.writeDelegation(session.id, stoppedRecord);
				await ctx.onRunEvent?.('stopped', stoppedRecord, parentRun);
				return { ok: false, error: postWriteFail };
			}
			upsertTurnDelegationSummary(turnHandle.turn, record);
			committed = true;
			const capability = buildCapability(active, { directTurn: options.directTurn });
			return { ok: true, capability, record, validatedInput: checkedInput.value };
		} finally {
			startup?.end();
			releaseSlot?.();
			startingBySession.delete(session.id);
			if (!committed) {
				if (publishedActive) {
					if (activeBySession.get(session.id) === publishedActive) {
						activeBySession.delete(session.id);
					}
					activeById.delete(publishedActive.record.id);
				}
				turnHandle.delegationsStarted -= 1;
			}
		}
	}

	async function resumeWaitingDelegation(
		sessionId: string,
		turnHandle: TurnDelegationHandle,
		options: { onSettled?: ActiveDelegation['onSettled'] } = {}
	): Promise<
		| {
				status: 'resumed';
				capability: CopilotDelegationCapabilityV1;
				waiting: WaitingDelegation;
		  }
		| { status: 'revoked'; record: CopilotDelegationV1 }
		| { status: 'none' }
	> {
		const list = waitingBySession.get(sessionId);
		const idx = list ? list.findIndex((item) => item.record.turn === turnHandle.turn.seq) : -1;
		if (!list || idx < 0) return { status: 'none' };
		const [held] = list.splice(idx, 1);
		if (!held) return { status: 'none' };
		if (list.length === 0) waitingBySession.delete(sessionId);

		const revokedReason = checkResumeAccess(held.record);
		if (revokedReason) {
			held.stopped = true;
			const stopped: CopilotDelegationV1 = {
				...held.record,
				state: 'stopped',
				stopReason: revokedReason,
				finishedAt: deps.now(),
			};
			await taint.writeDelegation(sessionId, stopped);
			await ctx.onRunEvent?.('stopped', stopped, held.parentRun);
			upsertTurnDelegationSummary(turnHandle.turn, stopped);
			return { status: 'revoked', record: stopped };
		}

		const record: CopilotDelegationV1 = {
			...structuredClone(held.record),
			state: 'running',
		};
		const active: ActiveDelegation = {
			record,
			specialist: held.specialist,
			input: structuredClone(held.input),
			...(held.guidance !== undefined ? { guidance: held.guidance } : {}),
			tools: specialistToolsFor(held.specialist, record.scope),
			controller: new AbortController(),
			revoked: false,
			settled: false,
			isWaiting: false,
			...(held.parentRun !== undefined ? { parentRun: held.parentRun } : {}),
			startedMs: deps.now(),
			priorElapsedMs: held.elapsedMs,
			pending: new Map(),
			turnHandle,
			...(options.onSettled ? { onSettled: options.onSettled } : {}),
		};
		activeBySession.set(sessionId, active);
		activeById.set(record.id, active);
		await ctx.onRunEvent?.('updated', structuredClone(record), held.parentRun);
		const capability = buildCapability(active, { directTurn: held.directTurn });
		return { status: 'resumed', capability, waiting: held };
	}

	async function stopSessionDelegations(
		sessionId: string,
		stopReason: CopilotDelegationV1['stopReason'],
		turn?: CopilotTurnV1,
		options: { withdraw?: boolean } = {}
	): Promise<string[]> {
		const collected = new Set<string>();
		const shouldWithdraw = options.withdraw !== false;
		const active = activeBySession.get(sessionId);
		if (active) {
			for (const id of active.pending.keys()) collected.add(id);
			await settleActive(active, 'stopped', {
				stopReason,
				skipWithdraw: !shouldWithdraw,
			});
		}
		const heldList = waitingBySession.get(sessionId);
		if (heldList && heldList.length > 0) {
			waitingBySession.delete(sessionId);
			for (const held of heldList) {
				held.stopped = true;
				const stopped: CopilotDelegationV1 = {
					...held.record,
					state: 'stopped',
					stopReason,
					finishedAt: deps.now(),
				};
				await taint.writeDelegation(sessionId, stopped);
				await ctx.onRunEvent?.('stopped', stopped, held.parentRun);
				if (turn) upsertTurnDelegationSummary(turn, stopped);
				for (const id of held.pending.keys()) collected.add(id);
				if (shouldWithdraw && held.pending.size > 0) {
					await withdrawPending(
						{ id: sessionId, person: held.record.person } as CopilotSessionV1,
						held.pending
					);
				}
			}
		}
		return [...collected];
	}

	async function stopAll(stopReason: 'session-changed' | 'user-stopped'): Promise<void> {
		const sessions = new Set<string>([...activeBySession.keys(), ...waitingBySession.keys()]);
		await Promise.all([...sessions].map((id) => stopSessionDelegations(id, stopReason)));
	}

	/** Live revocation across all committed mutators including hosted `trust-record-settle` (9.5, T41, D179, #5634). */
	function onCommitted(command: string, success = true): Promise<void> | undefined {
		// An app whose server no longer answers has no specialists, so asking it again counts however that ended (#5634).
		if (!(success || command === 'app-instance-refresh')) return undefined;
		if (!REVOCATION_MUTATORS.has(command)) return undefined;
		if (activeBySession.size === 0 && waitingBySession.size === 0) return undefined;
		return (async () => {
			for (const active of [...activeBySession.values()]) {
				const reason = checkDelegationLive(active.record);
				if (!reason) continue;
				const seq = active.record.turn;
				const sessionId = active.record.session;
				await settleActive(active, 'stopped', { stopReason: reason });
				await ctx.onDirectDelegationRevoked?.(sessionId, seq, reason);
			}
			for (const [sessionId, list] of [...waitingBySession.entries()]) {
				const remaining: WaitingDelegation[] = [];
				const revoked: Array<{
					held: WaitingDelegation;
					reason: RevokedReason;
				}> = [];
				for (const held of list) {
					const reason = checkDelegationLive(held.record);
					if (reason) {
						held.stopped = true;
						revoked.push({ held, reason });
					} else remaining.push(held);
				}
				if (revoked.length === 0) continue;
				if (remaining.length > 0) waitingBySession.set(sessionId, remaining);
				else waitingBySession.delete(sessionId);
				for (const { held, reason } of revoked) {
					const stopped: CopilotDelegationV1 = {
						...held.record,
						state: 'stopped',
						stopReason: reason,
						finishedAt: deps.now(),
					};
					await taint.writeDelegation(sessionId, stopped);
					await ctx.onRunEvent?.('stopped', stopped, held.parentRun);
					// Settle/remove any waiting direct-delegation turn BEFORE withdrawing confirmations so
					// `observe('withdrawn')` cannot trigger `resume()` and spawn an `agent:copilot` chat turn!
					const settledDirect = await ctx.onWaitingDelegationRevoked?.(sessionId, stopped);
					if (settledDirect !== true && held.pending.size > 0) {
						await withdrawPending(
							{ id: sessionId, person: held.record.person } as CopilotSessionV1,
							held.pending
						);
					}
				}
			}
		})();
	}

	function onDelegationTainted(delegationId: string, sources: readonly string[]): void {
		const active = activeById.get(delegationId);
		if (!active) return;
		const known = new Set(active.record.taint);
		for (const source of sources) {
			if (!known.has(source)) {
				active.record.taint.push(source);
				known.add(source);
			}
		}
		active.record.tainted =
			active.record.inheritedTaint.length > 0 || active.record.taint.length > 0;
		upsertTurnDelegationSummary(active.turnHandle.turn, active.record);
	}

	async function listForSession(
		sessionId: string,
		loadedTurns: ReadonlySet<number>
	): Promise<CopilotDelegationV1[]> {
		const listed = await deps.store.list<CopilotDelegationV1>(COPILOT_DELEGATION_TABLE, {
			session: sessionId,
		} as never);
		const active = activeBySession.get(sessionId);
		const waitingMap = new Map(
			(waitingBySession.get(sessionId) ?? []).map((item) => [item.record.id, item.record])
		);
		return listed.data
			.filter((row) => row.session === sessionId && loadedTurns.has(row.turn))
			.map((row) => {
				if (active && active.record.id === row.id) return structuredClone(active.record);
				const held = waitingMap.get(row.id);
				if (held) return structuredClone(held);
				return structuredClone(row);
			})
			.sort((a, b) => a.turn - b.turn || a.startedAt - b.startedAt || (a.id < b.id ? -1 : 1));
	}

	function replaceConfirmation(
		sessionId: string,
		oldId: string,
		next: { id: string; expiresAt: number }
	): void {
		for (const item of [
			activeBySession.get(sessionId),
			...(waitingBySession.get(sessionId) ?? []),
		]) {
			if (!item) continue;
			if (item.pending.delete(oldId)) item.pending.set(next.id, next.expiresAt);
			for (const call of item.record.calls) {
				if (call.notification === oldId) call.notification = next.id;
			}
		}
	}

	const stopMaps = { activeBySession, activeById, waitingBySession };
	const stopOneForRunStop = (
		delegationId: string | undefined,
		sessionId: string,
		seq: number,
		now: number
	) => stopOneDelegationForRunStop(stopMaps, delegationId, sessionId, seq, now);
	const stopTurnDelegationsForRunStop = (sessionId: string, seq: number, now: number) =>
		stopTurnDelegationsForRunStopWith(stopMaps, sessionId, seq, now);

	return {
		descriptorsFor,
		toldIn,
		findSpecialist,
		specialistNotFound,
		validateSpecialistInput,
		admitAgentMember,
		beginDelegation,
		resumeWaitingDelegation,
		stopSessionDelegations,
		stopOneForRunStop,
		stopTurnDelegationsForRunStop,
		stopAll,
		onCommitted,
		onDelegationTainted,
		listForSession,
		replaceConfirmation,
		waitingOf: (sessionId: string) => waitingBySession.get(sessionId)?.[0],
		waitingListOf: (sessionId: string) => waitingBySession.get(sessionId) ?? [],
		activeOf: (sessionId: string) => activeBySession.get(sessionId),
	};
}

export type DelegationManager = ReturnType<typeof createDelegationManager>;
