/**
 * @fileoverview A waiting delegation's resumption, before its parent turn's (phase 5 specification, 9.5): split from
 * `delegate-command.ts` and loaded by it with the first turn that holds one, outside the `late-copilot` chunk.
 */

import { directDelegationRefusalCapability } from './copilot-aux.js';
import type { DelegationManager, TurnDelegationHandle } from './delegations.js';
import { continuation } from './pending.js';
import type {
	CopilotAgentCapabilityV1,
	CopilotDelegationV1,
	CopilotProviderV1,
	CopilotRunnerV1,
	CopilotSessionV1,
	CopilotTurnLimitsV1,
	CopilotTurnOutcomeV1,
} from './types.js';

export interface ResumeDelegationParams {
	delegations: DelegationManager;
	session: CopilotSessionV1;
	seq: number;
	provider: CopilotProviderV1;
	runner: CopilotRunnerV1;
	ended: ReadonlyArray<{ id: string; command: string; state: string }>;
	directDelegation: boolean;
	turnHandle: TurnDelegationHandle;
	agent: CopilotAgentCapabilityV1;
	signal: AbortSignal;
	spent: {
		usage: { inputTokens: number; outputTokens: number };
		rounds: number;
		unitOutput?: number;
	};
	limits: CopilotTurnLimitsV1;
	finish: (
		outcome: Partial<CopilotTurnOutcomeV1> & { state: CopilotTurnOutcomeV1['state'] }
	) => Promise<unknown>;
}

/**
 * `done: true` when the turn itself was already handled (direct delegation or re-waiting), or `extraContinuation` to
 * append to the parent turn's continuation message.
 */
export type ResumedDelegationV1 = { done: true } | { done: false; extraContinuation: string };

