/**
 * @fileoverview The ports' trusted halves and the runner over them (phase 5 specification, 3.2, 4.2 and 4.4). DOM
 * free: the web host gives it a launcher that hands each session's three ports to the runtime's frame, and tests
 * give it one that runs the runtime in process. Everything a runtime sends is checked here before it reaches the
 * kernel, the model's transport or the panel: a message with a key its port does not define is refused.
 */

import {
	type ActiveChildPorts,
	closeChildPorts,
	type HostDelegationBridge,
	newSessionNonce,
	openChildPorts,
} from './host-delegation.js';
import { createPickers } from './host-pick.js';

export { PICK_LIMITS, pickBody, pickBodyIs } from './host-pick.js';

import { responsesLineRepeats, responsesOutputOf, responsesUsageOf } from './responses-stream.js';
import { type SseEvent, SseEvents } from './sse-events.js';
import type {
	AffordancePickAnswerV1,
	AffordancePickRequestV1,
	CopilotAgentCapabilityV1,
	CopilotDelegationCapabilityV1,
	CopilotProviderKindV1,
	CopilotProviderV1,
	CopilotRunnerV1,
	CopilotRunV1,
	DelegationBudgetV1,
} from './types.js';
import { AGENT_PORT_KEYS, MODEL_PORT_KEYS, PANEL_EVENT_FIELDS, PANEL_PORT_KEYS } from './types.js';
import { composerBodyIs, UNIT_LIMITS } from './units.js';

/** A `MessagePort`, as the DOM and Node both give one. */
export interface PortLike {
	postMessage(message: unknown, transfer?: unknown[]): void;
	onmessage: ((event: { data: unknown; ports?: readonly PortLike[] }) => void) | null;
	close?(): void;
}

/** A session's three ports, the runtime's halves. */
export interface RuntimePortsV1 {
	agent: PortLike;
	model: PortLike;
	panel: PortLike;
}

/** Where the runtime runs: the opaque-origin frame in a page (3.2), or the same process in tests. */
export interface RuntimeLauncherV1 {
	/** Hand a session's ports to the runtime of `kind`, starting it if it is not running. */
	launch(kind: CopilotProviderKindV1, ports: RuntimePortsV1): void;
	/** Remove every runtime, as a change of person, a sign-out or an unload removes the frame (3.2). */
	reset(): void;
}

/** A provider's answer: its HTTP status and the bytes of its stream, which the model port forwards. */
export interface ModelResponseV1 {
	status: number;
	body: AsyncIterable<Uint8Array>;
}

/**
 * The trusted host's model transport (4.2): the desktop's `model_send` from step 2, the hosted server's route in
 * milestone C, and the test provider. It builds the request itself; the body is all the runtime chose.
 */
export interface ModelTransportV1 {
	send(
		provider: CopilotProviderV1,
		body: Record<string, unknown>,
		signal: AbortSignal
	): Promise<ModelResponseV1>;
}

/** An event the panel draws, from a run it asked for (3.2). */
export interface PanelEventV1 {
	runId: string;
	event: Record<string, unknown>;
}

/** 4.2 and 4.4's bounds on the model port. */
export const MODEL_PORT_LIMITS = Object.freeze({
	/** 4.4's `copilot.turn.iterations`: model requests per turn, counted here, not by the runtime. */
	rounds: 50,
	/** One provider request at a time per session: a runtime cannot fan requests out. */
	concurrent: 1,
	bodyBytes: 4 * 1024 * 1024,
	streamBytes: 16 * 1024 * 1024,
	streamMs: 10 * 60 * 1000,
	outputTokens: 16_384,
	inputTokens: 4_000_000,
});

const REPLY_MAX = 65_536;
/** The fields the panel's client joins events by. */
const JOINING_IDS = ['messageId', 'parentMessageId', 'toolCallId'];

/**
 * Bounds on what a runtime can make the trusted side do in one turn: refusals it can have journaled, after which a
 * refused message is answered and no longer journaled and the turn fails; and events it can send the panel, after
 * which the turn stops at its limit (3.2).
 */
export const PORT_BUDGETS = Object.freeze({ refusals: 20, events: 100_000 });

export interface CopilotHostOptionsV1 {
	launcher: RuntimeLauncherV1;
	transport: ModelTransportV1;
	/** Called when a port refuses a message on the model or panel port, which have no journal of their own. */
	onRefused?(port: 'model' | 'panel', reason: string): void;
}

/** The runner the kernel is given, and the panel's side of it. */
export interface CopilotHostV1 extends CopilotRunnerV1 {
	/** Phase 7's grading request (13.3), in a runtime of its own beside the sessions'. */
	pick(request: AffordancePickRequestV1): Promise<AffordancePickAnswerV1>;
	/** The filtered events of a session's runs. Returns an unsubscribe. */
	subscribe(session: string, listener: (event: PanelEventV1) => void): () => void;
	/** The run id the panel's `ChatClient` chose for a session's next turn. */
	expectRun(session: string, runId: string): void;
	/** Read once by the kernel's next `copilot-message-send` of that session. */
	takeRunId(session: string): string | undefined;
	/** Stop every run as `session-changed` and remove the runtimes (3.2). */
	reset(): void;
}

interface SessionState {
	kind: CopilotProviderKindV1;
	agent: PortLike;
	model: PortLike;
	panel: PortLike;
	/** The current run, or the last one: its capability stays to journal a refusal between turns. */
	run?: CopilotRunV1;
	live: boolean;
	reply: string;
	usage: { inputTokens: number; outputTokens: number };
	streams: Map<string, AbortController>;
	/** This turn's model requests, refusals journaled and panel events. */
	rounds: number;
	refusals: number;
	/** The trusted transport's code for this run's last failed request, which a failed run reports (4.2, 14). */
	modelCode?: string;
	events: number;
	/**
	 * Each unit composer's model rounds and output tokens (7.3): counted toward its unit, never the turn's rounds, and
	 * its output apart from the turn's output limit; its input counts toward the turn's input tokens (4.4).
	 */
	units: Map<string, { rounds: number; output: number }>;
	unitOutput: number;
	/** Session-scoped 128-bit nonce shared with the runtime worker for content/delegation framing (5.2, 9.5). */
	nonce: string;
	/** Active child delegation ports while a child runs; parent dispatch is paused whenever this is set (9.5). */
	activeChild?: ActiveChildPorts;
	/** True while `delegate-begin` admission is in flight; reserves the session synchronously before any await (9.5). */
	pendingChild: boolean;
	/** Recently settled child capabilities in this turn so `delegate-end` stays idempotent after limit/stop. */
	settledChildren: Map<string, CopilotDelegationCapabilityV1>;
}

