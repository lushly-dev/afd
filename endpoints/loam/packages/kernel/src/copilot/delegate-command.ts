/**
 * @fileoverview Direct human `copilot-delegate` command (phase 5 specification, 9.5):
 * exposes specialist delegation directly through the palette and console without requiring a chat prompt,
 * enforcing `SHELL_EXPOSE` + `HUMAN_COMMANDS`, provider resolution/pinning, agent-member sponsor and scope
 * checks, specialist schema validation, budget clamping, and waiting up to `MESSAGE_WAIT_MS`.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import type { ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import type { ScopeV1 } from '../scope/records.js';
import {
	COPILOT_DELEGATION_TABLE,
	type DelegationManager,
	type TurnDelegationHandle,
} from './delegations.js';
import type { CopilotDeps } from './deps.js';
import { SUGGESTIONS } from './pending.js';
import type { ResumeDelegationParams, ResumedDelegationV1 } from './resume-delegation.js';
import type {
	CopilotAgentCapabilityV1,
	CopilotDelegationV1,
	CopilotProviderV1,
	CopilotRunV1,
	CopilotSessionV1,
	CopilotTurnLimitsV1,
	CopilotTurnOutcomeV1,
	CopilotTurnV1,
} from './types.js';

export interface DirectTurnOps {
	sessionTable: string;
	turnTable: string;
	waitMs: number;
	turnId(session: string, seq: number): string;
	epoch(): number;
	markStarting(sessionId: string): void;
	unmarkStarting(sessionId: string): void;
	endWaiting(session: string, seq: number | undefined, state: 'done' | 'stopped'): Promise<unknown>;
	turnsOf(session: string): Promise<CopilotTurnV1[]>;
	startLive(
		session: CopilotSessionV1,
		turn: CopilotTurnV1,
		limits: CopilotTurnLimitsV1
	): {
		handle: TurnDelegationHandle;
		settled: Promise<CopilotTurnV1>;
		signal: AbortSignal;
		agent: CopilotAgentCapabilityV1;
		register(): void;
		unregister(): void;
		isStopped(): boolean;
		activate(): void;
		finish(
			outcome: Partial<CopilotTurnOutcomeV1> & { state: CopilotTurnOutcomeV1['state'] }
		): Promise<unknown>;
	};
}

export interface DelegateCommandHost {
	deps: CopilotDeps;
	delegations: DelegationManager;
	providers(): readonly CopilotProviderV1[];
	own(person: string, id: string): Promise<CopilotSessionV1 | undefined>;
	sessionNotFound(id: string): CommandResult<never>;
	newSessionId(context: CommandContext): string;
	scopeOf(context: CommandContext): { project?: string };
	currentLimits(): CopilotTurnLimitsV1;
	isBusy(sessionId: string): boolean;
	reserveRunSlot(): Promise<(() => void) | undefined>;
	activeCapFailure(): CommandResult<never>;
	fail: (
		code: Parameters<CopilotDeps['kit']['kernelFailure']>[0],
		message: string,
		suggestion: string,
		retryable?: boolean
	) => CommandResult<never>;
	directOps: DirectTurnOps;
}

/**
 * Resume a waiting delegation before resuming (or settling) its turn (9.5). Few turns hold one, so the work is
 * `resume-delegation.ts`'s, loaded with the first that does; a turn whose load fails ends as failed.
 */
export async function resumeWaitingDelegationForTurn(
	params: ResumeDelegationParams
): Promise<ResumedDelegationV1> {
	const { delegations, session, seq, signal, finish } = params;
	if (!delegations.waitingListOf(session.id).some((item) => item.record.turn === seq))
		return { done: false, extraContinuation: '' };
	const loaded = await import('./resume-delegation.js').catch(() => undefined);
	// Stopped while it loaded: the stop settled the turn and what it held.
	if (signal.aborted) return { done: true };
	if (!loaded) {
		await finish({ state: 'failed', failure: { code: 'COPILOT_RUNTIME_FAILED' } });
		return { done: true };
	}
	return loaded.resumeDelegation(params);
}

const BUDGET_INT = { type: 'integer' as const, minimum: 1, maximum: Number.MAX_SAFE_INTEGER };

