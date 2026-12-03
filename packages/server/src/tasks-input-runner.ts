/**
 * @fileoverview Task `input_required` gate driver (`spec/tasks.md`, "Asking a person in a task",
 * `tasks` profile 1.1; #2507): host-verified relay pre-check and runner loop, confirmation
 * elicitation loop, approval step runner, and atomic `handler-started` barrier.
 */

import { createHash } from 'node:crypto';
import type {
	Actor,
	Clock,
	CommandContext,
	CommandError,
	CommandResult,
} from '@lushly-dev/afd-core';
import { ErrorCodes, failure } from '@lushly-dev/afd-core';
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { canonicalJson } from './approval.js';
import {
	APPROVAL_REQUESTED_SCHEMA,
	type ApprovalAnswers,
	type ApprovalHold,
	type ApprovalRelay,
	type TaskApprovalStep,
	withoutApprovalRelay,
} from './approval-relay.js';
import { CONFIRM_REQUESTED_SCHEMA, type HumanRelayGate } from './confirmations.js';
import { applyContextFields, type ContextField } from './context-fields.js';
import {
	allowsUrlElicitation,
	type HumanRelay,
	hostVerifiedUnrelayable,
	humanRelayChannel,
	type RelayCall,
	type RelayPrompt,
} from './human-relay.js';
import type { Credentials } from './mcp-auth-rules.js';
import { credentialsBinding, type PrincipalCredentials } from './principal-binding.js';
import {
	attachRelayDispatchAdmission,
	attachRelayEvidence,
	attachRelayValidatedInput,
} from './relay-evidence.js';
import type { ZodCommandDefinition } from './schema.js';
import {
	DEFAULT_TASK_FORM_TIMEOUT_MS,
	isTaskExpired,
	isTerminalTaskStatus,
	type ResolvedTaskOptions,
	type TaskInputRequest,
	type TaskInputResponse,
	type TaskRecord,
	type TaskStore,
} from './tasks.js';
import {
	buildRelayPromptRequest,
	confirmDeclinedError,
	confirmUnansweredError,
	newQuestionKey,
	type PreparedRelayApproval,
	prepareRelayApproval,
	relayPendingListRefusal,
	relayUrlRequiredError,
} from './tasks-input-gate.js';

const MAX_TIMEOUT_MS = 2_147_483_647;

export type StopReason = 'cancelled' | 'token-expired' | 'ttl-ended' | 'run-timeout' | 'lost';
export type StopStage = 'not-started' | 'running' | 'finished';

export interface RunningTask {
	readonly controller: AbortController;
	reason: StopReason | undefined;
	stop(reason: StopReason): void;
	notifyInput(): void;
	onInput(listener: () => void): () => void;
}

export type TaskOutcome =
	| { kind: 'finished'; result: CommandResult }
	| { kind: 'stopped'; stop: StopReason; stage: StopStage }
	| { kind: 'internal' };

export interface TaskRelayJob {
	relay: HumanRelay;
	call: RelayCall;
	digest: string;
	actor: Actor | undefined;
	credsBinding: string;
	validatedCanonical: string;
	initialPrompt?: RelayPrompt;
}

export interface TaskJob {
	id: string;
	owner: string;
	commandName: string;
	confirmPrompt: string | undefined;
	mutation: boolean;
	createdAt: number;
	expiresAtSeconds: number | undefined;
	input: unknown;
	validatedData: unknown;
	context: CommandContext;
	running: RunningTask;
	takeProgress: () => string | undefined;
	tokenDeadlineMs: number | undefined;
	ttlDeadlineMs: number;
	runDeadlineMs: number;
	verifiedCredentials: object | undefined;
	usedKeys: Set<string>;
	needsConfirm: boolean;
	confirmValidUntil: number | undefined;
	relayGate: TaskRelayJob | undefined;
	/**
	 * Whether this task uses the tasks 1.1 input machinery: `allowInput` is on and its command is
	 * gated (confirmation, approval or host-verified relay). An ungated task runs as under 1.0.
	 */
	inputTask: boolean;
	handlerStarted: boolean;
	waitingForInput: boolean;
	relayPendingWait: boolean;
	earlyOutcome: TaskOutcome | undefined;
}

export interface TaskInputRunnerDeps {
	store: TaskStore;
	options: ResolvedTaskOptions;
	clock: Clock;
	humanRelay?: HumanRelay;
	humanRelayGate?: HumanRelayGate;
	contextFields?: readonly ContextField[];
	devMode: boolean;
	onError?: (error: Error) => void;
	dueTaskStop: (
		tokenDeadlineMs: number | undefined,
		ttlDeadlineMs: number,
		nowMs: number,
		runDeadlineMs?: number
	) => StopReason | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

function internalRpcError(): ProtocolError {
	return new ProtocolError(ProtocolErrorCode.InternalError, 'Internal error');
}

export class TaskInputRunner {
	private readonly store: TaskStore;
	private readonly options: ResolvedTaskOptions;
	private readonly clock: Clock;
	private readonly humanRelay: HumanRelay | undefined;
	private readonly humanRelayGate: HumanRelayGate | undefined;
	private readonly contextFields: readonly ContextField[] | undefined;
	private readonly devMode: boolean;
	private readonly onError: ((error: Error) => void) | undefined;
	private readonly dueTaskStop: TaskInputRunnerDeps['dueTaskStop'];

