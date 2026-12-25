/**
 * @fileoverview Specialist subagents over `@tanstack/ai` 1.4.0's public `defineAgent` and plain `SubagentLimits`
 * (phase 5 specification, 9.5): maps qualified Loam specialist ids bijectively to provider-safe synthetic tool names
 * (`/^[a-zA-Z0-9_-]{1,64}$/`), caps active specialists at 24 per turn, runs each child `chat()` in a fresh context
 * over host-minted `childAgentPort` and `childModelPort`, and forwards unknown tool calls to the kernel so
 * `SPECIALIST_TOOL_REFUSED` is enforced and recorded on the trusted side.
 */

import {
	type AnyTextAdapter,
	chat,
	type DefinedAgent,
	defineAgent,
	maxIterations,
} from '@tanstack/ai';
import {
	DELEGATION_INPUT_MAX_BYTES,
	labelsOf,
	serverClaimBlock,
	specialistMessagesFor,
	specialistSystemPrompt,
	toolResultText,
} from './context.js';
import { AgentPort, ModelPort } from './ports.js';
import type {
	AgentPortV1,
	AgUiEventV1,
	CommandResultLike,
	CopilotProviderV1,
	DirectDelegationRunV1,
	ModelPortV1,
	SpecialistDescriptorV1,
	ToolDescriptorV1,
} from './types.js';

/** Maximum specialist subagent tools offered in one turn (9.5). */
export const SPECIALISTS_MAX = 24;

/** Maximum length of a provider-safe synthetic tool name (9.5). */
const TOOL_NAME_MAX = 64;