export function createDelegateCommand(host: DelegateCommandHost): ZodCommandDefinition {
	const { deps, delegations, fail } = host;
	const { kit } = deps;
	const { z } = kit;

	const budgetSchema = z.optional(
		z.strictObject({
			calls: z.optional(z.int().check(z.minimum(1))),
			rounds: z.optional(z.int().check(z.minimum(1))),
			inputTokens: z.optional(z.int().check(z.minimum(1))),
			outputTokens: z.optional(z.int().check(z.minimum(1))),
			seconds: z.optional(z.int().check(z.minimum(1))),
		})
	);

	const delegateInput = z.strictObject({
		session: z.optional(z.string().check(z.minLength(1), z.maxLength(64))),
		specialist: z.string().check(z.minLength(1), z.maxLength(128)),
		input: z.optional(z.unknown()),
		budget: budgetSchema,
		agentMember: z.optional(z.string().check(z.minLength(1), z.maxLength(64))),
		project: z.optional(z.string().check(z.minLength(1), z.maxLength(256))),
		wait: z.optional(z.boolean()),
	});

	return kit.define<
		typeof delegateInput,
		{
			session: string;
			turn: number;
			run: string;
			delegation: CopilotDelegationV1;
			output?: string;
		}
	>({
		name: 'copilot-delegate',
		title: 'Delegate to a specialist',
		description:
			'Delegate focused work to a specialist an app contributes, with typed input, a strict budget, and sponsor checks',
		category: 'copilot',
		mutation: true,
		executionTime: 'slow',
		input: delegateInput,
		jsonSchema: {
			type: 'object',
			properties: {
				session: { type: 'string', minLength: 1, maxLength: 64 },
				specialist: { type: 'string', minLength: 1, maxLength: 128 },
				input: {} as never,
				budget: {
					type: 'object',
					properties: {
						calls: BUDGET_INT,
						rounds: BUDGET_INT,
						inputTokens: BUDGET_INT,
						outputTokens: BUDGET_INT,
						seconds: BUDGET_INT,
					},
					additionalProperties: false,
				},
				agentMember: { type: 'string', minLength: 1, maxLength: 64 },
				project: { type: 'string', minLength: 1, maxLength: 256 },
				wait: { type: 'boolean' },
			},
			required: ['specialist'],
			additionalProperties: false,
		},
		async handler(input, context) {
			const enteredAt = deps.now();
			const person = kit.personOf(context);
			const configured = host.providers();

			let session: CopilotSessionV1 | undefined;
			let createSession = false;
			if (input.session !== undefined) {
				session = await host.own(person, input.session);
				if (!session) return host.sessionNotFound(input.session);
				// Resolve pinned session provider BEFORE empty-list check so removing the last provider returns COPILOT_PROVIDER_UNKNOWN.
				if (
					session.provider.length > 0 &&
					!configured.some((entry) => entry.id === session?.provider)
				) {
					return fail(
						'COPILOT_PROVIDER_UNKNOWN',
						`The session's provider '${session.provider}' is not configured here`,
						SUGGESTIONS.PROVIDER_UNKNOWN
					);
				}
				if (configured.length === 0 || !deps.options?.runner) {
					return fail(
						'COPILOT_PROVIDER_MISSING',
						'No model is configured for the copilot',
						deps.providerMissing?.() ?? SUGGESTIONS.PROVIDER_MISSING
					);
				}
				if (host.isBusy(session.id)) {
					return fail(
						'COPILOT_TURN_RUNNING',
						'A turn of this session is still running',
						SUGGESTIONS.TURN_RUNNING,
						true
					);
				}
			} else {
				if (configured.length === 0 || !deps.options?.runner) {
					return fail(
						'COPILOT_PROVIDER_MISSING',
						'No model is configured for the copilot',
						deps.providerMissing?.() ?? SUGGESTIONS.PROVIDER_MISSING
					);
				}
			}

			const providerId = session
				? session.provider
				: configured.some((entry) => entry.id === deps.options?.default)
					? (deps.options?.default as string)
					: (configured[0]?.id ?? '');
			const provider = configured.find((entry) => entry.id === providerId);
			if (!provider) {
				return fail(
					'COPILOT_PROVIDER_UNKNOWN',
					`The session's provider '${providerId}' is not configured here`,
					SUGGESTIONS.PROVIDER_UNKNOWN
				);
			}

			// Resolve target scope and check agentMember + project access BEFORE creating any session (9.5, T41).
			let targetProject: string | undefined;
			let projectMissing = false;
			if (input.project !== undefined) {
				const resolved = deps.resolveProject?.(input.project);
				if (resolved === undefined) projectMissing = true;
				else targetProject = resolved;
			} else if (session !== undefined) {
				targetProject = session.scope.project;
			} else {
				targetProject = host.scopeOf(context).project;
			}
			const targetScope: ScopeV1 = targetProject
				? { workspace: deps.workspace, project: targetProject }
				: { workspace: deps.workspace };

			if (input.agentMember !== undefined) {
				// Validate agent status & sponsor first (AGENT_SPONSOR_MISMATCH), then project existence & decideAccess (PROJECT_NOT_FOUND).
				const checkedAgent = delegations.admitAgentMember(
					input.agentMember,
					person,
					projectMissing && input.project !== undefined
						? { workspace: deps.workspace, project: input.project }
						: targetScope
				);
				if (!checkedAgent.ok) return checkedAgent.error;
				if (projectMissing) return kit.projectNotFound();
			} else {
				if (projectMissing || deps.allows?.(context.actor, targetScope) === false) {
					return kit.projectNotFound();
				}
			}

			// Validate specialist existence and input schema BEFORE creating any session.
			const specialist = delegations.findSpecialist(input.specialist, targetScope);
			if (!specialist) {
				return fail(
					'SPECIALIST_NOT_FOUND',
					`No eligible specialist '${input.specialist}' is available in this scope`,
					'Check installed ready apps with app-get to list available specialists'
				);
			}
			const validatedInput = delegations.validateSpecialistInput(specialist, input.input);
			if (!validatedInput.ok) return validatedInput.error;

			// Reserve an active run slot atomically BEFORE creating any session or turn when all RUN_CAP slots are active.
			const releaseSlot = await host.reserveRunSlot();
			if (!releaseSlot) return host.activeCapFailure();
			if (session && host.isBusy(session.id)) {
				releaseSlot();
				return fail(
					'COPILOT_TURN_RUNNING',
					'A turn of this session is still running',
					'Wait for the running turn to finish or stop it with copilot-turn-stop',
					true
				);
			}

			if (!session) {
				createSession = true;
				session = {
					id: host.newSessionId(context),
					scope: targetScope.project ? { project: targetScope.project } : {},
					person,
					provider: provider.id,
					title: `${specialist.title}`.slice(0, 80) || 'Untitled',
					taint: [],
					createdAt: kit.callNow(context),
				};
			}

			const { directOps } = host;
			directOps.markStarting(session.id);
			const startedEpoch = directOps.epoch();
			let turn: CopilotTurnV1;
			let live: ReturnType<DirectTurnOps['startLive']> | undefined;
			let finalRecord: CopilotDelegationV1 | undefined;
			let finalOutput: string | undefined;
			let begun: Awaited<ReturnType<DelegationManager['beginDelegation']>> | undefined;
			try {
				if (createSession) await deps.store.create(directOps.sessionTable, session);
				await directOps.endWaiting(session.id, undefined, 'done');
				const previous = await directOps.turnsOf(session.id);
				if (directOps.epoch() !== startedEpoch || deps.person() !== session.person) {
					return fail(
						'SESSION_CHANGED',
						'Who is signed in changed before the delegation could start',
						'Start a new session and try again'
					);
				}
				const seq = (previous.at(-1)?.seq ?? 0) + 1;
				turn = {
					session: session.id,
					seq,
					text: `[delegate] ${specialist.qualifiedId}`,
					attach: [],
					state: 'running',
					calls: [],
					reply: '',
					usage: { inputTokens: 0, outputTokens: 0 },
				};
				await deps.store.create(directOps.turnTable, {
					id: directOps.turnId(session.id, seq),
					...turn,
				});
				live = directOps.startLive(session, turn, host.currentLimits());
				// Register live handle BEFORE `beginDelegation` publishes `RUN_TABLE` so a racing `run-stop` cancels it cleanly.
				live.register();
				begun = await delegations.beginDelegation(
					live.handle,
					{
						specialist: specialist.qualifiedId,
						input: validatedInput.value,
						...(input.budget !== undefined ? { budget: input.budget } : {}),
						...(input.agentMember !== undefined ? { agentMember: input.agentMember } : {}),
						scope: targetScope,
					},
					{ rounds: 0, inputTokens: 0, outputTokens: 0 },
					{
						context,
						directTurn: true,
						slotReserved: true,
						onSlotCommitted: releaseSlot,
						onSettled: (record, output) => {
							finalRecord = record;
							finalOutput = output;
						},
					}
				);
				if (directOps.epoch() !== startedEpoch || deps.person() !== session.person) {
					if (begun.ok) {
						await begun.capability.end('stopped', undefined, undefined, '');
					}
					await live.finish({ state: 'stopped', stoppedBy: 'session-changed' });
					return fail(
						'SESSION_CHANGED',
						'Who is signed in changed before the delegation could start',
						'Start a new session and try again'
					);
				}
				if (!begun.ok) {
					if (begun.stoppedByRunStop && begun.record) {
						live.unregister();
						return kit.success({
							session: session.id,
							turn: turn.seq,
							run: begun.record.runId,
							delegation: structuredClone(begun.record),
						});
					}
					await live.finish({
						state: 'failed',
						failure: { code: begun.error.error?.code ?? 'DELEGATION_LIMIT_EXCEEDED' },
					});
					return begun.error;
				}
				if (live.isStopped()) {
					live.unregister();
					return kit.success({
						session: session.id,
						turn: turn.seq,
						run: begun.record.runId,
						delegation: {
							...structuredClone(begun.record),
							state: 'stopped',
							stopReason: 'user-stopped',
						},
					});
				}
				live.activate();
			} catch (error) {
				if (live) {
					await live.finish({
						state: 'failed',
						failure: { code: 'COPILOT_RUNTIME_FAILED' },
					});
				}
				throw error;
			} finally {
				releaseSlot();
				directOps.unmarkStarting(session.id);
			}
			const runner = deps.options?.runner;
			if (live.isStopped()) {
				return kit.success({
					session: session.id,
					turn: turn.seq,
					run: begun.record.runId,
					delegation: {
						...structuredClone(begun.record),
						state: 'stopped',
						stopReason: 'user-stopped',
					},
				});
			}
			if (!runner) {
				await live.finish({ state: 'failed', failure: { code: 'COPILOT_RUNTIME_FAILED' } });
			} else {
				try {
					runner.start({
						session,
						turn: turn.seq,
						runId: deps.options?.takeRunId?.(session.id) ?? `run_${session.id}_${turn.seq}`,
						provider: { id: provider.id, kind: provider.kind, model: provider.model },
						history: [],
						text: '',
						agent: live.agent,
						settle: (outcome) => void live.finish(outcome),
						signal: live.signal,
						limits: { ...live.handle.limits },
						directDelegation: { capability: begun.capability, input: begun.validatedInput },
					});
				} catch {
					await live.finish({ state: 'failed', failure: { code: 'COPILOT_RUNTIME_FAILED' } });
				}
			}
			if (input.wait === false) {
				return kit.success({
					session: session.id,
					turn: turn.seq,
					run: begun.record.runId,
					delegation: structuredClone(begun.record),
				});
			}
			let timer: ReturnType<typeof setTimeout> | undefined;
			const waitMs = Math.max(0, directOps.waitMs - Math.max(0, deps.now() - enteredAt));
			await Promise.race([
				live.settled,
				new Promise<undefined>((done) => {
					timer = setTimeout(() => done(undefined), waitMs);
				}),
			]);
			clearTimeout(timer);
			const latest =
				finalRecord ??
				delegations.activeOf(session.id)?.record ??
				delegations.waitingOf(session.id)?.record ??
				(await deps.store.get<CopilotDelegationV1>(COPILOT_DELEGATION_TABLE, begun.record.id)) ??
				begun.record;
			return kit.success({
				session: session.id,
				turn: turn.seq,
				run: latest.runId,
				delegation: structuredClone(latest),
				...(finalOutput !== undefined ? { output: finalOutput } : {}),
			});
		},
	}) as unknown as ZodCommandDefinition;
}

export type { CopilotRunV1, CopilotTurnV1, TurnDelegationHandle };