type Checked =
	| { ok: true; message: Record<string, unknown> & { key: string } }
	| { ok: false; reason: string; keys: string[]; id?: number };

/** A plain object whose `key` its port defines, holding no key outside that row (3.2). */
export function checkPortMessage(
	data: unknown,
	table: Readonly<Record<string, readonly string[]>>
): Checked {
	if (data === null || typeof data !== 'object' || Array.isArray(data)) {
		return { ok: false, reason: 'Not an object', keys: [] };
	}
	const proto = Object.getPrototypeOf(data);
	if (proto !== Object.prototype && proto !== null) {
		return { ok: false, reason: 'Not a plain object', keys: [] };
	}
	const message = data as Record<string, unknown>;
	const id = Number.isSafeInteger(message.id) ? (message.id as number) : undefined;
	const row = typeof message.key === 'string' ? table[message.key] : undefined;
	if (!row || !Object.hasOwn(table, message.key as string)) {
		return {
			ok: false,
			reason: 'A key this port does not define',
			keys: ['key'],
			...(id !== undefined ? { id } : {}),
		};
	}
	const extra = Object.keys(message).filter((key) => !row.includes(key));
	if (extra.length > 0) {
		return {
			ok: false,
			reason: 'Keys this port does not define',
			keys: extra,
			...(id !== undefined ? { id } : {}),
		};
	}
	if (row.includes('id') && id === undefined) {
		return { ok: false, reason: 'A message without its id', keys: ['id'] };
	}
	return { ok: true, message: message as Record<string, unknown> & { key: string } };
}

/**
 * A runtime's event as the panel may see it (3.2): a type `PANEL_EVENT_FIELDS` names, with only that type's fields and
 * only string values, each at most 65,536 characters. Anything else is dropped: the panel draws text and tool calls
 * alone, and no interrupt, approval state, `CUSTOM` event or snapshot reaches it.
 *
 * A cut never changes what the panel joins (#5545), since the relay's key guard matched the whole stream: a longer
 * `delta` is sent as several events, not cut, and an event with a longer id is dropped, since two ids cut to the same
 * start would join two messages or calls. The other fields are each shown alone, and are cut.
 */
export function panelEvents(event: unknown): (Record<string, string> & { type: string })[] {
	if (event === null || typeof event !== 'object' || Array.isArray(event)) return [];
	const type = (event as { type?: unknown }).type;
	if (typeof type !== 'string' || !Object.hasOwn(PANEL_EVENT_FIELDS, type)) return [];
	if (
		type === 'TEXT_MESSAGE_CONTENT' &&
		typeof (event as { subagentRunId?: unknown }).subagentRunId === 'string'
	) {
		return [];
	}
	const copy: Record<string, string> & { type: string } = { type };
	let delta = '';
	for (const field of PANEL_EVENT_FIELDS[type] ?? []) {
		const value = (event as Record<string, unknown>)[field];
		if (typeof value !== 'string') continue;
		if (value.length > REPLY_MAX && JOINING_IDS.includes(field)) return [];
		if (field === 'delta') delta = value;
		copy[field] = value.slice(0, REPLY_MAX);
	}
	// Every message the runtime starts is the model's: it can never draw text as the person's (3.4).
	if (type === 'TEXT_MESSAGE_START') copy.role = 'assistant';
	const events = [copy];
	for (let at = REPLY_MAX; at < delta.length; at += REPLY_MAX)
		events.push({ ...copy, delta: delta.slice(at, at + REPLY_MAX) });
	return events;
}

/** A copy with nothing but JSON in it, so no function or prototype crosses a port. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value ?? null)) as T;

const refusal = (message: string) => ({
	code: 'COPILOT_PORT_REFUSED' as const,
	message,
	suggestion: 'None: only the runtime uses the port',
});

/**
 * The trusted halves of a session's ports, and the runner the kernel calls. One set of ports per session, so a
 * runtime can never name another session: the port it writes on is the session (3.2, T19).
 */