	constructor(deps: TaskInputRunnerDeps) {
		this.store = deps.store;
		this.options = deps.options;
		this.clock = deps.clock;
		this.humanRelay = deps.humanRelay;
		this.humanRelayGate = deps.humanRelayGate;
		this.contextFields = deps.contextFields;
		this.devMode = deps.devMode;
		this.onError = deps.onError;
		this.dueTaskStop = deps.dueTaskStop;
	}

	/**
	 * Rebind a background relay job's `RelayCall` to the task-owned context, signal, and cloned
	 * verified credentials so `isVerifiedCredentials` stays valid and `context.signal` stays live
	 * after `CreateTaskResult` closes the creating HTTP response (`spec/tasks.md`).
	 */
	rebindRelayGate(
		gate: TaskRelayJob,
		taskContext: CommandContext,
		verifiedCredentials: object | undefined
	): void {
		const credentials = (verifiedCredentials ?? taskContext.credentials) as
			| Credentials
			| PrincipalCredentials
			| undefined;
		const relayContext: CommandContext = {
			...withoutApprovalRelay(taskContext),
			...(gate.actor ? { actor: { ...gate.actor } } : {}),
		};
		if (this.contextFields?.length) {
			applyContextFields(this.contextFields, relayContext, gate.call.command, {
				devMode: this.devMode,
				onError: (error) => {
					try {
						const returned: unknown = this.onError?.(
							error instanceof Error ? error : new Error(String(error))
						);
						if (returned instanceof Promise) returned.catch(() => {});
					} catch {}
				},
			});
		}
		gate.call = {
			...gate.call,
			...(credentials !== undefined ? { credentials } : {}),
			context: relayContext,
		};
	}

	async precheckHostVerified(
		command: ZodCommandDefinition,
		rawInput: unknown,
		validatedData: unknown,
		callContext: CommandContext,
		actor: Actor | undefined,
		boundPrincipal: string
	): Promise<
		| { kind: 'error'; error: CommandError }
		| { kind: 'approved'; approval: PreparedRelayApproval }
		| { kind: 'ask'; gate: TaskRelayJob }
	> {
		const name = command.name;
		const relay = this.humanRelay;
		if (!relay) {
			return { kind: 'error', error: hostVerifiedUnrelayable([name], false) };
		}
		const channel = humanRelayChannel(callContext);
		if (!channel?.modern) {
			return { kind: 'error', error: hostVerifiedUnrelayable([name], true) };
		}

		const credentials = callContext.credentials as Credentials | PrincipalCredentials | undefined;
		let credsBinding: string;
		try {
			credsBinding = credentialsBinding(credentials);
		} catch {
			throw internalRpcError();
		}

		let validatedCanonical: string;
		let digest: string;
		try {
			validatedCanonical = canonicalJson(validatedData);
			digest = createHash('sha256').update(validatedCanonical, 'utf8').digest('base64url');
		} catch (err) {
			return {
				kind: 'error',
				error: {
					code: ErrorCodes.VALIDATION_ERROR,
					message: err instanceof Error ? err.message : 'Input has no canonical JSON form',
					suggestion: 'Pass plain JSON input: integers within ±2^53',
					retryable: false,
				},
			};
		}

		const capabilities = channel.clientCapabilities;
		const relayContext: CommandContext = {
			...withoutApprovalRelay(callContext),
			...(actor ? { actor: { ...actor } } : {}),
		};
		if (this.contextFields?.length) {
			const invalidField = applyContextFields(this.contextFields, relayContext, name, {
				devMode: this.devMode,
				onError: (error) => {
					try {
						const returned: unknown = this.onError?.(
							error instanceof Error ? error : new Error(String(error))
						);
						if (returned instanceof Promise) returned.catch(() => {});
					} catch {}
				},
			});
			if (invalidField?.error) {
				return { kind: 'error', error: invalidField.error };
			}
		}

		const call: RelayCall = {
			command: name,
			inputDigest: digest,
			...(actor ? { actor: { ...actor } } : {}),
			...(credentials !== undefined ? { credentials } : {}),
			...(capabilities !== undefined ? { clientCapabilities: capabilities } : {}),
			input: validatedData,
			context: relayContext,
			principalBinding: () => boundPrincipal,
			supportsUrlElicitation: () => allowsUrlElicitation(capabilities),
		};

		const isStopAnswer =
			channel.requestState !== undefined &&
			(channel.relayAction === 'decline' || channel.relayAction === 'cancel');
		if (isStopAnswer) {
			this.humanRelayGate?.forgetPending?.(name, rawInput, callContext, boundPrincipal);
			return { kind: 'error', error: confirmDeclinedError(name) };
		}

		const canUrl = call.supportsUrlElicitation();

		// Without URL mode, pendingList answers first if installed (`spec/tasks.md`).
		if (!canUrl && relay.pendingList !== undefined) {
			if (typeof relay.pendingList !== 'function') throw internalRpcError();
			const found: unknown = await relay.pendingList(call);
			if (found !== undefined) {
				if (!isRecord(found) || typeof found.kind !== 'string') throw internalRpcError();
				switch (found.kind) {
					case 'approved':
						this.humanRelayGate?.forgetPending?.(name, rawInput, callContext, boundPrincipal);
						return {
							kind: 'approved',
							approval: await prepareRelayApproval(
								relay,
								found.decisionId,
								call,
								name,
								digest,
								actor,
								credsBinding,
								validatedCanonical
							),
						};
					case 'declined':
						this.humanRelayGate?.forgetPending?.(name, rawInput, callContext, boundPrincipal);
						return { kind: 'error', error: confirmDeclinedError(name) };
					case 'pending':
						this.humanRelayGate?.rememberPendingList?.(
							name,
							rawInput,
							boundPrincipal,
							validatedCanonical
						);
						return { kind: 'error', error: relayPendingListRefusal(name, found) };
					case 'error':
						if (
							!isRecord(found.error) ||
							typeof found.error.code !== 'string' ||
							typeof found.error.message !== 'string'
						) {
							throw internalRpcError();
						}
						return { kind: 'error', error: found.error as unknown as CommandError };
					default:
						throw internalRpcError();
				}
			}
		}

		// Carried relay answer (`accept` + `requestState`): call `resume` before task creation.
		if (channel.relayAction === 'accept' && channel.requestState) {
			const outcome = await relay.resume(channel.requestState, call);
			if (!isRecord(outcome) || typeof outcome.kind !== 'string') throw internalRpcError();
			switch (outcome.kind) {
				case 'approved':
					this.humanRelayGate?.forgetPending?.(name, rawInput, callContext, boundPrincipal);
					return {
						kind: 'approved',
						approval: await prepareRelayApproval(
							relay,
							outcome.decisionId,
							call,
							name,
							digest,
							actor,
							credsBinding,
							validatedCanonical
						),
					};
				case 'declined':
					this.humanRelayGate?.forgetPending?.(name, rawInput, callContext, boundPrincipal);
					return { kind: 'error', error: confirmDeclinedError(name) };
				case 'pending': {
					if (!canUrl) {
						return { kind: 'error', error: relayUrlRequiredError(name) };
					}
					const { prompt } = buildRelayPromptRequest(outcome.prompt);
					return {
						kind: 'ask',
						gate: {
							relay,
							call,
							digest,
							actor,
							credsBinding,
							validatedCanonical,
							initialPrompt: prompt,
						},
					};
				}
				case 'invalid':
					this.humanRelayGate?.forgetPending?.(name, rawInput, callContext, boundPrincipal);
					break;
				default:
					throw internalRpcError();
			}
		}

		if (!canUrl) {
			// Without URL mode and with no approving/pending/declining answer, call begin to let a
			// host refusal surface, else refuse inline with CONFIRMATION_REQUIRED.
			const begun = await relay.begin(call);
			if (!isRecord(begun) || typeof begun.ok !== 'boolean') throw internalRpcError();
			if (!begun.ok) {
				if (
					!isRecord(begun.error) ||
					typeof begun.error.code !== 'string' ||
					typeof begun.error.message !== 'string'
				) {
					throw internalRpcError();
				}
				return { kind: 'error', error: begun.error };
			}
			return { kind: 'error', error: relayUrlRequiredError(name) };
		}

		// URL mode declared: defer `relay.begin` until the runner runs after `store.create`.
		return {
			kind: 'ask',
			gate: {
				relay,
				call,
				digest,
				actor,
				credsBinding,
				validatedCanonical,
			},
		};
	}

