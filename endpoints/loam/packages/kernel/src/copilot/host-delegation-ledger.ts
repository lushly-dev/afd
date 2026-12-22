/**
 * @fileoverview Host-authoritative specialist tool definitions, SSE assistant-turn observer,
 * `toolResultText` mirror, and multi-turn child exchange ledger verification (phase 5 specification, 9.5, T39).
 * Prevents a compromised runtime worker from spoofing tool descriptions/schemas or forging multi-turn
 * assistant/tool-result transcripts on `childModelPort`.
 */

import {
	type ObservedMessage,
	type ObservedReasoning,
	ResponsesObserver,
} from './responses-stream.js';
import type { CopilotProviderKindV1, ToolDescriptorV1 } from './types.js';

/** Host-owned `confirmation-get` tool descriptor matching `@lushly-dev/loam-copilot`. */
export const HOST_CONFIRMATION_TOOL: Readonly<ToolDescriptorV1> = Object.freeze({
	name: 'confirmation-get',
	description:
		'Read how a confirmation this conversation raised ended, and the result of the call the shell ran once the person confirmed it',
	inputSchema: {
		type: 'object',
		properties: { notification: { type: 'string', minLength: 1, maxLength: 64 } },
		required: ['notification'],
		additionalProperties: false,
	},
});

export interface ObservedToolCall {
	id: string;
	/** The Responses API's own id for the call's item, apart from the call's. */
	itemId?: string;
	name: string;
	rawArgs: string;
	parsedArgs: unknown;
}

export interface ObservedRound {
	text: string;
	toolCalls: ObservedToolCall[];
	/** The reasoning a Responses round returned, which its next request passes back. */
	reasoning?: ObservedReasoning[];
	/** The messages a Responses round returned, by the provider's own ids. */
	messages?: ObservedMessage[];
}

export interface ObservedToolResult {
	name: string;
	canonicalInput: string;
	resultText: string;
}