export function createCopilotHost(options: CopilotHostOptionsV1): CopilotHostV1 {
	const sessions = new Map<string, SessionState>();
	const listeners = new Map<string, Set<(event: PanelEventV1) => void>>();
	const expected = new Map<string, string>();
	let streams = 0;

	const emit = (session: string, event: PanelEventV1) => {
		for (const listener of [...(listeners.get(session) ?? [])]) {
			try {
				listener(event);
			} catch (error) {
				(globalThis as { reportError?: (error: unknown) => void }).reportError?.(error);
			}
		}
	};

	/** The current run's capability, or a refusal-only one between turns. */
	const capability = (state: SessionState): CopilotAgentCapabilityV1 | undefined =>
		state.run?.agent;

	/**
	 * A refusal on any of the session's ports, journaled through the agent port's half (`COPILOT_PORT_REFUSED`, 3.2)
	 * while the turn's budget lasts; past it, a running turn fails and nothing more is journaled.
	 */
	async function refuseOn(
		state: SessionState,
		port: 'agent' | 'model' | 'panel',
		reason: string,
		keys: readonly string[]
	): Promise<unknown> {
		const text = `${port === 'agent' ? '' : `${port} port: `}${reason}`;
		if (port !== 'agent') options.onRefused?.(port, text);
		state.refusals += 1;
		const agent = capability(state);
		if (state.refusals > PORT_BUDGETS.refusals || !agent) {
			if (state.run && state.live)
				end(state, state.run, { state: 'failed', failure: { code: 'COPILOT_PORT_REFUSED' } });
			return { success: false, error: refusal(text) };
		}
		return agent.refuse(text, keys);
	}

	function delegationBridgeFor(state: SessionState, run: CopilotRunV1): HostDelegationBridge {
		return {
			sessionNonce: state.nonce,
			run,
			live: () => state.live && state.run === run,
			usage: state.usage,
			unitOutput: () => state.unitOutput,
			rounds: () => state.rounds,
			addParentRound: () => {
				state.rounds += 1;
			},
			addParentTokens: (inputDelta, outputDelta) => {
				if (state.run !== run) return;
				state.usage.inputTokens += inputDelta;
				state.usage.outputTokens += outputDelta;
			},
			onParentLimit: () => {
				if (state.run === run && state.live) {
					end(state, run, { state: 'stopped', stoppedBy: 'limit', parentLimitExceeded: true });
				}
			},
			setModelCode: (code) => {
				if (state.run === run) state.modelCode = code;
			},
			nextStreamId: () => `mst_${++streams}`,
			transport: options.transport,
			createUsageReader: (kind) => new UsageReader(kind),
			checkPortMessage,
			refuseOn: (port, reason, keys) => refuseOn(state, port, reason, keys),
			refuseChildAgent: async (childCap, reason, keys) => {
				state.refusals += 1;
				if (state.refusals > PORT_BUDGETS.refusals) {
					if (state.run && state.live) {
						end(state, state.run, { state: 'failed', failure: { code: 'COPILOT_PORT_REFUSED' } });
					}
					return { success: false, error: refusal(reason) };
				}
				return childCap.refuse(reason, keys);
			},
			limits: MODEL_PORT_LIMITS,
			show: (event) => {
				if (state.run === run && state.live) emit(run.session.id, { runId: run.runId, event });
			},
			onClosed: (child, reason) => {
				if (state.activeChild === child) state.activeChild = undefined;
				state.settledChildren.set(child.capability.id, child.capability);
				if (state.settledChildren.size > 16) {
					state.settledChildren.delete(state.settledChildren.keys().next().value as string);
				}
				if (
					run.directDelegation?.capability === child.capability &&
					state.run === run &&
					state.live
				) {
					if (reason?.code === 'DELEGATION_LIMIT_EXCEEDED') {
						end(state, run, {
							state: 'stopped',
							stoppedBy: 'limit',
							parentLimitExceeded: reason.parentLimitExceeded === true,
						});
					} else if (reason?.code === 'COPILOT_STOPPED') {
						end(state, run, { state: 'stopped', stoppedBy: 'person' });
					} else {
						end(state, run, { state: 'done' });
					}
				}
			},
		};
	}

	function serveAgent(state: SessionState): void {
		state.agent.onmessage = async ({ data }) => {
			if (!capability(state)) return;
			const checked = checkPortMessage(data, AGENT_PORT_KEYS);
			if (!checked.ok) {
				const result = await refuseOn(state, 'agent', checked.reason, checked.keys);
				if (checked.id !== undefined)
					state.agent.postMessage({ id: checked.id, result: plain(result) });
				return;
			}
			const agent = capability(state) as CopilotAgentCapabilityV1;
			const { message } = checked;
			const directCap = state.live ? state.run?.directDelegation?.capability : undefined;
			const matchingDirectEnd =
				directCap !== undefined &&
				message.key === 'delegate-end' &&
				typeof message.delegation === 'string' &&
				message.delegation === directCap.id;
			// Direct specialist runs permanently refuse all parent agent dispatch (except matching `delegate-end`, which settles the direct run).
			if (directCap !== undefined && !matchingDirectEnd) {
				const refused = await refuseOn(
					state,
					'agent',
					'Parent agent dispatch is refused during a direct delegation run',
					[message.key]
				);
				state.agent.postMessage({ id: message.id, result: plain(refused) });
				return;
			}
			// Pause parent agent dispatch while a child delegation is starting or active (9.5, T39): only matching `delegate-end` passes.
			if (
				state.pendingChild ||
				(state.activeChild !== undefined &&
					!(
						message.key === 'delegate-end' &&
						typeof message.delegation === 'string' &&
						message.delegation === state.activeChild.capability.id
					))
			) {
				const refused = await refuseOn(
					state,
					'agent',
					'Parent agent dispatch is paused while a child delegation is active',
					[message.key]
				);
				state.agent.postMessage({ id: message.id, result: plain(refused) });
				return;
			}
			let result: unknown;
			let input: unknown;
			try {
				// JSON alone crosses into the kernel: no BigInt, cycle or prototype the clone let through.
				input =
					message.key === 'call' || message.key === 'delegate-begin'
						? plain(message.input ?? {})
						: undefined;
			} catch {
				input = undefined;
			}
			if (!state.live) {
				result = await refuseOn(state, 'agent', 'No turn is running', [message.key]);
			} else if (message.key === 'delegate-begin') {
				const run = state.run;
				if (state.streams.size > 0) {
					result = await refuseOn(
						state,
						'agent',
						'Cannot start a delegation while a parent model stream is active',
						['delegate-begin']
					);
				} else if (
					!run ||
					!agent.delegateBegin ||
					typeof message.specialist !== 'string' ||
					message.specialist.length === 0 ||
					message.specialist.length > 128 ||
					input === undefined
				) {
					result = await refuseOn(state, 'agent', 'A specialist id and JSON input are needed', [
						'specialist',
					]);
				} else {
					const parsedBudget = parseDelegationBudget(message.budget);
					if (!parsedBudget.ok) {
						result = await refuseOn(
							state,
							'agent',
							'A delegation budget must only contain positive integer calls, rounds, inputTokens, outputTokens, or seconds',
							['budget']
						);
					} else {
						const budget = parsedBudget.value;
						const agentMember =
							typeof message.agentMember === 'string' ? message.agentMember : undefined;
						// Reserve synchronously BEFORE awaiting `delegateBegin` so concurrent messages in the same tick are refused.
						state.pendingChild = true;
						try {
							const begun = await agent.delegateBegin(
								{
									specialist: message.specialist,
									input,
									...(budget !== undefined ? { budget } : {}),
									...(agentMember !== undefined ? { agentMember } : {}),
								},
								{
									rounds: state.rounds,
									inputTokens: state.usage.inputTokens,
									outputTokens: state.usage.outputTokens - state.unitOutput,
								}
							);
							if (!begun.ok) {
								state.agent.postMessage({ id: message.id, result: plain(begun) });
								return;
							}
							if (!state.live || state.run !== run || begun.child.signal.aborted) {
								await begun.child.end('stopped', undefined, undefined, state.nonce);
								state.agent.postMessage({
									id: message.id,
									result: plain({
										ok: false,
										error: refusal('The turn ended while starting delegation'),
									}),
								});
								return;
							}
							const { child, transfer } = openChildPorts(
								begun.child,
								delegationBridgeFor(state, run)
							);
							state.activeChild = child;
							state.agent.postMessage(
								{
									id: message.id,
									result: plain({
										ok: true,
										delegation: begun.child.id,
										budget: begun.child.budget,
										tools: begun.child.tools,
										instructions: begun.child.instructions,
										input: begun.child.input,
										...(begun.child.guidance !== undefined
											? { guidance: begun.child.guidance }
											: {}),
									}),
								},
								[transfer[0], transfer[1]]
							);
							return;
						} finally {
							state.pendingChild = false;
						}
					}
				}
			} else if (message.key === 'delegate-end') {
				const id = typeof message.delegation === 'string' ? message.delegation : '';
				const active = state.activeChild?.capability.id === id ? state.activeChild : undefined;
				const cap = active?.capability ?? state.settledChildren.get(id);
				if (!cap) {
					result = await refuseOn(state, 'agent', 'No active delegation with that id', [
						'delegation',
					]);
				} else {
					const endState =
						message.state === 'limit' || message.state === 'stopped' || message.state === 'failed'
							? message.state
							: 'done';
					const output = typeof message.output === 'string' ? message.output : undefined;
					const rawCode = message.errorCode;
					const errorCode =
						typeof rawCode === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(rawCode)
							? rawCode
							: endState === 'failed' || rawCode !== undefined
								? 'RUN_ERROR'
								: undefined;
					if (active) {
						state.activeChild = undefined;
						closeChildPorts(active);
						state.settledChildren.set(id, cap);
					}
					if (state.run?.directDelegation?.capability === cap && state.live) {
						if (output !== undefined) state.reply = output.slice(0, REPLY_MAX);
						end(
							state,
							state.run,
							endState === 'failed'
								? { state: 'failed', failure: { code: errorCode ?? 'RUN_ERROR' } }
								: endState === 'limit'
									? { state: 'stopped', stoppedBy: 'limit', parentLimitExceeded: false }
									: endState === 'stopped'
										? { state: 'stopped', stoppedBy: 'person' }
										: { state: 'done' }
						);
					}
					result = await cap.end(endState, output, errorCode, state.nonce);
				}
			} else if (message.key === 'call') {
				result =
					typeof message.name === 'string' &&
					message.name.trim().length > 0 &&
					message.name.length <= 128 &&
					input !== undefined
						? await agent.call(message.name, input)
						: await refuseOn(state, 'agent', 'A command name and a JSON input are needed', [
								'name',
							]);
			} else if (message.key === 'listCommands') {
				result = await agent.listCommands();
			} else if (message.key === 'unit') {
				const unit = message.unit;
				// A unit whose composer went past its output tokens on its last answer is failed, its text never sent (7.3).
				const over =
					typeof unit === 'string' &&
					(state.units.get(unit)?.output ?? 0) > UNIT_LIMITS.outputTokens;
				result =
					typeof unit === 'string' && typeof message.text === 'string'
						? await agent.unit(unit, over ? '' : message.text)
						: await refuseOn(state, 'agent', 'A unit id and its text must be strings', ['unit']);
				// Its count goes only with the unit itself: a refused message leaves a live unit's spending in place.
				if (typeof unit === 'string' && agent.composing(unit) === undefined)
					state.units.delete(unit);
			} else {
				result =
					typeof message.notification === 'string'
						? await agent.confirmation(message.notification)
						: await refuseOn(state, 'agent', 'A notification id must be a string', [
								'notification',
							]);
			}
			state.agent.postMessage({ id: message.id, result: plain(result) });
		};
	}

	function serveModel(state: SessionState): void {
		const refuse = (id: number | undefined, message: string, code = 'COPILOT_PORT_REFUSED') => {
			void refuseOn(state, 'model', message, [code]);
			if (id !== undefined)
				state.model.postMessage({
					id,
					error: { ...refusal(message), code },
				});
		};
		state.model.onmessage = ({ data }) => {
			const checked = checkPortMessage(data, MODEL_PORT_KEYS);
			if (!checked.ok) return refuse(checked.id, `${checked.reason}: ${checked.keys.join(', ')}`);
			const { message } = checked;
			if (message.key === 'cancel') {
				if (typeof message.stream === 'string') state.streams.get(message.stream)?.abort();
				return;
			}
			const id = message.id as number;
			const run = state.run;
			// Only the session's own provider, and only while its turn runs (4.2).
			if (!run || !state.live) return refuse(id, 'No turn is running');
			// Direct specialist runs permanently refuse parent model dispatch (9.5).
			if (run.directDelegation !== undefined) {
				return refuse(id, 'Parent model dispatch is refused during a direct delegation run');
			}
			// Pause parent model dispatch while a child delegation is starting or active (9.5, T39).
			if (state.pendingChild || state.activeChild !== undefined) {
				return refuse(id, 'Parent model dispatch is paused while a child delegation is active');
			}
			if (message.provider !== run.provider.id) return refuse(id, 'Not this session’s provider');
			// 4.4's rounds, and one request at a time, counted here: the runtime's own loop limit is untrusted.
			if (state.streams.size >= MODEL_PORT_LIMITS.concurrent)
				return refuse(id, 'One model request at a time');
			// A unit composer's request (7.3): only for a unit this turn handed out and has not had back, within its rounds
			// and output tokens, which count toward the unit and never the turn's rounds.
			const unit = message.unit;
			let spent: { rounds: number; output: number } | undefined;
			const maxRounds = run.limits?.iterations ?? MODEL_PORT_LIMITS.rounds;
			const maxOutputTokens = run.limits?.outputTokens ?? MODEL_PORT_LIMITS.outputTokens;
			const maxInputTokens = run.limits?.inputTokens ?? MODEL_PORT_LIMITS.inputTokens;
			if (unit !== undefined) {
				const context = typeof unit === 'string' ? run.agent.composing(unit) : undefined;
				if (typeof unit !== 'string' || context === undefined)
					return refuse(id, 'No unit of this turn is being composed with that id');
				// The unit's own context and nothing more: no history, no tools, no other unit (7.3).
				if (!composerBodyIs(message.body, context))
					return refuse(id, 'A unit’s request sends its own context alone', 'MODEL_BODY_REFUSED');
				spent = state.units.get(unit) ?? { rounds: 0, output: 0 };
				state.units.set(unit, spent);
				if (spent.rounds >= UNIT_LIMITS.rounds)
					return refuse(id, 'The unit reached its limit of model rounds');
				if (spent.output >= UNIT_LIMITS.outputTokens)
					return refuse(id, 'The unit reached its limit of output tokens');
			} else if (state.rounds >= maxRounds) {
				refuse(id, 'The turn reached its limit of model rounds');
				end(state, run, { state: 'stopped', stoppedBy: 'limit' });
				return;
			} else if (state.usage.inputTokens >= maxInputTokens) {
				refuse(id, 'The turn reached its limit of input tokens');
				end(state, run, { state: 'stopped', stoppedBy: 'limit' });
				return;
			} else if (state.usage.outputTokens - state.unitOutput >= maxOutputTokens * maxRounds) {
				refuse(id, 'The turn reached its limit of output tokens');
				end(state, run, { state: 'stopped', stoppedBy: 'limit' });
				return;
			}
			const body = message.body;
			if (
				body === null ||
				typeof body !== 'object' ||
				Array.isArray(body) ||
				Object.getPrototypeOf(body) !== Object.prototype
			) {
				return refuse(id, 'The body must be an object', 'MODEL_BODY_REFUSED');
			}
			let text: string;
			try {
				text = JSON.stringify(body);
			} catch {
				return refuse(id, 'The body must be JSON', 'MODEL_BODY_REFUSED');
			}
			if (new TextEncoder().encode(text).length > MODEL_PORT_LIMITS.bodyBytes) {
				return refuse(id, 'The body is over 4 MiB', 'MODEL_BODY_REFUSED');
			}
			const sent = JSON.parse(text) as Record<string, unknown>;
			// 4.2: a missing `max_tokens` is set to the turn's output limit, and a larger one lowered to it.
			const asked = sent.max_tokens;
			const bound = spent ? UNIT_LIMITS.outputTokens - spent.output : maxOutputTokens;
			sent.max_tokens =
				typeof asked === 'number' && Number.isFinite(asked) && asked > 0
					? Math.min(Math.floor(asked), bound)
					: bound;
			if (spent) spent.rounds += 1;
			else state.rounds += 1;
			const stream = `mst_${++streams}`;
			const controller = new AbortController();
			state.streams.set(stream, controller);
			run.signal.addEventListener('abort', () => controller.abort(), { once: true });
			state.model.postMessage({ id, stream });
			void pump(state, run, stream, sent, controller, spent);
		};
	}

	async function pump(
		state: SessionState,
		run: CopilotRunV1,
		stream: string,
		body: Record<string, unknown>,
		controller: AbortController,
		unit?: { rounds: number; output: number }
	): Promise<void> {
		const usage = new UsageReader(run.provider.kind);
		const sentBytes = new TextEncoder().encode(JSON.stringify(body)).length;
		const estimatedInputTokens = Math.ceil(sentBytes / 4);
		const maxInputTokens = run.limits?.inputTokens ?? MODEL_PORT_LIMITS.inputTokens;
		const maxOutputTokens = run.limits?.outputTokens ?? MODEL_PORT_LIMITS.outputTokens;
		const maxRounds = run.limits?.iterations ?? MODEL_PORT_LIMITS.rounds;
		let bytes = 0;
		let status = 200;
		let code: string | undefined;
		const deadline = setTimeout(() => {
			code = 'MODEL_STREAM_LIMIT';
			controller.abort();
		}, MODEL_PORT_LIMITS.streamMs);
		try {
			const response = await options.transport.send(run.provider, body, controller.signal);
			status = response.status;
			for await (const chunk of response.body) {
				if (controller.signal.aborted) break;
				bytes += chunk.byteLength;
				if (bytes > MODEL_PORT_LIMITS.streamBytes) {
					code = 'MODEL_STREAM_LIMIT';
					controller.abort();
					break;
				}
				usage.read(chunk);
				// Always enforce the max of reported usage and streamed-byte estimate BEFORE forwarding each chunk.
				const effectiveInput = Math.max(usage.input, estimatedInputTokens);
				const effectiveOutput = Math.max(
					usage.output,
					usage.sawOutput ? Math.ceil(usage.streamedOutputBytes / 4) : Math.ceil(bytes / 4)
				);
				const inputOver = state.usage.inputTokens + effectiveInput > maxInputTokens;
				const outputOver = unit
					? unit.output + effectiveOutput > UNIT_LIMITS.outputTokens
					: state.usage.outputTokens - state.unitOutput + effectiveOutput >
						maxOutputTokens * maxRounds;
				if (inputOver || outputOver) {
					if (inputOver || !unit) code = 'MODEL_STREAM_LIMIT';
					controller.abort();
					break;
				}
				state.model.postMessage({ key: 'chunk', stream, chunk });
			}
		} catch (error) {
			if (!controller.signal.aborted) {
				status = 502;
				code = (error as { code?: string })?.code ?? 'MODEL_UNREACHABLE';
			}
		} finally {
			clearTimeout(deadline);
			state.streams.delete(stream);
		}
		usage.finish();
		// The turn's tokens are counted from the provider's stream, never from the runtime (4.4). A stream that said
		// nothing of its usage (a server that does not report it) is counted from its bytes, a token for every four,
		// so the turn's limits still bind (step 2's trust review).
		if (state.run === run) {
			const output = Math.max(
				usage.output,
				usage.sawOutput ? Math.ceil(usage.streamedOutputBytes / 4) : Math.ceil(bytes / 4)
			);
			const input =
				code === 'MODEL_STREAM_LIMIT'
					? Math.max(usage.input, estimatedInputTokens)
					: usage.sawInput
						? usage.input
						: estimatedInputTokens;
			state.usage.inputTokens += input;
			state.usage.outputTokens += output;
			// A composer's output counts toward its unit, apart from the turn's output limit (7.3, 4.4).
			if (unit) {
				unit.output += output;
				state.unitOutput += output;
			}
			if (code && code !== 'MODEL_STREAM_LIMIT') state.modelCode = code;
		}
		if (code) status = status >= 400 ? status : 502;
		state.model.postMessage({ key: 'done', stream, status, ...(code ? { code } : {}) });
		if (
			state.run === run &&
			state.live &&
			(state.usage.inputTokens > maxInputTokens ||
				state.usage.outputTokens - state.unitOutput > maxOutputTokens * maxRounds ||
				code === 'MODEL_STREAM_LIMIT')
		) {
			end(state, run, { state: 'stopped', stoppedBy: 'limit', parentLimitExceeded: true });
		}
	}

	function servePanel(state: SessionState, session: string): void {
		state.panel.onmessage = ({ data }) => {
			const checked = checkPortMessage(data, PANEL_PORT_KEYS);
			if (!checked.ok) {
				void refuseOn(state, 'panel', checked.reason, checked.keys);
				return;
			}
			const { message } = checked;
			const run = state.run;
			// Only the current run's, and only while it runs: a stopped run says nothing more.
			if (!run || !state.live || message.runId !== run.runId) return;
			if (message.key === 'end') {
				const code =
					typeof message.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(message.code)
						? message.code
						: 'RUN_ERROR';
				if (message.state === 'done') end(state, run, { state: 'done' });
				else if (message.state === 'limit') {
					const maxRounds = run.limits?.iterations ?? MODEL_PORT_LIMITS.rounds;
					const maxInput = run.limits?.inputTokens ?? MODEL_PORT_LIMITS.inputTokens;
					const maxOutput = run.limits?.outputTokens ?? MODEL_PORT_LIMITS.outputTokens;
					const parentOver =
						state.rounds >= maxRounds ||
						state.usage.inputTokens >= maxInput ||
						state.usage.outputTokens - state.unitOutput >= maxOutput * maxRounds;
					end(state, run, {
						state: 'stopped',
						stoppedBy: 'limit',
						parentLimitExceeded: run.directDelegation !== undefined ? parentOver : true,
					});
				}
				// The transport's code, when a request failed, is the trusted one: the runtime's is its own reading of it.
				else end(state, run, { state: 'failed', failure: { code: state.modelCode ?? code } });
				return;
			}
			for (const copy of panelEvents(message.event)) {
				state.events += 1;
				if (state.events > PORT_BUDGETS.events) {
					end(state, run, { state: 'stopped', stoppedBy: 'limit' });
					return;
				}
				// A specialist's calls are the host's own to show (9.5): the runtime never says one, nor uses its ids.
				if (
					copy.type.startsWith('TOOL_CALL') &&
					(run.directDelegation || copy.toolCallId?.startsWith('dlg_'))
				)
					continue;
				// A run's ids are the kernel's, never the runtime's.
				if ('runId' in copy) copy.runId = run.runId;
				if ('threadId' in copy) copy.threadId = run.session.id;
				if (copy.type === 'TEXT_MESSAGE_CONTENT' && typeof copy.delta === 'string') {
					state.reply = (state.reply + copy.delta).slice(0, REPLY_MAX);
				}
				emit(session, { runId: run.runId, event: copy });
				// A listener may stop the run: nothing more of it is said.
				if (!state.live) return;
			}
		};
	}

	function end(
		state: SessionState,
		run: CopilotRunV1,
		outcome: {
			state: 'done' | 'failed' | 'stopped';
			stoppedBy?: 'person' | 'limit' | 'session-changed';
			failure?: { code: string };
			parentLimitExceeded?: boolean;
		}
	): void {
		if (state.run !== run || !state.live) return;
		state.live = false;
		state.pendingChild = false;
		if (state.activeChild) {
			const child = state.activeChild;
			state.activeChild = undefined;
			closeChildPorts(
				child,
				outcome.state === 'failed' && outcome.failure?.code
					? { code: outcome.failure.code, message: `Delegation failed: ${outcome.failure.code}` }
					: undefined
			);
		}
		for (const controller of state.streams.values()) controller.abort();
		state.panel.postMessage({ key: 'abort', runId: run.runId });
		const direct = run.directDelegation?.capability;
		const finalize = (replyText: string) => {
			// The panel's client hears the run end however it ended, so a stopped run never leaves it waiting.
			emit(run.session.id, {
				runId: run.runId,
				event:
					outcome.state === 'failed'
						? {
								type: 'RUN_ERROR',
								runId: run.runId,
								threadId: run.session.id,
								message: `The turn failed: ${outcome.failure?.code ?? 'RUN_ERROR'}`,
							}
						: { type: 'RUN_FINISHED', runId: run.runId, threadId: run.session.id },
			});
			run.settle({
				...outcome,
				reply: replyText,
				usage: { ...state.usage },
				rounds: state.rounds,
				unitOutput: state.unitOutput,
			});
		};
		if (direct) {
			const endState =
				outcome.state === 'failed'
					? 'failed'
					: outcome.state === 'stopped'
						? outcome.stoppedBy === 'limit'
							? 'limit'
							: 'stopped'
						: 'done';
			void direct.end(endState, state.reply, outcome.failure?.code, state.nonce).then(
				(ended) => finalize(ended.state === 'done' ? (ended.output ?? '') : ''),
				() => finalize('')
			);
			return;
		}
		finalize(state.reply);
	}

	function open(run: CopilotRunV1): SessionState {
		const found = sessions.get(run.session.id);
		if (found && found.kind === run.provider.kind) return found;
		if (found) close(found);
		const Channel = (
			globalThis as unknown as { MessageChannel: new () => { port1: PortLike; port2: PortLike } }
		).MessageChannel;
		const agent = new Channel();
		const model = new Channel();
		const panel = new Channel();
		const state: SessionState = {
			kind: run.provider.kind,
			agent: agent.port1,
			model: model.port1,
			panel: panel.port1,
			live: false,
			reply: '',
			usage: { inputTokens: 0, outputTokens: 0 },
			streams: new Map(),
			rounds: 0,
			refusals: 0,
			events: 0,
			units: new Map(),
			unitOutput: 0,
			nonce: newSessionNonce(),
			pendingChild: false,
			settledChildren: new Map(),
		};
		serveAgent(state);
		serveModel(state);
		servePanel(state, run.session.id);
		sessions.set(run.session.id, state);
		options.launcher.launch(run.provider.kind, {
			agent: agent.port2,
			model: model.port2,
			panel: panel.port2,
		});
		return state;
	}

	// Grading pickers by provider kind (13.3), apart from every session's.
	const pickers = createPickers({
		options,
		nextStreamId: () => `mst_${++streams}`,
		checkPortMessage,
		plain,
		refusal,
	});

	function close(state: SessionState): void {
		state.pendingChild = false;
		if (state.activeChild) {
			closeChildPorts(state.activeChild);
			state.activeChild = undefined;
		}
		for (const controller of state.streams.values()) controller.abort();
		state.agent.close?.();
		state.model.close?.();
		state.panel.close?.();
	}

	return {
		pick: pickers.pick,
		start(run) {
			const state = open(run);
			if (state.run && state.live) end(state, state.run, { state: 'stopped', stoppedBy: 'person' });
			if (state.activeChild) {
				closeChildPorts(state.activeChild);
				state.activeChild = undefined;
			}
			state.pendingChild = false;
			state.run = run;
			state.live = true;
			state.reply = '';
			// A continuation counts on from what its turn spent (3.5, 4.4).
			state.usage = run.spent ? { ...run.spent.usage } : { inputTokens: 0, outputTokens: 0 };
			state.rounds = run.spent?.rounds ?? 0;
			state.refusals = 0;
			state.modelCode = undefined;
			state.events = 0;
			state.units = new Map();
			state.settledChildren.clear();
			// A continuation counts on from what its turn's composers spent, apart from its own output (3.5, 4.4).
			state.unitOutput = run.spent?.unitOutput ?? 0;
			run.onLiveUsage?.(() =>
				state.run === run
					? {
							rounds: state.rounds,
							usage: { ...state.usage },
							unitOutput: state.unitOutput,
						}
					: { rounds: 0, usage: { inputTokens: 0, outputTokens: 0 }, unitOutput: 0 }
			);
			run.signal.addEventListener(
				'abort',
				() => {
					if (state.run !== run || !state.live) return;
					state.live = false;
					state.pendingChild = false;
					if (state.activeChild) {
						closeChildPorts(state.activeChild);
						state.activeChild = undefined;
					}
					for (const controller of state.streams.values()) controller.abort();
					state.panel.postMessage({ key: 'abort', runId: run.runId });
					// The kernel ended the turn (a stop, a limit, a change of person): the panel's client hears it end.
					emit(run.session.id, {
						runId: run.runId,
						event: { type: 'RUN_FINISHED', runId: run.runId, threadId: run.session.id },
					});
				},
				{ once: true }
			);
			if (run.directDelegation) {
				const direct = run.directDelegation;
				const { child, transfer } = openChildPorts(
					direct.capability,
					delegationBridgeFor(state, run)
				);
				state.activeChild = child;
				state.panel.postMessage(
					{
						key: 'run-delegation',
						runId: run.runId,
						threadId: run.session.id,
						provider: plain(run.provider),
						nonce: state.nonce,
						delegation: plain({
							delegation: direct.capability.id,
							specialist: direct.capability.specialist,
							instructions: direct.capability.instructions,
							...(direct.capability.guidance !== undefined
								? { guidance: direct.capability.guidance }
								: {}),
							input: direct.input,
							budget: direct.capability.budget,
							tools: direct.capability.tools,
							...(direct.replyBefore !== undefined ? { replyBefore: direct.replyBefore } : {}),
							...(direct.continuationText !== undefined
								? { continuationText: direct.continuationText }
								: {}),
						}),
					},
					[transfer[0], transfer[1]]
				);
				return;
			}
			// The panel port carries in only the run, the thread and the text (3.2); the history and the provider are
			// the kernel's, from its records, never the panel's copy.
			state.panel.postMessage({
				key: 'run',
				runId: run.runId,
				threadId: run.session.id,
				text: run.text,
				history: plain(run.history),
				...(run.attachments && run.attachments.length > 0
					? { attachments: plain(run.attachments) }
					: {}),
				provider: plain(run.provider),
				nonce: state.nonce,
				...(run.specialists && run.specialists.length > 0
					? { specialists: plain(run.specialists) }
					: {}),
				...(run.packSkills && run.packSkills.length > 0
					? { packSkills: plain(run.packSkills) }
					: {}),
				...(run.preamble !== undefined ? { preamble: run.preamble } : {}),
				...(run.limits
					? {
							limits: {
								iterations: Math.max(1, run.limits.iterations - (run.spent?.rounds ?? 0)),
								outputTokens: run.limits.outputTokens,
								delegations: run.limits.delegations,
								seconds: run.limits.seconds,
							},
						}
					: {}),
			});
		},
		subscribe(session, listener) {
			const set = listeners.get(session) ?? new Set();
			set.add(listener);
			listeners.set(session, set);
			return () => {
				set.delete(listener);
			};
		},
		expectRun(session, runId) {
			expected.set(session, runId);
		},
		takeRunId(session) {
			const runId = expected.get(session);
			expected.delete(session);
			return runId;
		},
		reset() {
			for (const state of sessions.values()) {
				if (state.run && state.live)
					end(state, state.run, { state: 'stopped', stoppedBy: 'session-changed' });
				close(state);
			}
			sessions.clear();
			pickers.close();
			expected.clear();
			// The panel's subscriptions were the previous person's: none hears anything more.
			listeners.clear();
			options.launcher.reset();
		},
	};
}