/** Tool descriptor for reading a confirmation raised during the session (shared with `tanstack.ts`). */
const CONFIRMATION_TOOL = Object.freeze({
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

const sanitizeSegment = (value: string): string =>
	value.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+/, '') || 'item';

/** Lowercase 8-hex SHA-256 prefix of `value`, computed with WebCrypto. */
async function sha256Hex8(value: string): Promise<string> {
	const bytes = new TextEncoder().encode(value);
	const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
	return Array.from(new Uint8Array(digest).slice(0, 4), (byte) =>
		byte.toString(16).padStart(2, '0')
	).join('');
}

/**
 * Bijective, deterministic provider-safe synthetic tool name for a qualified specialist id (9.5):
 * - `<instance>/<id>` -> `delegate__<instance>__<id>` when `<= 64` chars
 * - `pack:<packId>/<id>` -> `delegate__pack__<packId>__<id>` when `<= 64` chars
 * - When `> 64` chars: `<prefix>__<truncated>__<8-hex sha256(qualifiedId)>` (`<= 64` chars)
 */
export async function specialistToolName(qualifiedId: string): Promise<string> {
	const isPack = qualifiedId.startsWith('pack:');
	const body = isPack ? qualifiedId.slice('pack:'.length) : qualifiedId;
	const slash = body.indexOf('/');
	const owner = slash >= 0 ? body.slice(0, slash) : body;
	const id = slash >= 0 ? body.slice(slash + 1) : 'agent';
	const prefix = isPack ? 'delegate__pack' : 'delegate';
	const rest = `${sanitizeSegment(owner)}__${sanitizeSegment(id)}`;
	const candidate = `${prefix}__${rest}`;
	if (candidate.length <= TOOL_NAME_MAX && /^[a-zA-Z0-9_-]{1,64}$/.test(candidate)) {
		return candidate;
	}
	const hash8 = await sha256Hex8(qualifiedId);
	const maxTrunc = Math.max(1, TOOL_NAME_MAX - prefix.length - 2 - 2 - hash8.length);
	const truncated = rest.slice(0, maxTrunc).replace(/_+$/, '') || 's';
	return `${prefix}__${truncated}__${hash8}`;
}

/**
 * Deterministic ordering and per-turn bijective map of up to `SPECIALISTS_MAX` (24) specialists (9.5).
 * App specialists sort before pack specialists, then lexicographically by `qualifiedId`.
 */
export async function buildSpecialistNameMap(
	specialists: ReadonlyArray<SpecialistDescriptorV1>,
	cap = SPECIALISTS_MAX
): Promise<{
	ordered: SpecialistDescriptorV1[];
	toSynthetic: Map<string, string>;
	toQualified: Map<string, string>;
}> {
	const limit = Math.max(0, Math.min(cap, SPECIALISTS_MAX));
	const sorted = [...specialists]
		.sort((a, b) => {
			const ap = a.qualifiedId.startsWith('pack:') ? 1 : 0;
			const bp = b.qualifiedId.startsWith('pack:') ? 1 : 0;
			return (
				ap - bp || (a.qualifiedId < b.qualifiedId ? -1 : a.qualifiedId > b.qualifiedId ? 1 : 0)
			);
		})
		.slice(0, limit);
	const toSynthetic = new Map<string, string>();
	const toQualified = new Map<string, string>();
	const ordered: SpecialistDescriptorV1[] = [];
	for (const specialist of sorted) {
		if (toSynthetic.has(specialist.qualifiedId)) continue;
		let name = await specialistToolName(specialist.qualifiedId);
		let salt = 0;
		while (toQualified.has(name)) {
			// Extremely unlikely hash collision safeguard: disambiguate deterministically within 64 chars.
			const hash8 = await sha256Hex8(`${specialist.qualifiedId}#${toQualified.size}#${salt++}`);
			const maxTrunc = Math.max(1, TOOL_NAME_MAX - 12 - hash8.length);
			name = `delegate__${name.slice(0, maxTrunc)}__${hash8}`;
		}
		toSynthetic.set(specialist.qualifiedId, name);
		toQualified.set(name, specialist.qualifiedId);
		ordered.push(specialist);
	}
	return { ordered, toSynthetic, toQualified };
}

/** Plain `SubagentLimits` object passed to `chat({ subagents: { agents, limits } })` (9.5). */
export interface PlainSubagentLimitsV1 {
	maxDepth: number;
	maxConcurrent: number;
	maxCalls: number;
	timeoutMs?: number;
}

/** Makes a provider kind's text adapter over a model port's `fetch`. */
export type SpecialistAdapterFactory = (
	provider: CopilotProviderV1,
	fetchImpl: typeof fetch
) => AnyTextAdapter;

/** Explicit schema for specialists without a manifest `input_schema` so TanStack AI never forwards parent messages (9.5). */
const UNTYPED_SPECIALIST_INPUT_SCHEMA: Record<string, unknown> = Object.freeze({
	type: 'object',
	properties: {
		prompt: {
			type: 'string',
			minLength: 1,
			maxLength: DELEGATION_INPUT_MAX_BYTES,
			description: 'Focused instruction for the specialist.',
		},
	},
	required: ['prompt'],
	additionalProperties: false,
});

function clampPromptInput(prompt: string): { prompt: string } {
	const encoder = new TextEncoder();
	const candidate = { prompt };
	if (encoder.encode(JSON.stringify(candidate)).length <= DELEGATION_INPUT_MAX_BYTES)
		return candidate;
	let lo = 0;
	let hi = prompt.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (
			encoder.encode(JSON.stringify({ prompt: prompt.slice(0, mid) })).length <=
			DELEGATION_INPUT_MAX_BYTES
		) {
			lo = mid;
		} else {
			hi = mid - 1;
		}
	}
	return { prompt: prompt.slice(0, lo) };
}

function parseRawToolArgs(raw: unknown): Record<string, unknown> {
	if (typeof raw === 'string') {
		try {
			const parsed = JSON.parse(raw);
			return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: {};
		} catch {
			return {};
		}
	}
	return raw !== null && typeof raw === 'object' && !Array.isArray(raw)
		? (raw as Record<string, unknown>)
		: {};
}

