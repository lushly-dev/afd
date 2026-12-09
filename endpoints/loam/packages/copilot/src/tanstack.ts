/**
 * @fileoverview The runtime adapter over TanStack AI (phase 5 specification, 4.3; D27): `chat()` with Loam's tools,
 * whose `execute` calls the agent port, and TanStack's own provider adapter with the model port's `fetch` (S6). No
 * `needsApproval`, no client tools and no interrupt. TanStack's types stay inside this file.
 */

import { type AnyTextAdapter, chat, maxIterations } from '@tanstack/ai';
import { composeOf, composeUnit, oneAtATime } from './compose.js';
import {
	buildSystemPrompt,
	messagesFor,
	serverClaimBlock,
	sessionNonce,
	toolResultText,
} from './context.js';
import { buildSpecialistSubagents, runSpecialistStream } from './subagents.js';
import type {
	AgUiEventV1,
	CommandResultLike,
	CopilotProviderV1,
	CopilotRuntimeV1,
} from './types.js';

/** Makes a provider kind's text adapter over the model port's `fetch`. */
export type AdapterFactory = (
	provider: CopilotProviderV1,
	fetchImpl: typeof fetch
) => AnyTextAdapter;

/** The tool that reads a confirmation this session raised (3.5's continuation names it), never the kernel's command. */
export const CONFIRMATION_TOOL = Object.freeze({
	name: 'confirmation-get',
	description:
		'Read how a confirmation this conversation raised ended, and the result of the call the shell ran once the person confirmed it',
	inputSchema: {
		type: 'object',
		properties: { notification: { type: 'string', minLength: 1, maxLength: 64 } },
		required: ['notification'],
		additionalProperties: false,
	} as Record<string, unknown>,
});

/** 4.4's defaults, which phase 4's settings will set. */
export const RUNTIME_LIMITS = Object.freeze({ iterations: 16, outputTokens: 16_384 });

/** Phase 7's grading request (13.3): one model round, a short answer. The kernel's half bounds it again. */
export const PICK_LIMITS = Object.freeze({ outputTokens: 1_024 });

/** What every tool of a grading request answers, were TanStack to run it: nothing ran. */
const NOT_RUN = 'Not run: this request only asks which tool answers the message.';

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