const DELEGATION_BUDGET_KEYS = new Set([
	'calls',
	'rounds',
	'inputTokens',
	'outputTokens',
	'seconds',
]);

function parseDelegationBudget(
	raw: unknown
): { ok: true; value: Partial<DelegationBudgetV1> | undefined } | { ok: false } {
	if (raw === undefined) return { ok: true, value: undefined };
	const proto =
		raw !== null && typeof raw === 'object' && !Array.isArray(raw)
			? Object.getPrototypeOf(raw)
			: undefined;
	if (proto !== Object.prototype && proto !== null) return { ok: false };
	const out: Partial<DelegationBudgetV1> = {};
	try {
		const rec = raw as Record<string, unknown>;
		for (const key of Object.keys(rec)) {
			if (!DELEGATION_BUDGET_KEYS.has(key)) return { ok: false };
			const val = rec[key];
			if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 1) return { ok: false };
			out[key as keyof DelegationBudgetV1] = val;
		}
	} catch {
		return { ok: false };
	}
	return { ok: true, value: out };
}

/**
 * Reads token usage from a provider's server-sent events as they pass (4.4): Anthropic's `message_start` and
 * `message_delta`, which the test provider speaks too, Chat Completions' final `usage`, and the `usage` of the
 * Responses API's last event. Best effort over bytes; an event split over chunks or `data:` lines is joined.
 */