	createTaskApprovalRelay(
		job: TaskJob,
		snapshotCanonical: string | undefined,
		initialAnswers: ApprovalAnswers | undefined
	): ApprovalRelay {
		let claimed = false;
		let initialConsumed = false;
		const readInitial = (bindings: readonly string[]) => {
			if (initialConsumed || !initialAnswers) return { kind: 'missing' as const };
			initialConsumed = true;
			if (initialAnswers.declined.some((b) => bindings.includes(b))) {
				return { kind: 'decline' as const };
			}
			const match = initialAnswers.accepted
				.filter((item) => bindings.includes(item.binding))
				.at(-1);
			return match ? { kind: 'accept' as const, ...match } : { kind: 'missing' as const };
		};
		return {
			route() {},
			claim(command) {
				if (claimed || command !== job.commandName) return false;
				claimed = true;
				return true;
			},
			async answer(bindings) {
				return readInitial(bindings);
			},
			hold() {},
			async answers() {
				return { accepted: [], declined: [] };
			},
			holdSteps() {},
			runInTask: (step) => this.runApprovalInTask(job, snapshotCanonical, readInitial, step),
		};
	}

	async markHandlerStarted(job: TaskJob): Promise<boolean> {
		const now = this.clock.now();
		const due = this.dueTaskStop(job.tokenDeadlineMs, job.ttlDeadlineMs, now, job.runDeadlineMs);
		if (due !== undefined) {
			job.running.stop(due);
			return false;
		}
		if (job.running.reason !== undefined) return false;
		let applied: boolean | undefined;
		try {
			const res = await this.store.update(job.id, job.owner, { kind: 'handler-started', at: now });
			applied = typeof res === 'boolean' ? res : undefined;
		} catch {
			job.earlyOutcome = { kind: 'internal' };
			return false;
		}
		if (applied === false) {
			const current = await this.store.get(job.id, job.owner).catch(() => undefined);
			if (!current || isTaskExpired(current, now)) {
				job.running.stop('ttl-ended');
			} else if (isTerminalTaskStatus(current.status)) {
				job.running.stop('lost');
			} else {
				job.running.stop('cancelled');
			}
			return false;
		}
		if (applied === undefined) {
			// Legacy store returning void: confirm the record accepted handler-started without cancel.
			// A read that fails cannot confirm the barrier: fail closed, as Python and Rust do.
			let current: TaskRecord | undefined;
			try {
				current = await this.store.get(job.id, job.owner);
			} catch {
				job.earlyOutcome = { kind: 'internal' };
				return false;
			}
			if (!current || isTaskExpired(current, now)) {
				job.running.stop('ttl-ended');
				return false;
			}
			if (isTerminalTaskStatus(current.status)) {
				job.running.stop('lost');
				return false;
			}
			if (current.cancelRequested) {
				job.running.stop('cancelled');
				return false;
			}
			// A store that did not persist `handlerStarted` cannot keep the barrier: fail closed.
			if (current.handlerStarted !== true) {
				job.earlyOutcome = { kind: 'internal' };
				return false;
			}
		}
		// Recheck stop signal and deadlines synchronously after the store await so a delayed
		// `handler-started` acknowledgement never starts a handler after `driveTask` reported a
		// retryable `not-started` timeout or token expiry.
		const afterDue =
			job.running.reason ??
			this.dueTaskStop(job.tokenDeadlineMs, job.ttlDeadlineMs, this.clock.now(), job.runDeadlineMs);
		if (afterDue !== undefined) {
			job.running.stop(afterDue);
			return false;
		}
		job.handlerStarted = true;
		return true;
	}