/**
 * Run a single specialist `chat()` stream over dedicated `childAgent` and `childModel` ports (9.5).
 * Receives ONLY Loam's trusted specialist preamble + `instructions` + optional nonce-framed `guidance` +
 * validated input JSON (never the parent turn's transcript). Unknown tool calls emitted by the model are
 * forwarded to `childAgent.call(...)` via public `onToolPhaseComplete` middleware so the trusted kernel
 * enforces `SPECIALIST_TOOL_REFUSED` and records them on `delegation.calls`.
 */
export async function* runSpecialistStream(
	adapterFor: SpecialistAdapterFactory,
	input: {
		sessionId: string;
		runId: string;
		provider: CopilotProviderV1;
		nonce: string;
		delegation: DirectDelegationRunV1;
	},
	ports: { agent: AgentPortV1; model: ModelPortV1; signal: AbortSignal }
): AsyncIterable<AgUiEventV1> {
	const { delegation, nonce } = input;
	const adapter = adapterFor(input.provider, ports.model.fetchFor(input.provider));
	const declaredNames = new Set<string>([
		...delegation.tools.map((tool) => tool.name),
		CONFIRMATION_TOOL.name,
	]);
	let limitHit = false;
	let waitingForConfirmation = false;
	let stoppedHit = false;
	const checkResult = (result: CommandResultLike) => {
		// Loam's own word alone: an app's server may answer with any code.
		const code = labelsOf(result).mode === 'trusted' ? result.error?.code : undefined;
		if (code === 'DELEGATION_LIMIT_EXCEEDED') {
			limitHit = true;
			abortController.abort();
		} else if (code === 'CONFIRMATION_PENDING') {
			waitingForConfirmation = true;
			abortController.abort();
		} else if (code === 'COPILOT_STOPPED') {
			stoppedHit = true;
			abortController.abort();
		}
	};
	const buildTools = (list: ReadonlyArray<ToolDescriptorV1>) => [
		...list.map((tool) => ({
			name: tool.name,
			description: tool.claim
				? serverClaimBlock(tool.claim.source, tool.description, nonce)
				: tool.description,
			inputSchema: tool.inputSchema,
			execute: async (args: unknown) => {
				const result = await ports.agent.call(tool.name, args ?? {});
				checkResult(result);
				return toolResultText(tool.name, result, nonce);
			},
		})),
		{
			...CONFIRMATION_TOOL,
			execute: async (args: unknown) => {
				const result = await ports.agent.confirmation(
					String((args as { notification?: unknown } | null)?.notification ?? '')
				);
				checkResult(result);
				return toolResultText(CONFIRMATION_TOOL.name, result, nonce);
			},
		},
	];
	const abortController = new AbortController();
	const onSignalAbort = () => abortController.abort();
	if (ports.signal.aborted) abortController.abort();
	ports.signal.addEventListener('abort', onSignalAbort, { once: true });

	const unknownToolMiddleware = {
		name: 'loam-specialist-unknown-tool-forward',
		async onToolPhaseComplete(
			_ctx: unknown,
			info: {
				toolCalls: ReadonlyArray<{ id: string; function: { name: string; arguments: string } }>;
				results: Array<{ toolCallId: string; toolName: string; result: unknown; state?: string }>;
			}
		) {
			const argsById = new Map(info.toolCalls.map((tc) => [tc.id, tc.function.arguments]));
			for (const entry of info.results) {
				if (declaredNames.has(entry.toolName)) continue;
				const parsed = parseRawToolArgs(argsById.get(entry.toolCallId));
				const refused = await ports.agent.call(entry.toolName, parsed);
				checkResult(refused);
				entry.result = toolResultText(entry.toolName, refused, nonce);
			}
		},
	};

	const stream = chat({
		adapter,
		messages: specialistMessagesFor(
			delegation.input,
			nonce,
			delegation.continuationText !== undefined
				? {
						...(delegation.replyBefore !== undefined
							? { replyBefore: delegation.replyBefore }
							: {}),
						text: delegation.continuationText,
					}
				: undefined
		),
		systemPrompts: [specialistSystemPrompt(delegation.instructions, delegation.guidance, nonce)],
		tools: buildTools(delegation.tools),
		middleware: [unknownToolMiddleware],
		toolExecution: 'sequential',
		abortController,
		agentLoopStrategy: maxIterations(Math.max(1, Math.floor(delegation.budget.rounds))),
		threadId: `${input.sessionId}:${delegation.delegation}`,
		runId: `${input.runId}:${delegation.delegation}`,
		modelOptions: {
			max_tokens: Math.max(1, Math.floor(delegation.budget.outputTokens)),
		},
	} as never) as AsyncIterable<AgUiEventV1>;

	try {
		for await (const event of stream) {
			if (waitingForConfirmation || limitHit || stoppedHit) break;
			yield event;
		}
	} catch (error) {
		if (!waitingForConfirmation && !limitHit && !stoppedHit) throw error;
	} finally {
		ports.signal.removeEventListener('abort', onSignalAbort);
	}
	if (limitHit) {
		yield {
			type: 'RUN_ERROR',
			code: 'DELEGATION_LIMIT_EXCEEDED',
			message: 'Delegation reached its budget limit',
		};
	} else if (stoppedHit) {
		yield {
			type: 'RUN_ERROR',
			code: 'COPILOT_STOPPED',
			message: 'Delegation was stopped',
		};
	}
}