export async function resumeDelegation(
	params: ResumeDelegationParams
): Promise<ResumedDelegationV1> {
	const {
		delegations,
		session,
		seq,
		provider,
		runner,
		ended,
		directDelegation,
		turnHandle,
		agent,
		signal,
		spent,
		limits,
		finish,
	} = params;
	const matchingWaiting = delegations
		.waitingListOf(session.id)
		.filter((item) => item.record.turn === seq);
	if (matchingWaiting.length === 0) return { done: false, extraContinuation: '' };
	const directAgent = directDelegationRefusalCapability(agent.refuse);
	const extraParts: string[] = [];
	let remaining = matchingWaiting.length;
	while (remaining > 0) {
		remaining -= 1;
		let settledDelegation:
			| { record: CopilotDelegationV1; output?: string; framedOutput?: string }
			| undefined;
		const resumed = await delegations.resumeWaitingDelegation(session.id, turnHandle, {
			onSettled: (record, output, framedOutput) => {
				settledDelegation = {
					record,
					...(output !== undefined ? { output } : {}),
					...(framedOutput !== undefined ? { framedOutput } : {}),
				};
			},
		});
		if (resumed.status === 'none') break;
		if (resumed.status === 'revoked') {
			if (directDelegation) {
				await finish({
					state: 'stopped',
					stoppedBy: resumed.record.stopReason === 'session-changed' ? 'session-changed' : 'person',
				});
				return { done: true };
			}
			extraParts.push(
				`\n[Loam] Delegated specialist ${resumed.record.specialist} was stopped (${resumed.record.stopReason ?? 'revoked'}).`
			);
			continue;
		}
		// Strictly filter ended confirmations to those owned by THIS delegation so parent IDs never leak.
		const ownEnded = ended.filter((item) => resumed.waiting.pending.has(item.id));
		const text = continuation(ownEnded);
		if (directDelegation) {
			try {
				runner.start({
					session,
					turn: seq,
					runId: `run_${session.id}_${seq}_${spent.rounds}`,
					provider: { id: provider.id, kind: provider.kind, model: provider.model },
					history: [],
					text,
					agent: directAgent,
					settle: (outcome) => void finish(outcome),
					signal,
					spent: {
						usage: { ...spent.usage },
						rounds: spent.rounds,
						unitOutput: spent.unitOutput ?? 0,
					},
					limits: { ...limits },
					directDelegation: {
						capability: resumed.capability,
						input: resumed.waiting.input,
						replyBefore: resumed.waiting.replyBefore,
						continuationText: text,
					},
				});
			} catch {
				await finish({ state: 'failed', failure: { code: 'COPILOT_RUNTIME_FAILED' } });
			}
			return { done: true };
		}
		const childOutcome = await new Promise<CopilotTurnOutcomeV1>((resolveChild) => {
			let settled = false;
			const done = (outcome: CopilotTurnOutcomeV1) => {
				if (settled) return;
				settled = true;
				signal.removeEventListener('abort', onAbort);
				resolveChild(outcome);
			};
			const onAbort = () =>
				done({
					state: 'stopped',
					stoppedBy: 'person',
					reply: '',
					usage: { ...turnHandle.spent.usage },
					rounds: turnHandle.spent.rounds,
				});
			if (signal.aborted) {
				onAbort();
				return;
			}
			signal.addEventListener('abort', onAbort, { once: true });
			try {
				runner.start({
					session,
					turn: seq,
					runId: `run_${session.id}_${seq}_dlg_${turnHandle.spent.rounds}`,
					provider: { id: provider.id, kind: provider.kind, model: provider.model },
					history: [],
					text,
					agent: directAgent,
					settle: done,
					signal,
					spent: {
						usage: { ...turnHandle.spent.usage },
						rounds: turnHandle.spent.rounds,
						unitOutput: spent.unitOutput ?? 0,
					},
					limits: { ...limits },
					directDelegation: {
						capability: resumed.capability,
						input: resumed.waiting.input,
						replyBefore: resumed.waiting.replyBefore,
						continuationText: text,
					},
				});
			} catch {
				done({ state: 'failed', reply: '', usage: { ...turnHandle.spent.usage } });
			}
		});
		turnHandle.spent.rounds = childOutcome.rounds ?? turnHandle.spent.rounds;
		turnHandle.spent.usage = childOutcome.usage ?? turnHandle.spent.usage;
		if (signal.aborted || turnHandle.revoked) {
			return { done: true };
		}
		// Only a parent-turn budget exhaustion stops the parent turn; a child-only limit returns a structured failure to the parent (9.5).
		if (
			childOutcome.state === 'stopped' &&
			childOutcome.stoppedBy === 'limit' &&
			childOutcome.parentLimitExceeded === true
		) {
			await finish({
				state: 'stopped',
				stoppedBy: 'limit',
				usage: turnHandle.spent.usage,
				rounds: turnHandle.spent.rounds,
			});
			return { done: true };
		}
		if (turnHandle.pending.size > 0) {
			await finish({
				state: 'done',
				usage: turnHandle.spent.usage,
				rounds: turnHandle.spent.rounds,
			});
			return { done: true };
		}
		if (settledDelegation) {
			const payload =
				settledDelegation.record.state === 'done'
					? (settledDelegation.framedOutput ?? settledDelegation.output ?? '')
					: JSON.stringify({
							success: false,
							error: {
								code:
									settledDelegation.record.limitReason ??
									settledDelegation.record.errorCode ??
									(settledDelegation.record.stopReason === 'sponsor-access-lost'
										? 'PROJECT_NOT_FOUND'
										: 'COPILOT_STOPPED'),
								message:
									settledDelegation.record.limitReason === 'DELEGATION_LIMIT_EXCEEDED'
										? 'The specialist reached its delegation budget limit'
										: 'The delegation stopped before completing',
							},
						});
			extraParts.push(
				`\n[Loam] Specialist ${settledDelegation.record.specialist} finished (${settledDelegation.record.state}):\n${payload}`
			);
		}
	}
	return { done: false, extraContinuation: extraParts.join('') };
}