	async askConfirmInTask(
		job: TaskJob
	): Promise<{ kind: 'accepted' } | { kind: 'outcome'; outcome: TaskOutcome }> {
		const prevWaiting = job.waitingForInput;
		job.waitingForInput = true;
		try {
			const asked = await this.askQuestion(job, {
				gate: 'confirm',
				request: {
					method: 'elicitation/create',
					params: {
						mode: 'form',
						message: job.confirmPrompt ?? '',
						requestedSchema: CONFIRM_REQUESTED_SCHEMA,
					},
				},
				privateState: { gate: 'confirm' },
				statusMessage: `Waiting for confirmation of '${job.commandName}'`,
				questionDeadlineMs: this.clock.now() + DEFAULT_TASK_FORM_TIMEOUT_MS,
			});
			if (asked.kind === 'internal') {
				const outcome: TaskOutcome = { kind: 'internal' };
				job.earlyOutcome = outcome;
				return { kind: 'outcome', outcome };
			}
			if (asked.kind === 'stopped') {
				return {
					kind: 'outcome',
					outcome: { kind: 'stopped', stop: asked.stop, stage: 'not-started' },
				};
			}
			if (asked.kind === 'unanswered') {
				const outcome: TaskOutcome = {
					kind: 'finished',
					result: failure(confirmUnansweredError(job.commandName)),
				};
				job.earlyOutcome = outcome;
				return { kind: 'outcome', outcome };
			}
			if (asked.response.action !== 'accept' || asked.response.content?.confirm !== true) {
				const outcome: TaskOutcome = {
					kind: 'finished',
					result: failure(confirmDeclinedError(job.commandName)),
				};
				job.earlyOutcome = outcome;
				return { kind: 'outcome', outcome };
			}
			job.confirmValidUntil = asked.askedAt + DEFAULT_TASK_FORM_TIMEOUT_MS;
			let resumed: boolean | undefined;
			try {
				const res = await this.store.update(job.id, job.owner, {
					kind: 'working',
					at: this.clock.now(),
				});
				resumed = typeof res === 'boolean' ? res : undefined;
			} catch {
				const outcome: TaskOutcome = { kind: 'internal' };
				job.earlyOutcome = outcome;
				return { kind: 'outcome', outcome };
			}
			if (resumed === false) {
				job.running.stop('cancelled');
				return {
					kind: 'outcome',
					outcome: { kind: 'stopped', stop: 'cancelled', stage: 'not-started' },
				};
			}
			return { kind: 'accepted' };
		} finally {
			job.waitingForInput = prevWaiting;
		}
	}