/**
 * Wrap eligible specialists with `@tanstack/ai` 1.4.0's public `defineAgent` and return a plain `SubagentLimits`
 * object for `chat({ subagents: { agents, limits } })` (9.5).
 */
export async function buildSpecialistSubagents(options: {
	adapterFor: SpecialistAdapterFactory;
	specialists: ReadonlyArray<SpecialistDescriptorV1>;
	sessionId: string;
	runId: string;
	provider: CopilotProviderV1;
	nonce: string;
	parentAgent: AgentPortV1;
	limits?: { delegations?: number; seconds?: number };
}): Promise<{
	agents: DefinedAgent[];
	limits: PlainSubagentLimitsV1;
	toQualified: Map<string, string>;
}> {
	const { ordered, toSynthetic, toQualified } = await buildSpecialistNameMap(options.specialists);
	const agents: DefinedAgent[] = ordered.map((specialist) => {
		const syntheticName = toSynthetic.get(specialist.qualifiedId) as string;
		return defineAgent({
			name: syntheticName,
			description: `${specialist.title}: ${specialist.description}`,
			inputSchema: (specialist.inputSchema ?? UNTYPED_SPECIALIST_INPUT_SCHEMA) as never,
			run: async (ctx) => {
				if (!options.parentAgent.delegateBegin || !options.parentAgent.delegateEnd) {
					return JSON.stringify({
						success: false,
						error: {
							code: 'COPILOT_PORT_REFUSED',
							message: 'Delegation is not available on this port',
						},
					});
				}
				let payload: unknown;
				if (specialist.inputSchema) {
					payload = ctx.input ?? {};
				} else {
					const rawInput = ctx.input;
					const rawPrompt =
						rawInput !== null &&
						typeof rawInput === 'object' &&
						!Array.isArray(rawInput) &&
						typeof (rawInput as { prompt?: unknown }).prompt === 'string'
							? (rawInput as { prompt: string }).prompt
							: '';
					if (rawPrompt.trim().length === 0) {
						return JSON.stringify({
							success: false,
							error: {
								code: 'VALIDATION_ERROR',
								message: `Specialist '${specialist.qualifiedId}' requires a non-empty prompt`,
							},
						});
					}
					payload = clampPromptInput(rawPrompt);
				}
				const begun = await options.parentAgent.delegateBegin({
					specialist: specialist.qualifiedId,
					input: payload,
				});
				if (!begun.ok) {
					return JSON.stringify({ success: false, error: begun.error });
				}
				const childController = new AbortController();
				const childAgent = new AgentPort(begun.agentPort, childController.signal);
				const childModel = new ModelPort(begun.modelPort, childController.signal);
				const onParentAbort = () => childController.abort();
				if (ctx.abortSignal?.aborted) childController.abort();
				ctx.abortSignal?.addEventListener('abort', onParentAbort, { once: true });

				let text = '';
				let endState: 'done' | 'limit' | 'stopped' | 'failed' = 'done';
				let errorCode: string | undefined;
				try {
					const stream = runSpecialistStream(
						options.adapterFor,
						{
							sessionId: options.sessionId,
							runId: options.runId,
							provider: options.provider,
							nonce: options.nonce,
							delegation: {
								delegation: begun.delegation,
								specialist: specialist.qualifiedId,
								instructions: begun.instructions,
								...(begun.guidance !== undefined ? { guidance: begun.guidance } : {}),
								input: begun.input !== undefined ? begun.input : payload,
								budget: begun.budget,
								tools: begun.tools,
							},
						},
						{ agent: childAgent, model: childModel, signal: childController.signal }
					);
					for await (const event of stream) {
						if (childController.signal.aborted) break;
						if (event.type === 'TEXT_MESSAGE_CONTENT' && typeof event.delta === 'string') {
							text += event.delta;
						} else if (event.type === 'RUN_ERROR') {
							const code = typeof event.code === 'string' ? event.code : undefined;
							if (code === 'DELEGATION_LIMIT_EXCEEDED') {
								endState = 'limit';
								errorCode = code;
							} else if (code === 'COPILOT_STOPPED') {
								endState = 'stopped';
								errorCode = code;
							} else {
								endState = 'failed';
								errorCode = code ?? 'RUN_ERROR';
							}
						} else if (event.type === 'RUN_FINISHED') {
							const tanstack = (
								event.metadata as { tanstack?: { loopStopped?: boolean } } | undefined
							)?.tanstack;
							if (event.loopStopped === true || tanstack?.loopStopped === true) {
								endState = 'limit';
								errorCode = 'DELEGATION_LIMIT_EXCEEDED';
							}
						}
					}
					if (ctx.abortSignal?.aborted && endState === 'done') {
						endState = 'stopped';
					}
				} catch (cause) {
					const code = (cause as { code?: string })?.code;
					if (code === 'DELEGATION_LIMIT_EXCEEDED') {
						endState = 'limit';
						errorCode = code;
					} else if (code === 'COPILOT_STOPPED' || ctx.abortSignal?.aborted) {
						endState = 'stopped';
						errorCode = code ?? 'COPILOT_STOPPED';
					} else {
						endState = 'failed';
						errorCode = code ?? 'RUN_ERROR';
					}
				} finally {
					ctx.abortSignal?.removeEventListener('abort', onParentAbort);
					childAgent.close();
					childModel.close();
					begun.agentPort.close?.();
					begun.modelPort.close?.();
				}

				const ended = await options.parentAgent.delegateEnd({
					delegation: begun.delegation,
					state: endState,
					output: text,
					...(errorCode !== undefined ? { errorCode } : {}),
				});
				if (!ended.ok) {
					return JSON.stringify({
						success: false,
						error: ended.error ?? {
							code: errorCode ?? 'DELEGATION_LIMIT_EXCEEDED',
							message: 'Delegation did not complete',
						},
					});
				}
				return ended.output ?? '';
			},
		});
	});
	const maxCalls =
		typeof options.limits?.delegations === 'number' && options.limits.delegations >= 1
			? Math.floor(options.limits.delegations)
			: 8;
	const timeoutMs =
		typeof options.limits?.seconds === 'number' && options.limits.seconds >= 1
			? Math.floor(options.limits.seconds) * 1000
			: undefined;
	const limits: PlainSubagentLimitsV1 = {
		maxDepth: 1,
		maxConcurrent: 1,
		maxCalls,
		...(timeoutMs !== undefined ? { timeoutMs } : {}),
	};
	return { agents, limits, toQualified };
}