export class UsageReader {
	input = 0;
	output = 0;
	sawInput = false;
	sawOutput = false;
	#contentBytes = 0;
	readonly #events = new SseEvents();
	#pendingRawBytes = 0;
	#message = 0;
	readonly #encoder = new TextEncoder();
	constructor(readonly kind: CopilotProviderKindV1) {
		// OpenAI's own endpoint always reports its output, and its events repeat the request's instructions and tools, so
		// its output is estimated from what the events add, never from the stream's bytes.
		this.sawOutput = kind === 'openai';
	}

	/** Estimated output content bytes streamed so far (counting raw bytes of any incomplete SSE event). */
	get streamedOutputBytes(): number {
		return this.#contentBytes + this.#pendingRawBytes;
	}

	read(chunk: Uint8Array): void {
		this.#count(this.#events.read(chunk));
		// What an unfinished event adds is unknown until it ends, so its bytes stand in for it, unless its start shows
		// that it only repeats.
		this.#pendingRawBytes =
			this.kind === 'openai' && responsesLineRepeats(this.#events.pendingStart)
				? 0
				: this.#events.pendingBytes;
	}

	/** Counts an event the stream's end leaves unterminated; one cut short keeps its estimate. */
	finish(): void {
		const events = this.#events.finish();
		if (events.length === 0) return;
		this.#pendingRawBytes = 0;
		this.#count(events);
	}

	#count(events: SseEvent[]): void {
		const addText = (value: unknown) => {
			if (typeof value === 'string' && value.length > 0) {
				this.#contentBytes += this.#encoder.encode(value).byteLength;
			}
		};
		for (const { data, json } of events) {
			const count = (value: unknown) =>
				typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
			if (this.kind === 'anthropic' || this.kind === 'test') {
				if (data.type === 'content_block_start') {
					const block = data.content_block as Record<string, unknown> | undefined;
					if (block) {
						addText(block.text);
						addText(block.thinking);
						if (
							block.input !== null &&
							typeof block.input === 'object' &&
							Object.keys(block.input as Record<string, unknown>).length > 0
						) {
							addText(JSON.stringify(block.input));
						}
					}
				} else if (data.type === 'content_block_delta') {
					const delta = data.delta as Record<string, unknown> | undefined;
					if (delta) {
						addText(delta.text);
						addText(delta.partial_json);
						addText(delta.thinking);
					}
				}
				const usage =
					(data.message as { usage?: Record<string, unknown> } | undefined)?.usage ??
					(data.usage as Record<string, unknown> | undefined);
				if (!usage) continue;
				// `message_delta`'s count is the message's so far, so only what it adds is counted.
				if (data.type === 'message_start') {
					const incIn = count(usage.input_tokens);
					if (incIn > 0) {
						this.input += incIn;
						this.sawInput = true;
					}
					const incOut = count(usage.output_tokens);
					if (incOut > 0) {
						this.#message = incOut;
						this.output += this.#message;
						this.sawOutput = true;
					}
				} else if (data.type === 'message_delta') {
					const now = count(usage.output_tokens);
					if (now > this.#message) {
						this.output += now - this.#message;
						this.#message = now;
						this.sawOutput = true;
					}
				}
			} else if (this.kind === 'openai') {
				for (const text of responsesOutputOf(data, json)) addText(text);
				const usage = responsesUsageOf(data);
				const incIn = count(usage?.input_tokens);
				if (incIn > 0) {
					this.input += incIn;
					this.sawInput = true;
				}
				this.output += count(usage?.output_tokens);
			} else {
				const choices = Array.isArray(data.choices) ? data.choices : [];
				for (const rawChoice of choices) {
					const delta = (rawChoice as { delta?: Record<string, unknown> } | undefined)?.delta;
					if (!delta) continue;
					addText(delta.content);
					addText(delta.reasoning_content);
					addText(delta.reasoning);
					if (Array.isArray(delta.tool_calls)) {
						for (const tc of delta.tool_calls) {
							const fn = (tc as { function?: Record<string, unknown> } | undefined)?.function;
							if (!fn) continue;
							addText(fn.name);
							addText(fn.arguments);
						}
					}
				}
				const usage = data.usage as Record<string, unknown> | undefined;
				if (!usage) continue;
				const incIn = count(usage.prompt_tokens);
				if (incIn > 0) {
					this.input += incIn;
					this.sawInput = true;
				}
				const incOut = count(usage.completion_tokens);
				if (incOut > 0) {
					this.output += incOut;
					this.sawOutput = true;
				}
			}
		}
	}
}