	async runRelayGate(
		job: TaskJob,
		gate: TaskRelayJob
	): Promise<{ kind: 'approved' } | { kind: 'outcome'; outcome: TaskOutcome }> {
		const beginPrompt = async (): Promise<
			| { kind: 'prompt'; prompt: RelayPrompt; request: TaskInputRequest }
			| { kind: 'outcome'; outcome: TaskOutcome }
		> => {
			if (job.running.reason !== undefined) {
				return {
					kind: 'outcome',
					outcome: { kind: 'stopped', stop: job.running.reason, stage: 'not-started' },
				};
			}
			let begun: unknown;
			try {
				begun = await gate.relay.begin(gate.call);
			} catch {
				return { kind: 'outcome', outcome: { kind: 'internal' } };
			}
			if (job.running.reason !== undefined) {
				return {
					kind: 'outcome',
					outcome: { kind: 'stopped', stop: job.running.reason, stage: 'not-started' },
				};
			}
			if (!isRecord(begun) || typeof begun.ok !== 'boolean') {
				return { kind: 'outcome', outcome: { kind: 'internal' } };
			}
			if (!begun.ok) {
				if (
					!isRecord(begun.error) ||
					typeof begun.error.code !== 'string' ||
					typeof begun.error.message !== 'string'
				) {
					return { kind: 'outcome', outcome: { kind: 'internal' } };
				}
				return {
					kind: 'outcome',
					outcome: { kind: 'finished', result: failure(begun.error as unknown as CommandError) },
				};
			}
			try {
				const built = buildRelayPromptRequest(begun.prompt);
				return { kind: 'prompt', prompt: built.prompt, request: built.request };
			} catch {
				return { kind: 'outcome', outcome: { kind: 'internal' } };
			}
		};

		const applyApproved = async (decisionId: unknown): Promise<TaskOutcome | undefined> => {
			if (job.running.reason !== undefined) {
				return { kind: 'stopped', stop: job.running.reason, stage: 'not-started' };
			}
			try {
				const prepared = await prepareRelayApproval(
					gate.relay,
					decisionId,
					gate.call,
					job.commandName,
					gate.digest,
					gate.actor,
					gate.credsBinding,
					gate.validatedCanonical
				);
				if (job.running.reason !== undefined) {
					return { kind: 'stopped', stop: job.running.reason, stage: 'not-started' };
				}
				const nextContext: CommandContext = {
					...withoutApprovalRelay(job.context),
					...prepared.extra,
				};
				attachRelayEvidence(nextContext, prepared.evidence);
				attachRelayValidatedInput(nextContext, job.commandName, job.validatedData);
				attachRelayDispatchAdmission(nextContext, prepared.admission);
				job.context = nextContext;
				return undefined;
			} catch {
				return { kind: 'internal' };
			}
		};

		let current: { prompt: RelayPrompt; request: TaskInputRequest };
		if (gate.initialPrompt) {
			try {
				current = buildRelayPromptRequest(gate.initialPrompt);
			} catch {
				return { kind: 'outcome', outcome: { kind: 'internal' } };
			}
		} else {
			const started = await beginPrompt();
			if (started.kind === 'outcome') return started;
			current = { prompt: started.prompt, request: started.request };
		}

		for (;;) {
			const prevWaiting = job.waitingForInput;
			job.waitingForInput = true;
			let asked: Awaited<ReturnType<TaskInputRunner['askQuestion']>>;
			try {
				asked = await this.askQuestion(job, {
					gate: 'relay',
					request: current.request,
					privateState: { gate: 'relay', state: current.prompt.state },
					statusMessage: `Waiting for confirmation of '${job.commandName}'`,
					questionDeadlineMs: job.runDeadlineMs,
				});
				if (asked.kind === 'internal') {
					const outcome: TaskOutcome = { kind: 'internal' };
					job.earlyOutcome = outcome;
					return { kind: 'outcome', outcome };
				}
				if (asked.kind === 'stopped') {
					return {
						kind: 'outcome',
						outcome: { kind: 'stopped', stop: asked.stop, stage: 'not-started' },
					};
				}
				if (asked.kind === 'unanswered') {
					const outcome: TaskOutcome = {
						kind: 'finished',
						result: failure(confirmUnansweredError(job.commandName)),
					};
					job.earlyOutcome = outcome;
					return { kind: 'outcome', outcome };
				}
				if (asked.response.action !== 'accept') {
					const outcome: TaskOutcome = {
						kind: 'finished',
						result: failure(confirmDeclinedError(job.commandName)),
					};
					job.earlyOutcome = outcome;
					return { kind: 'outcome', outcome };
				}

				const resumed = await this.store.update(job.id, job.owner, {
					kind: 'working',
					at: this.clock.now(),
				});
				if (resumed === false) {
					job.running.stop('cancelled');
					return {
						kind: 'outcome',
						outcome: { kind: 'stopped', stop: 'cancelled', stage: 'not-started' },
					};
				}
			} finally {
				job.waitingForInput = prevWaiting;
			}

			let stateToResume = current.prompt.state;
			const askedUrl = current.prompt.url;

			// Inner loop: handle `resume` and poll same-URL `Pending` without re-asking the person.
			// Deadlines, token expiry, heartbeats and remote cancellation are checked at the top of
			// each iteration BEFORE invoking `resume` so a single-use decision is never spent past
			// expiry or cancellation. `waitingForInput` stays `false` while `relay.resume` /
			// `approvedContext` / `begin` are awaited so `driveTask`'s watchdog supervises hung
			// relay callbacks.
			const prevInnerWaiting = job.waitingForInput;
			try {
				for (;;) {
					const checkNow = this.clock.now();
					if (job.running.reason !== undefined) {
						return {
							kind: 'outcome',
							outcome: { kind: 'stopped', stop: job.running.reason, stage: 'not-started' },
						};
					}
					const preStop = this.dueTaskStop(job.tokenDeadlineMs, job.ttlDeadlineMs, checkNow);
					if (preStop !== undefined) {
						job.running.stop(preStop);
						return {
							kind: 'outcome',
							outcome: { kind: 'stopped', stop: preStop, stage: 'not-started' },
						};
					}
					if (checkNow >= job.runDeadlineMs) {
						const outcome: TaskOutcome = {
							kind: 'finished',
							result: failure(confirmUnansweredError(job.commandName)),
						};
						job.earlyOutcome = outcome;
						return { kind: 'outcome', outcome };
					}
					if (this.store.heartbeat) {
						await this.store.heartbeat(job.id, job.owner, checkNow).catch(() => {});
					}
					try {
						const stored = await this.store.get(job.id, job.owner);
						if (!stored || isTaskExpired(stored, checkNow)) {
							job.running.stop('ttl-ended');
							return {
								kind: 'outcome',
								outcome: { kind: 'stopped', stop: 'ttl-ended', stage: 'not-started' },
							};
						}
						if (isTerminalTaskStatus(stored.status)) {
							job.running.stop('lost');
							return {
								kind: 'outcome',
								outcome: { kind: 'stopped', stop: 'lost', stage: 'not-started' },
							};
						}
						if (stored.cancelRequested) {
							job.running.stop('cancelled');
							return {
								kind: 'outcome',
								outcome: { kind: 'stopped', stop: 'cancelled', stage: 'not-started' },
							};
						}
					} catch {
						// Transient read failure; recheck deadlines before calling resume.
					}
					const afterCheckNow = this.clock.now();
					const postCheckStop =
						job.running.reason ??
						this.dueTaskStop(job.tokenDeadlineMs, job.ttlDeadlineMs, afterCheckNow);
					if (postCheckStop !== undefined) {
						job.running.stop(postCheckStop);
						return {
							kind: 'outcome',
							outcome: { kind: 'stopped', stop: postCheckStop, stage: 'not-started' },
						};
					}
					if (afterCheckNow >= job.runDeadlineMs) {
						const outcome: TaskOutcome = {
							kind: 'finished',
							result: failure(confirmUnansweredError(job.commandName)),
						};
						job.earlyOutcome = outcome;
						return { kind: 'outcome', outcome };
					}

					// Yield supervision to `driveTask` while awaiting the host relay callback.
					job.waitingForInput = false;
					let outcome: unknown;
					try {
						outcome = await gate.relay.resume(stateToResume, gate.call);
					} catch {
						return { kind: 'outcome', outcome: { kind: 'internal' } };
					}
					// Recheck stop signal and deadlines immediately after `resume` settles so a
					// slow/late `resume` never invokes `relay.begin` or `relay.approvedContext` on
					// an already-cancelled or expired task.
					const postResumeStop =
						job.running.reason ??
						this.dueTaskStop(job.tokenDeadlineMs, job.ttlDeadlineMs, this.clock.now());
					if (postResumeStop !== undefined) {
						job.running.stop(postResumeStop);
						return {
							kind: 'outcome',
							outcome: { kind: 'stopped', stop: postResumeStop, stage: 'not-started' },
						};
					}
					// Clear same-URL pending wait now that `resume` resolved; the same-URL `pending`
					// branch re-sets it before sleeping, while `approved` / `invalid` run under
					// standard run-timeout semantics.
					job.relayPendingWait = false;
					if (!isRecord(outcome) || typeof outcome.kind !== 'string') {
						return { kind: 'outcome', outcome: { kind: 'internal' } };
					}
					if (outcome.kind === 'approved') {
						const err = await applyApproved(outcome.decisionId);
						if (err) return { kind: 'outcome', outcome: err };
						const cleared = await this.store.update(job.id, job.owner, {
							kind: 'working',
							at: this.clock.now(),
						});
						if (cleared === false) {
							job.running.stop('cancelled');
							return {
								kind: 'outcome',
								outcome: { kind: 'stopped', stop: 'cancelled', stage: 'not-started' },
							};
						}
						return { kind: 'approved' };
					}
					if (outcome.kind === 'declined') {
						return {
							kind: 'outcome',
							outcome: {
								kind: 'finished',
								result: failure(confirmDeclinedError(job.commandName)),
							},
						};
					}
					if (outcome.kind === 'invalid') {
						const restarted = await beginPrompt();
						if (restarted.kind === 'outcome') return restarted;
						current = { prompt: restarted.prompt, request: restarted.request };
						break;
					}
					if (outcome.kind === 'pending') {
						let nextBuilt: { prompt: RelayPrompt; request: TaskInputRequest };
						try {
							nextBuilt = buildRelayPromptRequest(outcome.prompt);
						} catch {
							return { kind: 'outcome', outcome: { kind: 'internal' } };
						}
						if (nextBuilt.prompt.url !== askedUrl) {
							current = nextBuilt;
							break;
						}
						// Same URL: stay `working` with a waiting statusMessage and wait until next poll.
						// Hold `waitingForInput` across the sleep and set `relayPendingWait` so run-budget
						// expiry resolves as `CONFIRMATION_REQUIRED (reason: 'unanswered')` even if
						// `runDeadlineMs` hits while a subsequent `resume` poll is in flight.
						job.waitingForInput = true;
						job.relayPendingWait = true;
						stateToResume = nextBuilt.prompt.state;
						const now = this.clock.now();
						await this.store
							.update(job.id, job.owner, {
								kind: 'progress',
								message: `Waiting for decision on '${job.commandName}'`,
								at: now,
							})
							.catch(() => {});
						const nearest = Math.min(
							job.runDeadlineMs,
							job.ttlDeadlineMs,
							job.tokenDeadlineMs ?? Number.MAX_SAFE_INTEGER
						);
						const waitMs = Math.min(
							this.options.checkIntervalMs,
							Math.max(1, nearest - now),
							MAX_TIMEOUT_MS
						);
						await this.waitForTickOrSignal(job.running, waitMs);
						continue;
					}
					return { kind: 'outcome', outcome: { kind: 'internal' } };
				}
			} finally {
				job.waitingForInput = prevInnerWaiting;
				job.relayPendingWait = false;
			}
		}
	}