/** Deterministic sorted-key JSON serialization for matching tool call arguments against observed results. */
export function canonicalJson(value: unknown): string {
	if (value === null || value === undefined) return 'null';
	if (typeof value !== 'object') return JSON.stringify(value);
	if (Array.isArray(value)) {
		return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
	}
	const rec = value as Record<string, unknown>;
	const keys = Object.keys(rec)
		.filter((k) => rec[k] !== undefined)
		.sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(',')}}`;
}

/** Host-observed exchange ledger for one active child delegation port pair. */
export interface ChildExchangeLedger {
	readonly completedRounds: ObservedRound[];
	readonly observedToolResults: ObservedToolResult[];
}

export const createChildExchangeLedger = (): ChildExchangeLedger => ({
	completedRounds: [],
	observedToolResults: [],
});

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === 'object' && !Array.isArray(value);

const sanitizeSource = (name: string): string =>
	/^[A-Za-z0-9_.:/-]{1,80}$/.test(name) ? name : 'unknown';

const cleanNonce = (text: string, nonce: string): string =>
	text.replace(new RegExp(nonce, 'gi'), '[removed]');

const contentBlock = (from: string, text: string, nonce: string): string =>
	`<loam-content source="${sanitizeSource(from)}" id="${nonce}">\n${cleanNonce(text, nonce)}\n</loam-content id="${nonce}">`;

export const hostServerClaimBlock = (from: string, text: string, nonce: string): string =>
	`<loam-server-claim source="${sanitizeSource(from)}" id="${nonce}">\n${cleanNonce(text, nonce)}\n</loam-server-claim id="${nonce}">`;

const isContentPart = (value: unknown): value is Record<string, unknown> =>
	isPlainRecord(value) && value.trust === 'content';

/**
 * Host-side mirror of `@lushly-dev/loam-copilot`'s `toolResultText` (5.1, 5.2, 9.5):
 * computes the exact serialized string the runtime worker must send back as a `tool_result` / `tool` message
 * for a host-observed `childAgentPort` reply.
 */
export function hostToolResultText(
	command: string,
	result: unknown,
	nonce: string,
	given?: string
): string {
	const rec = isPlainRecord(result) ? result : {};
	const rawLabels = isPlainRecord(rec['dev.loam/labels']) ? rec['dev.loam/labels'] : undefined;
	const mode =
		rawLabels?.mode === 'whole' || rawLabels?.mode === 'per-part'
			? rawLabels.mode
			: ('trusted' as const);
	const from = given ?? (typeof rawLabels?.source === 'string' ? rawLabels.source : 'shell');
	const success = rec.success === true;

	if (mode === 'whole') {
		const head = JSON.stringify({ success, content: '[content block 1]' });
		return [
			`<loam-result command="${sanitizeSource(command)}" id="${nonce}">\n${head}\n</loam-result id="${nonce}">`,
			contentBlock(
				from,
				JSON.stringify({
					...(rec.data !== undefined ? { data: rec.data } : {}),
					...(rec.error ? { error: rec.error } : {}),
				}),
				nonce
			),
		].join('\n');
	}

	const blocks: string[] = [];
	let nodes = 0;
	let overflow = false;
	const walk = (value: unknown, depth: number): unknown => {
		nodes += 1;
		if (depth > 32 || nodes > 10_000) {
			overflow = true;
			return '[content past the bounds]';
		}
		if (isContentPart(value)) {
			blocks.push(contentBlock(from, JSON.stringify(value), nonce));
			return `[content block ${blocks.length}]`;
		}
		if (Array.isArray(value)) return value.map((item) => walk(item, depth + 1));
		if (value !== null && typeof value === 'object') {
			const out: Record<string, unknown> = {};
			for (const [key, item] of Object.entries(value)) out[key] = walk(item, depth + 1);
			return out;
		}
		return value;
	};
	const shown = walk(
		{
			success,
			...(rec.data !== undefined ? { data: rec.data } : {}),
			...(rec.error ? { error: rec.error } : {}),
		},
		0
	);
	if (overflow) return contentBlock(from, JSON.stringify(rec), nonce);
	const json = cleanNonce(JSON.stringify(shown), nonce);
	const body =
		mode === 'per-part'
			? hostServerClaimBlock(from, json, nonce)
			: `<loam-result command="${sanitizeSource(command)}" id="${nonce}">\n${json}\n</loam-result id="${nonce}">`;
	return [body, ...blocks].join('\n');
}

/**
 * Construct the host-authoritative `tools` array for a child specialist model request directly from the
 * admitted capability's tool descriptors (+ `confirmation-get`), overwriting any worker-supplied definitions.
 */
export function buildHostSpecialistTools(
	kind: CopilotProviderKindV1,
	tools: ReadonlyArray<ToolDescriptorV1>,
	nonce: string
): Record<string, unknown>[] {
	const all: ReadonlyArray<ToolDescriptorV1> = [...tools, HOST_CONFIRMATION_TOOL];
	const isAnthropic = kind === 'anthropic' || kind === 'test';
	if (isAnthropic) {
		return all.map((tool) => ({
			name: tool.name,
			type: 'custom',
			description: tool.claim
				? hostServerClaimBlock(tool.claim.source, tool.description, nonce)
				: tool.description,
			input_schema: structuredClone(tool.inputSchema),
			cache_control: null,
		}));
	}
	if (kind === 'openai') {
		return all.map((tool) => ({
			type: 'function',
			name: tool.name,
			description: tool.claim
				? hostServerClaimBlock(tool.claim.source, tool.description, nonce)
				: tool.description,
			parameters: structuredClone(tool.inputSchema),
			strict: false,
		}));
	}
	return all.map((tool) => ({
		type: 'function',
		function: {
			name: tool.name,
			description: tool.claim
				? hostServerClaimBlock(tool.claim.source, tool.description, nonce)
				: tool.description,
			parameters: structuredClone(tool.inputSchema),
			strict: false,
		},
	}));
}

/** Validate `tool_choice` (if supplied) only references host-admitted specialist tools. */
export function checkSpecialistToolChoice(
	toolChoice: unknown,
	isAnthropic: boolean,
	tools: ReadonlyArray<ToolDescriptorV1>
): { ok: true } | { ok: false; reason: string } {
	if (toolChoice === undefined) return { ok: true };
	const allowed = new Set<string>([...tools.map((tool) => tool.name), HOST_CONFIRMATION_TOOL.name]);
	if (typeof toolChoice === 'string') {
		return toolChoice === 'auto' || toolChoice === 'none' || toolChoice === 'required'
			? { ok: true }
			: { ok: false, reason: 'Disallowed tool_choice value in specialist request' };
	}
	if (!isPlainRecord(toolChoice)) {
		return { ok: false, reason: 'Malformed tool_choice in specialist request' };
	}
	if (isAnthropic) {
		if (toolChoice.type === 'tool') {
			return typeof toolChoice.name === 'string' && allowed.has(toolChoice.name)
				? { ok: true }
				: { ok: false, reason: 'Specialist tool_choice references an unadmitted tool' };
		}
		return { ok: true };
	}
	if (toolChoice.type === 'function') {
		// Chat Completions names the tool in `function`, the Responses API beside `type`.
		const name = isPlainRecord(toolChoice.function) ? toolChoice.function.name : toolChoice.name;
		return typeof name === 'string' && allowed.has(name)
			? { ok: true }
			: { ok: false, reason: 'Specialist tool_choice references an unadmitted tool' };
	}
	return { ok: true };
}

function safeParseJsonObject(raw: string, fallback: unknown = {}): unknown {
	if (raw.trim().length === 0) return fallback;
	try {
		return JSON.parse(raw);
	} catch {
		return fallback;
	}
}

export function tryParseJsonStrict(raw: string): { ok: true; value: unknown } | { ok: false } {
	try {
		return { ok: true, value: JSON.parse(raw) };
	} catch {
		return { ok: false };
	}
}

/**
 * Observes the assistant text and tool_use / tool_calls blocks emitted on a `childModelPort` SSE stream
 * so the trusted host records exactly what the provider returned.
 */
export class AssistantStreamObserver {
	#pending = '';
	readonly #decoder = new TextDecoder();
	readonly #anthropicBlocks = new Map<
		number,
		| { type: 'text'; text: string }
		| { type: 'tool_use'; id: string; name: string; rawArgs: string; initialInput: unknown }
	>();
	#openAiText = '';
	readonly #openAiTools = new Map<number, { id: string; name: string; rawArgs: string }>();
	#latestOpenAiTool?: { index: number; id: string; name: string };
	readonly #responses = new ResponsesObserver();

	constructor(readonly kind: CopilotProviderKindV1) {}

	read(chunk: Uint8Array): void {
		const text = this.#pending + this.#decoder.decode(chunk, { stream: true });
		const lines = text.split('\n');
		this.#pending = lines.pop() ?? '';
		for (const line of lines) this.#processLine(line);
	}

	finish(): ObservedRound {
		if (this.#pending.length > 0) {
			this.#processLine(this.#pending);
			this.#pending = '';
		}
		if (this.kind === 'anthropic' || this.kind === 'test') {
			const indices = [...this.#anthropicBlocks.keys()].sort((a, b) => a - b);
			let text = '';
			const toolCalls: ObservedToolCall[] = [];
			for (const idx of indices) {
				const block = this.#anthropicBlocks.get(idx);
				if (!block) continue;
				if (block.type === 'text') {
					text += block.text;
				} else {
					toolCalls.push({
						id: block.id,
						name: block.name,
						rawArgs: block.rawArgs,
						parsedArgs: safeParseJsonObject(block.rawArgs, block.initialInput ?? {}),
					});
				}
			}
			return { text, toolCalls };
		}
		if (this.kind === 'openai') {
			return {
				text: this.#responses.text,
				toolCalls: this.#responses.calls.map(({ callId, itemId, name, rawArgs }) => ({
					id: callId,
					...(itemId !== undefined ? { itemId } : {}),
					name,
					rawArgs,
					parsedArgs: safeParseJsonObject(rawArgs, {}),
				})),
				reasoning: this.#responses.reasoning,
				messages: this.#responses.messages,
			};
		}
		const indices = [...this.#openAiTools.keys()].sort((a, b) => a - b);
		const toolCalls: ObservedToolCall[] = [];
		for (const idx of indices) {
			const tc = this.#openAiTools.get(idx);
			if (!tc?.id || !tc.name) continue;
			toolCalls.push({
				id: tc.id,
				name: tc.name,
				rawArgs: tc.rawArgs,
				parsedArgs: safeParseJsonObject(tc.rawArgs, {}),
			});
		}
		return { text: this.#openAiText, toolCalls };
	}

	#processLine(line: string): void {
		if (!line.startsWith('data:')) return;
		const json = line.slice(5).trim();
		if (!json.startsWith('{')) return;
		let data: Record<string, unknown>;
		try {
			data = JSON.parse(json) as Record<string, unknown>;
		} catch {
			return;
		}
		if (this.kind === 'anthropic' || this.kind === 'test') {
			const index = typeof data.index === 'number' ? data.index : undefined;
			if (data.type === 'content_block_start' && index !== undefined) {
				const block = isPlainRecord(data.content_block) ? data.content_block : undefined;
				if (block?.type === 'text') {
					this.#anthropicBlocks.set(index, {
						type: 'text',
						text: typeof block.text === 'string' ? block.text : '',
					});
				} else if (
					block?.type === 'tool_use' &&
					typeof block.id === 'string' &&
					typeof block.name === 'string'
				) {
					this.#anthropicBlocks.set(index, {
						type: 'tool_use',
						id: block.id,
						name: block.name,
						rawArgs: '',
						initialInput: isPlainRecord(block.input) ? block.input : {},
					});
				}
			} else if (data.type === 'content_block_delta' && index !== undefined) {
				const delta = isPlainRecord(data.delta) ? data.delta : undefined;
				const existing = this.#anthropicBlocks.get(index);
				if (!delta || !existing) return;
				if (
					delta.type === 'text_delta' &&
					typeof delta.text === 'string' &&
					existing.type === 'text'
				) {
					existing.text += delta.text;
				} else if (
					delta.type === 'input_json_delta' &&
					typeof delta.partial_json === 'string' &&
					existing.type === 'tool_use'
				) {
					existing.rawArgs += delta.partial_json;
				}
			}
			return;
		}
		if (this.kind === 'openai') {
			this.#responses.event(data);
			return;
		}
		const choices = Array.isArray(data.choices) ? data.choices : [];
		const first = isPlainRecord(choices[0]) ? choices[0] : undefined;
		const delta = first && isPlainRecord(first.delta) ? first.delta : undefined;
		if (!delta) return;
		if (typeof delta.content === 'string') {
			this.#openAiText += delta.content;
		}
		if (Array.isArray(delta.tool_calls)) {
			for (const rawTc of delta.tool_calls) {
				if (!isPlainRecord(rawTc)) continue;
				const fn = isPlainRecord(rawTc.function) ? rawTc.function : undefined;
				const deltaId = typeof rawTc.id === 'string' ? rawTc.id : '';
				const deltaName = typeof fn?.name === 'string' ? fn.name : '';
				const startsNext =
					this.#latestOpenAiTool !== undefined &&
					((deltaId.length > 0 &&
						this.#latestOpenAiTool.id.length > 0 &&
						deltaId !== this.#latestOpenAiTool.id) ||
						(deltaName.length > 0 &&
							this.#latestOpenAiTool.name.length > 0 &&
							deltaName !== this.#latestOpenAiTool.name));
				let index =
					typeof rawTc.index === 'number'
						? rawTc.index
						: this.#latestOpenAiTool === undefined
							? 0
							: startsNext
								? this.#latestOpenAiTool.index + 1
								: this.#latestOpenAiTool.index;
				if (typeof rawTc.index !== 'number' && startsNext) {
					while (this.#openAiTools.has(index)) index += 1;
				}
				let tc = this.#openAiTools.get(index);
				if (!tc) {
					tc = { id: '', name: '', rawArgs: '' };
					this.#openAiTools.set(index, tc);
				}
				if (deltaId) tc.id = deltaId;
				if (deltaName) tc.name = deltaName;
				if (typeof fn?.arguments === 'string') tc.rawArgs += fn.arguments;
				this.#latestOpenAiTool = { index, id: tc.id, name: tc.name };
			}
		}
	}
}

export function deepEqualJson(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a !== typeof b || a === null || b === null) return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
		return a.every((item, idx) => deepEqualJson(item, b[idx]));
	}
	if (typeof a === 'object') {
		const recA = a as Record<string, unknown>;
		const recB = b as Record<string, unknown>;
		const keysA = Object.keys(recA).filter((k) => recA[k] !== undefined);
		const keysB = Object.keys(recB).filter((k) => recB[k] !== undefined);
		if (keysA.length !== keysB.length) return false;
		return keysA.every((key) => Object.hasOwn(recB, key) && deepEqualJson(recA[key], recB[key]));
	}
	return false;
}

function extractToolResultText(content: unknown): string | undefined {
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return undefined;
	let out = '';
	for (const part of content) {
		if (!isPlainRecord(part) || part.type !== 'text' || typeof part.text !== 'string') {
			return undefined;
		}
		out += part.text;
	}
	return out;
}

function looksLikeToolExchange(msg: Record<string, unknown>, isAnthropic: boolean): boolean {
	if (isAnthropic) {
		if (msg.role === 'assistant' && Array.isArray(msg.content)) {
			return msg.content.some((part) => isPlainRecord(part) && part.type === 'tool_use');
		}
		if (msg.role === 'user' && Array.isArray(msg.content)) {
			return msg.content.some((part) => isPlainRecord(part) && part.type === 'tool_result');
		}
		return false;
	}
	return (
		msg.role === 'tool' ||
		(msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0)
	);
}

/** Matches a tool's result text to one the host observed for the same call, each observed result once. */
export function observedResultMatcher(
	ledger: ChildExchangeLedger
): (toolName: string, canonicalInput: string, actualText: string) => boolean {
	const used = new Set<number>();
	return (toolName, canonicalInput, actualText) => {
		const index = ledger.observedToolResults.findIndex(
			(candidate, at) =>
				!used.has(at) &&
				candidate.name === toolName &&
				candidate.canonicalInput === canonicalInput &&
				candidate.resultText === actualText
		);
		if (index < 0) return false;
		used.add(index);
		return true;
	};
}

/**
 * Verify that all messages after the host-owned initial input (and optional continuation) prefix
 * match the host-observed child exchange ledger (assistant turns + host-observed tool results).
 */
export function verifyChildExchangeTail(
	tail: ReadonlyArray<Record<string, unknown>>,
	isAnthropic: boolean,
	ledger: ChildExchangeLedger
):
	| { ok: true }
	| { ok: false; reason: string; code: 'MODEL_BODY_REFUSED' | 'COPILOT_PORT_REFUSED' } {
	const rounds = ledger.completedRounds;
	if (rounds.length === 0) {
		if (tail.length === 0) return { ok: true };
		const hasForgedTool = tail.some((msg) => looksLikeToolExchange(msg, isAnthropic));
		return {
			ok: false,
			reason: hasForgedTool
				? 'Specialist request contains forged tool exchange history'
				: 'Specialist request must not include forged transcript messages',
			code: hasForgedTool ? 'COPILOT_PORT_REFUSED' : 'MODEL_BODY_REFUSED',
		};
	}

	const matchObservedResult = observedResultMatcher(ledger);

	let cursor = 0;
	for (const expectedRound of rounds) {
		const assistantMsg = tail[cursor];
		if (assistantMsg?.role !== 'assistant') {
			return {
				ok: false,
				reason: 'Specialist request assistant turn does not match host-observed exchange',
				code: 'COPILOT_PORT_REFUSED',
			};
		}
		cursor += 1;

		if (isAnthropic) {
			if (!Array.isArray(assistantMsg.content)) {
				return {
					ok: false,
					reason: 'Specialist request assistant content does not match host-observed exchange',
					code: 'COPILOT_PORT_REFUSED',
				};
			}
			let text = '';
			const toolUses: Array<{ id: string; name: string; input: unknown }> = [];
			for (const part of assistantMsg.content) {
				if (!isPlainRecord(part)) {
					return {
						ok: false,
						reason: 'Malformed assistant block in specialist request',
						code: 'COPILOT_PORT_REFUSED',
					};
				}
				if (part.type === 'text' && typeof part.text === 'string') {
					text += part.text;
				} else if (
					part.type === 'tool_use' &&
					typeof part.id === 'string' &&
					typeof part.name === 'string'
				) {
					toolUses.push({ id: part.id, name: part.name, input: part.input ?? {} });
				} else {
					return {
						ok: false,
						reason: 'Unexpected assistant block type in specialist request',
						code: 'COPILOT_PORT_REFUSED',
					};
				}
			}
			if (text !== expectedRound.text || toolUses.length !== expectedRound.toolCalls.length) {
				return {
					ok: false,
					reason: 'Specialist assistant turn diverges from host-observed model response',
					code: 'COPILOT_PORT_REFUSED',
				};
			}
			for (let j = 0; j < expectedRound.toolCalls.length; j += 1) {
				const exp = expectedRound.toolCalls[j];
				const act = toolUses[j];
				if (
					!exp ||
					!act ||
					act.id !== exp.id ||
					act.name !== exp.name ||
					!deepEqualJson(act.input, exp.parsedArgs)
				) {
					return {
						ok: false,
						reason: 'Specialist tool_use block does not match host-observed model response',
						code: 'COPILOT_PORT_REFUSED',
					};
				}
			}
			// Collect corresponding `tool_result` blocks across one (merged) or more consecutive `user` messages.
			const collected: Array<{ toolUseId: string; content: string }> = [];
			while (collected.length < expectedRound.toolCalls.length) {
				const userMsg = tail[cursor];
				if (
					userMsg?.role !== 'user' ||
					!Array.isArray(userMsg.content) ||
					userMsg.content.length === 0
				) {
					return {
						ok: false,
						reason: 'Specialist tool_result turn is missing or malformed',
						code: 'COPILOT_PORT_REFUSED',
					};
				}
				for (const part of userMsg.content) {
					if (
						!isPlainRecord(part) ||
						part.type !== 'tool_result' ||
						typeof part.tool_use_id !== 'string'
					) {
						return {
							ok: false,
							reason: 'Specialist request must not inject non-tool_result user content',
							code: 'COPILOT_PORT_REFUSED',
						};
					}
					const textContent = extractToolResultText(part.content);
					if (textContent === undefined) {
						return {
							ok: false,
							reason: 'Specialist tool_result content must be text',
							code: 'COPILOT_PORT_REFUSED',
						};
					}
					collected.push({ toolUseId: part.tool_use_id, content: textContent });
				}
				cursor += 1;
			}
			if (collected.length !== expectedRound.toolCalls.length) {
				return {
					ok: false,
					reason: 'Specialist tool_result count does not match host-observed tool calls',
					code: 'COPILOT_PORT_REFUSED',
				};
			}
			for (let j = 0; j < expectedRound.toolCalls.length; j += 1) {
				const exp = expectedRound.toolCalls[j];
				const res = collected[j];
				if (
					!exp ||
					!res ||
					res.toolUseId !== exp.id ||
					!matchObservedResult(exp.name, canonicalJson(exp.parsedArgs ?? {}), res.content)
				) {
					return {
						ok: false,
						reason: 'Specialist tool_result does not match host-observed tool output',
						code: 'COPILOT_PORT_REFUSED',
					};
				}
			}
		} else {
			const assistantText =
				assistantMsg.content === null || assistantMsg.content === undefined
					? ''
					: typeof assistantMsg.content === 'string'
						? assistantMsg.content
						: undefined;
			const toolCalls = Array.isArray(assistantMsg.tool_calls) ? assistantMsg.tool_calls : [];
			if (
				assistantText !== expectedRound.text ||
				toolCalls.length !== expectedRound.toolCalls.length
			) {
				return {
					ok: false,
					reason: 'Specialist assistant turn diverges from host-observed model response',
					code: 'COPILOT_PORT_REFUSED',
				};
			}
			for (let j = 0; j < expectedRound.toolCalls.length; j += 1) {
				const exp = expectedRound.toolCalls[j];
				const rawTc = toolCalls[j];
				const fn =
					isPlainRecord(rawTc) && isPlainRecord(rawTc.function) ? rawTc.function : undefined;
				const tcId = isPlainRecord(rawTc) && typeof rawTc.id === 'string' ? rawTc.id : '';
				const tcName = typeof fn?.name === 'string' ? fn.name : '';
				const tcArgs = typeof fn?.arguments === 'string' ? fn.arguments : undefined;
				const parsedTc = tcArgs !== undefined ? tryParseJsonStrict(tcArgs) : undefined;
				const argsMatch =
					tcArgs !== undefined &&
					(tcArgs === exp?.rawArgs ||
						(parsedTc?.ok === true && deepEqualJson(parsedTc.value, exp?.parsedArgs)));
				if (
					!exp ||
					(tcId !== exp.id && tcId !== exp.id.slice(0, 40)) ||
					tcName !== exp.name ||
					!argsMatch
				) {
					return {
						ok: false,
						reason: 'Specialist tool_calls block does not match host-observed model response',
						code: 'COPILOT_PORT_REFUSED',
					};
				}
			}
			for (let j = 0; j < expectedRound.toolCalls.length; j += 1) {
				const exp = expectedRound.toolCalls[j];
				const toolMsg = tail[cursor];
				cursor += 1;
				const callId =
					toolMsg && typeof toolMsg.tool_call_id === 'string' ? toolMsg.tool_call_id : '';
				const content =
					toolMsg && typeof toolMsg.content === 'string' ? toolMsg.content : undefined;
				if (
					!exp ||
					!toolMsg ||
					toolMsg.role !== 'tool' ||
					(callId !== exp.id && callId !== exp.id.slice(0, 40)) ||
					content === undefined ||
					!matchObservedResult(exp.name, canonicalJson(exp.parsedArgs ?? {}), content)
				) {
					return {
						ok: false,
						reason: 'Specialist tool message does not match host-observed tool output',
						code: 'COPILOT_PORT_REFUSED',
					};
				}
			}
		}
	}

	if (cursor !== tail.length) {
		return {
			ok: false,
			reason: 'Specialist request includes unexpected trailing messages',
			code: 'COPILOT_PORT_REFUSED',
		};
	}

	return { ok: true };
}