export function createTanStackRuntime(adapterFor: AdapterFactory): CopilotRuntimeV1 {
	/** A session's random value for its content blocks (5.2), for the life of this runtime. */
	const nonces = new Map<string, string>();
	const nonceFor = (sessionId: string, provided?: string): string => {
		if (provided && /^[0-9a-f]{32}$/.test(provided)) {
			nonces.set(sessionId, provided);
			return provided;
		}
		let nonce = nonces.get(sessionId);
		if (!nonce) {
			nonce = sessionNonce();
			nonces.set(sessionId, nonce);
		}
		return nonce;
	};
	return {
		async *turn(input, ports) {
			const blockValue = nonceFor(input.session.id, input.nonce);
			const adapter = adapterFor(input.provider, ports.model.fetchFor(input.provider));
			/**
			 * A call's result as the session's model is told it. A unit (7.3) is composed apart, in a fresh context over the
			 * model port tagged with the unit, and the kernel sends the text to its submit: the model is told the unit's id
			 * and state alone, never its parts or the submit's result.
			 */
			// One composer at a time (`oneAtATime`).
			const queue = oneAtATime();
			const answered = async (result: CommandResultLike): Promise<CommandResultLike> => {
				const compose = composeOf(result);
				if (!compose) return result;
				const mine = queue(() =>
					composeUnit(
						adapterFor(
							input.provider,
							ports.model.fetchFor(input.provider, { unit: compose.unit })
						),
						compose,
						ports.signal
					)
				);
				return ports.agent.unit(compose.unit, await mine);
			};
			const tools = [
				...input.tools.map((tool) => ({
					name: tool.name,
					// A `per-part` server's description is its claim (4.5, 5.2).
					description: tool.claim
						? serverClaimBlock(tool.claim.source, tool.description, blockValue)
						: tool.description,
					inputSchema: tool.inputSchema,
					execute: async (args: unknown) =>
						toolResultText(
							tool.name,
							await answered(await ports.agent.call(tool.name, args ?? {})),
							blockValue
						),
				})),
				// A confirmation this session raised, read through the agent port's `confirmation` alone (3.2, 6.2): the
				// outcome of a call the person confirmed, which the kernel's half lets it read and nothing else.
				{
					...CONFIRMATION_TOOL,
					execute: async (args: unknown) =>
						toolResultText(
							CONFIRMATION_TOOL.name,
							await ports.agent.confirmation(
								String((args as { notification?: unknown } | null)?.notification ?? '')
							),
							blockValue
						),
				},
			];
			const subagents =
				input.specialists && input.specialists.length > 0
					? await buildSpecialistSubagents({
							adapterFor,
							specialists: input.specialists,
							sessionId: input.session.id,
							runId: input.runId,
							provider: input.provider,
							nonce: blockValue,
							parentAgent: ports.agent,
							...(input.limits ? { limits: input.limits } : {}),
						})
					: undefined;
			const abortController = new AbortController();
			if (ports.signal.aborted) abortController.abort();
			ports.signal.addEventListener('abort', () => abortController.abort(), { once: true });
			const stream = chat({
				adapter,
				messages: messagesFor(input.history, input.text, input.attachments, blockValue),
				systemPrompts: [buildSystemPrompt(input.packSkills, blockValue, input.preamble)],
				tools,
				...(subagents && subagents.agents.length > 0
					? { subagents: { agents: subagents.agents, limits: subagents.limits } }
					: {}),
				abortController,
				agentLoopStrategy: maxIterations(
					typeof input.limits?.iterations === 'number' && input.limits.iterations >= 1
						? Math.floor(input.limits.iterations)
						: RUNTIME_LIMITS.iterations
				),
				threadId: input.session.id,
				runId: input.runId,
				// 4.2: the runtime sets `max_tokens`, since the adapter would send its own default; the trusted half
				// lowers a larger one anyway.
				modelOptions: {
					max_tokens:
						typeof input.limits?.outputTokens === 'number' && input.limits.outputTokens >= 1
							? Math.floor(input.limits.outputTokens)
							: RUNTIME_LIMITS.outputTokens,
				},
			} as never) as AsyncIterable<AgUiEventV1>;
			for await (const event of stream) {
				// Subagent-scoped text events belong to child delegations, never the parent assistant's reply.
				if (
					event.type === 'TEXT_MESSAGE_CONTENT' &&
					typeof (event as { subagentRunId?: unknown }).subagentRunId === 'string'
				) {
					continue;
				}
				yield event;
			}
		},
		async pick(input, ports) {
			const adapter = adapterFor(input.provider, ports.model.fetchFor(input.provider));
			const abortController = new AbortController();
			if (ports.signal.aborted) abortController.abort();
			ports.signal.addEventListener('abort', () => abortController.abort(), { once: true });
			// The first call by the stream's order, and its arguments as the model sent them (13.3): read from the
			// stream before TanStack checks them against the schema, so a pick that leaves out a key the prompt does
			// not name still counts. The tools run nothing; their phase only ends the one round.
			let first:
				| { id: string; name: string; args: string; input?: Record<string, unknown> }
				| undefined;
			let ended = false;
			const fresh = sessionNonce();
			const stream = chat({
				adapter,
				messages: [{ role: 'user', content: input.prompt }],
				systemPrompts: [input.system],
				tools: input.tools.map((tool) => ({
					name: tool.name,
					description: tool.description,
					inputSchema: tool.inputSchema,
					execute: async () => NOT_RUN,
				})),
				abortController,
				// One model request: the tools' phase records the calls, and the loop stops before a second round.
				agentLoopStrategy: maxIterations(1),
				threadId: `pick-${fresh}`,
				runId: `pick-run-${fresh}`,
				modelOptions: { max_tokens: PICK_LIMITS.outputTokens },
			} as never) as AsyncIterable<AgUiEventV1>;
			for await (const event of stream) {
				// Once the first call has ended the pick is known; a later error (the tool phase's, say) does not undo it.
				if (event.type === 'RUN_ERROR' && !ended)
					throw Object.assign(new Error('The grading request failed'), {
						code: typeof event.code === 'string' ? event.code : 'RUN_ERROR',
					});
				const callId = typeof event.toolCallId === 'string' ? event.toolCallId : undefined;
				if (
					first === undefined &&
					event.type === 'TOOL_CALL_START' &&
					callId !== undefined &&
					typeof event.toolCallName === 'string'
				)
					first = { id: callId, name: event.toolCallName, args: '' };
				else if (first && !ended && callId === first.id) {
					if (event.type === 'TOOL_CALL_ARGS' && typeof event.delta === 'string')
						first.args += event.delta;
					else if (event.type === 'TOOL_CALL_END') {
						ended = true;
						if (isRecord(event.input)) first.input = { ...event.input };
					}
				}
			}
			if (abortController.signal.aborted)
				throw Object.assign(new Error('The grading request was stopped'), {
					code: 'COPILOT_STOPPED',
				});
			if (first === undefined) return null;
			let args = first.input;
			if (args === undefined) {
				try {
					const parsed: unknown = first.args === '' ? {} : JSON.parse(first.args);
					args = isRecord(parsed) ? parsed : {};
				} catch {
					args = {};
				}
			}
			return { name: first.name, input: args };
		},
		async *delegate(input, ports) {
			const blockValue = nonceFor(input.session.id, input.nonce);
			yield* runSpecialistStream(
				adapterFor,
				{
					sessionId: input.session.id,
					runId: input.runId,
					provider: input.provider,
					nonce: blockValue,
					delegation: input.delegation,
				},
				ports
			);
		},
	};
}