	private async runApprovalInTask(
		job: TaskJob,
		snapshotCanonical: string | undefined,
		readInitial: (
			bindings: readonly string[]
		) =>
			| { kind: 'missing' }
			| { kind: 'decline' }
			| ({ kind: 'accept' } & ApprovalAnswers['accepted'][number]),
		step: TaskApprovalStep
	): Promise<CommandResult> {
		const commandName = job.commandName;
		if (snapshotCanonical === undefined || step.inputBinding !== snapshotCanonical) {
			return failure({
				code: ErrorCodes.APPROVAL_UNAVAILABLE,
				message: `${commandName} needs a person's approval, and middleware changed its input before the approval step`,
				suggestion:
					'Do not retry: the input changed before the approval step, so the task cannot ask about it. Move middleware that modifies input before validation.',
				retryable: false,
				recovery: { kind: 'external' },
				details: { reason: 'input-changed' },
			});
		}
		const declined = () =>
			failure({
				code: ErrorCodes.APPROVAL_REQUIRED,
				message: `The user did not approve ${commandName}`,
				suggestion:
					'Do not run this again without asking the user first; the user chose not to approve it.',
				retryable: false,
				recovery: { kind: 'stop' },
				details: { summary: step.summary, reason: 'declined' },
			});
		const initial = readInitial(step.bindings);
		if (initial.kind === 'decline') return declined();
		if (initial.kind === 'accept' && (await step.admit(initial))) {
			return step.next({
				via: 'elicitation',
				key: initial.nonce,
				expiresAt: initial.expiresAt,
			});
		}
		let retryNote: string | undefined =
			initial.kind === 'accept'
				? 'The earlier approval expired or was already used; approve again to run it.'
				: undefined;
		for (;;) {
			const hold = await step.makeHold(retryNote);
			const prevWaiting = job.waitingForInput;
			job.waitingForInput = true;
			let outcome: Awaited<ReturnType<TaskInputRunner['askApprovalInTask']>>;
			try {
				outcome = await this.askApprovalInTask(job, hold);
				if (outcome.kind === 'stopped') {
					return failure({
						code: ErrorCodes.COMMAND_CANCELLED,
						message: `${commandName} was cancelled before approval completed`,
						suggestion: 'Start the task again if the action is still needed.',
						retryable: false,
					});
				}
				if (outcome.kind === 'decline') {
					const result = declined();
					job.earlyOutcome = { kind: 'finished', result };
					return result;
				}
				if (outcome.kind === 'unanswered') {
					const result = failure({
						code: ErrorCodes.APPROVAL_REQUIRED,
						message: `${commandName} was not approved in time`,
						suggestion:
							'No one answered the approval in time; start the task again once the person is ready.',
						retryable: false,
						recovery: { kind: 'external' },
						details: { summary: step.summary, reason: 'unanswered' },
					});
					job.earlyOutcome = { kind: 'finished', result };
					return result;
				}
				if (outcome.kind === 'expired') {
					retryNote = 'The earlier approval expired or was already used; approve again to run it.';
					continue;
				}
			} finally {
				job.waitingForInput = prevWaiting;
			}
			if (step.changed()) {
				return failure({
					code: ErrorCodes.APPROVAL_UNAVAILABLE,
					message: `${commandName}'s input changed while approval was being checked`,
					suggestion:
						'Pass a plain, immutable input object; do not mutate inputs or use getters that return different values.',
					retryable: false,
					details: { reason: 'input-changed' },
				});
			}
			if (await step.admit(outcome.answer)) {
				return step.next({
					via: 'elicitation',
					key: outcome.answer.nonce,
					expiresAt: outcome.answer.expiresAt,
				});
			}
			retryNote = 'The earlier approval expired or was already used; approve again to run it.';
		}
	}

	private async askQuestion(
		job: TaskJob,
		opts: {
			gate: 'confirm' | 'approval' | 'relay';
			request: TaskInputRequest;
			privateState?: Record<string, unknown>;
			statusMessage: string;
			questionDeadlineMs: number;
		}
	): Promise<
		| { kind: 'answered'; response: TaskInputResponse; askedAt: number }
		| { kind: 'unanswered' }
		| { kind: 'internal' }
		| { kind: 'stopped'; stop: StopReason }
	> {
		const askedAt = this.clock.now();
		const preStop = this.dueTaskStop(job.tokenDeadlineMs, job.ttlDeadlineMs, askedAt);
		if (preStop !== undefined) {
			job.running.stop(preStop);
			return { kind: 'stopped', stop: preStop };
		}
		if (job.running.reason !== undefined) {
			return { kind: 'stopped', stop: job.running.reason };
		}
		const formCapMs =
			opts.request.params.mode === 'form'
				? askedAt + DEFAULT_TASK_FORM_TIMEOUT_MS
				: Number.MAX_SAFE_INTEGER;
		const effectiveExpiresAt = Math.min(
			opts.questionDeadlineMs,
			formCapMs,
			job.runDeadlineMs,
			job.ttlDeadlineMs,
			job.tokenDeadlineMs ?? Number.MAX_SAFE_INTEGER
		);
		if (askedAt >= effectiveExpiresAt) {
			return { kind: 'unanswered' };
		}

		const key = newQuestionKey(opts.gate, job.usedKeys);
		let applied: boolean | undefined;
		try {
			const res = await this.store.update(job.id, job.owner, {
				kind: 'input-requested',
				key,
				request: opts.request,
				...(opts.privateState !== undefined && { privateState: opts.privateState }),
				expiresAt: effectiveExpiresAt,
				statusMessage: opts.statusMessage,
				at: askedAt,
			});
			applied = typeof res === 'boolean' ? res : undefined;
		} catch {
			job.earlyOutcome = { kind: 'internal' };
			return { kind: 'internal' };
		}
		if (applied === false) {
			const current = await this.store.get(job.id, job.owner).catch(() => undefined);
			if (!current || isTaskExpired(current, askedAt)) {
				job.running.stop('ttl-ended');
				return { kind: 'stopped', stop: 'ttl-ended' };
			}
			if (isTerminalTaskStatus(current.status)) {
				job.running.stop('lost');
				return { kind: 'stopped', stop: 'lost' };
			}
			job.running.stop('cancelled');
			return { kind: 'stopped', stop: 'cancelled' };
		}

		const prevWaiting = job.waitingForInput;
		job.waitingForInput = true;
		try {
			for (;;) {
				const now = this.clock.now();
				if (job.running.reason !== undefined) {
					return { kind: 'stopped', stop: job.running.reason };
				}
				const hardStop = this.dueTaskStop(job.tokenDeadlineMs, job.ttlDeadlineMs, now);
				if (hardStop !== undefined) {
					job.running.stop(hardStop);
					return { kind: 'stopped', stop: hardStop };
				}

				if (this.store.heartbeat) {
					await this.store.heartbeat(job.id, job.owner, now).catch(() => {});
				}
				try {
					const current = await this.store.get(job.id, job.owner);
					if (!current || isTaskExpired(current, now)) {
						job.running.stop('ttl-ended');
						return { kind: 'stopped', stop: 'ttl-ended' };
					}
					if (isTerminalTaskStatus(current.status)) {
						job.running.stop('lost');
						return { kind: 'stopped', stop: 'lost' };
					}
					if (current.cancelRequested) {
						job.running.stop('cancelled');
						return { kind: 'stopped', stop: 'cancelled' };
					}
					if (current.answeredInput && current.answeredInput.key === key) {
						return { kind: 'answered', response: current.answeredInput.response, askedAt };
					}
				} catch {
					// Transient store failure: retry on next tick.
				}

				if (now >= effectiveExpiresAt) {
					return { kind: 'unanswered' };
				}

				const until = Math.max(1, effectiveExpiresAt - now);
				const waitMs = Math.min(this.options.checkIntervalMs, until, MAX_TIMEOUT_MS);
				await this.waitForTickOrSignal(job.running, waitMs);
			}
		} finally {
			job.waitingForInput = prevWaiting;
		}
	}

	private waitForTickOrSignal(running: RunningTask, waitMs: number): Promise<void> {
		return new Promise<void>((resolve) => {
			if (running.reason !== undefined) {
				resolve();
				return;
			}
			let settled = false;
			const done = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				unsubscribe();
				resolve();
			};
			const unsubscribe = running.onInput(done);
			const timer = setTimeout(done, waitMs);
		});
	}

	private async askApprovalInTask(
		job: TaskJob,
		hold: ApprovalHold
	): Promise<
		| { kind: 'accept'; answer: ApprovalAnswers['accepted'][number] }
		| { kind: 'decline' }
		| { kind: 'unanswered' }
		| { kind: 'expired' }
		| { kind: 'stopped' }
	> {
		const asked = await this.askQuestion(job, {
			gate: 'approval',
			request: {
				method: 'elicitation/create',
				params: {
					mode: 'form',
					message: hold.message,
					requestedSchema: APPROVAL_REQUESTED_SCHEMA,
				},
			},
			privateState: {
				gate: 'approval',
				nonce: hold.nonce,
				expiresAt: hold.expiresAt,
			},
			statusMessage: `Waiting for approval of '${job.commandName}'`,
			questionDeadlineMs: Math.min(hold.expiresAt, this.clock.now() + DEFAULT_TASK_FORM_TIMEOUT_MS),
		});
		if (asked.kind === 'internal' || asked.kind === 'stopped') {
			return { kind: 'stopped' };
		}
		if (asked.kind === 'unanswered') {
			return { kind: 'unanswered' };
		}
		if (asked.response.action !== 'accept' || asked.response.content?.approve !== true) {
			return { kind: 'decline' };
		}
		const approvalFormDeadline = Math.min(
			hold.expiresAt,
			asked.askedAt + DEFAULT_TASK_FORM_TIMEOUT_MS
		);
		let resumed: boolean | undefined;
		try {
			const res = await this.store.update(job.id, job.owner, {
				kind: 'working',
				at: this.clock.now(),
			});
			resumed = typeof res === 'boolean' ? res : undefined;
		} catch {
			job.earlyOutcome = { kind: 'internal' };
			return { kind: 'stopped' };
		}
		if (resumed === false) {
			job.running.stop('cancelled');
			return { kind: 'stopped' };
		}
		if (this.clock.now() >= approvalFormDeadline) {
			return { kind: 'expired' };
		}
		// If an earlier confirmation stopped counting while the approval waited, ask confirmation
		// again under a new key before admitting the approval (`spec/tasks.md`, "How long a question waits").
		if (job.confirmValidUntil !== undefined && this.clock.now() >= job.confirmValidUntil) {
			const reconfirmed = await this.askConfirmInTask(job);
			if (reconfirmed.kind === 'outcome') {
				job.earlyOutcome ??= reconfirmed.outcome;
				return { kind: 'stopped' };
			}
			// Every form question stops counting ten minutes after it was asked, including if
			// re-asking confirmation waited past the approval form's own ten-minute window.
			if (this.clock.now() >= approvalFormDeadline) {
				return { kind: 'expired' };
			}
		}
		return {
			kind: 'accept',
			answer: {
				binding: hold.binding,
				nonce: hold.nonce,
				expiresAt: hold.expiresAt,
				mac: hold.mac,
			},
		};
	}
}
