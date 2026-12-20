/**
 * @fileoverview The model route's body allow-list (phase 5 specification, 4.2 and 10.2.3): what `api/copilot/model`
 * forwards to a provider, key for key as the desktop's `models.rs` (`checked_body`) holds it, so a runtime frame can
 * reach no provider-side tool, file, image or server-side feature through the hosted server's key. A body is checked
 * whole or refused whole (`MODEL_BODY_REFUSED`), and nothing of a refused body is kept or echoed.
 */

/** The kinds the route forwards: `test` runs in the page and never reaches the server. */
export type ModelKind = 'anthropic' | 'openai' | 'openai-compatible';

/** `models.rs`' `OUTPUT_TOKENS_MAX`: the most `max_tokens` a body may ask for. */
export const OUTPUT_TOKENS_MAX = 131_072;

/** The hosted turn's output budget (`TURN_LIMITS.outputTokens`): `max_tokens` is capped at it after the check. */
export const HOSTED_OUTPUT_TOKENS = 16_384;

type Json = Record<string, unknown>;

/** Thrown inside the check; caught once at its top, so a refusal names nothing of the body. */
const REFUSED = Symbol('refused');
function refuse(): never {
	throw REFUSED;
}

function object(value: unknown): Json {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) refuse();
	return value as Json;
}

function only(map: Json, allowed: readonly string[]): void {
	for (const key of Object.keys(map)) if (!allowed.includes(key)) refuse();
}

function string(value: unknown): void {
	if (typeof value !== 'string') refuse();
}

function optional(map: Json, key: string, check: (value: unknown) => void): void {
	if (Object.hasOwn(map, key)) check(map[key]);
}

function number(value: unknown): void {
	if (typeof value !== 'number' || !Number.isFinite(value)) refuse();
}

function boolean(value: unknown): void {
	if (typeof value !== 'boolean') refuse();
}

function strings(value: unknown): void {
	if (
		!Array.isArray(value) ||
		value.length > 16 ||
		!value.every((item) => typeof item === 'string')
	)
		refuse();
}

function cacheControl(value: unknown): void {
	const map = object(value);
	only(map, ['type']);
	if (map.type !== 'ephemeral') refuse();
}

function array(value: unknown, max: number): unknown[] {
	if (!Array.isArray(value) || value.length > max) refuse();
	return value;
}

function required(map: Json, key: string): unknown {
	if (!Object.hasOwn(map, key)) refuse();
	return map[key];
}

/** `max_tokens`: a whole number from 1 to `OUTPUT_TOKENS_MAX`, present. */
function maxTokens(map: Json): void {
	const tokens = map.max_tokens;
	if (
		typeof tokens !== 'number' ||
		!Number.isSafeInteger(tokens) ||
		tokens < 1 ||
		tokens > OUTPUT_TOKENS_MAX
	)
		refuse();
}

function anthropicText(block: Json): void {
	only(block, ['type', 'text', 'cache_control']);
	string(block.text);
	optional(block, 'cache_control', cacheControl);
}

/**
 * Text, a tool's use, or its result, and in an assistant's message the thinking the model returned, passed back as it
 * came: a model that thinks before a tool call refuses the next turn without it. No image, document, file,
 * server-tool or MCP block.
 */
function anthropicBlock(value: unknown, assistant: boolean): void {
	const block = object(value);
	switch (block.type) {
		case 'text':
			anthropicText(block);
			return;
		case 'thinking':
			if (!assistant) refuse();
			only(block, ['type', 'thinking', 'signature']);
			string(block.thinking);
			string(block.signature);
			return;
		case 'redacted_thinking':
			if (!assistant) refuse();
			only(block, ['type', 'data']);
			string(block.data);
			return;
		case 'tool_use':
			only(block, ['type', 'id', 'name', 'input', 'cache_control']);
			string(block.id);
			string(block.name);
			object(required(block, 'input'));
			optional(block, 'cache_control', cacheControl);
			return;
		case 'tool_result':
			only(block, ['type', 'tool_use_id', 'content', 'is_error', 'cache_control']);
			string(block.tool_use_id);
			optional(block, 'is_error', boolean);
			optional(block, 'cache_control', cacheControl);
			optional(block, 'content', (content) => {
				if (typeof content === 'string') return;
				if (!Array.isArray(content)) refuse();
				for (const part of content) {
					const text = object(part);
					if (text.type !== 'text') refuse();
					anthropicText(text);
				}
			});
			return;
		default:
			refuse();
	}
}

function anthropicContent(value: unknown, assistant: boolean): void {
	if (typeof value === 'string') return;
	for (const block of array(value, 10_000)) anthropicBlock(block, assistant);
}

/** TanStack's adapter sends `cache_control: null` on all but the last of each: removed, as if never sent. */
function dropNullCacheControl(body: Json): void {
	const strip = (value: unknown) => {
		if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
			const map = value as Json;
			if (Object.hasOwn(map, 'cache_control') && map.cache_control === null)
				delete map.cache_control;
		}
	};
	for (const key of ['tools', 'system'])
		if (Array.isArray(body[key])) for (const item of body[key] as unknown[]) strip(item);
	if (!Array.isArray(body.messages)) return;
	for (const message of body.messages) {
		const content = (message as Json | null)?.content;
		if (!Array.isArray(content)) continue;
		for (const block of content) {
			strip(block);
			const parts = (block as Json | null)?.content;
			if (Array.isArray(parts)) for (const part of parts) strip(part);
		}
	}
}

function anthropicBody(body: Json): void {
	only(body, [
		'model',
		'messages',
		'system',
		'max_tokens',
		'temperature',
		'top_p',
		'stop_sequences',
		'stream',
		'tools',
		'tool_choice',
	]);
	maxTokens(body);
	optional(body, 'temperature', number);
	optional(body, 'top_p', number);
	optional(body, 'stream', boolean);
	optional(body, 'stop_sequences', strings);
	for (const value of array(required(body, 'messages'), 100_000)) {
		const message = object(value);
		only(message, ['role', 'content']);
		if (message.role !== 'user' && message.role !== 'assistant') refuse();
		anthropicContent(required(message, 'content'), message.role === 'assistant');
	}
	optional(body, 'system', (system) => {
		if (typeof system === 'string') return;
		if (!Array.isArray(system)) refuse();
		for (const value of system) {
			const block = object(value);
			if (block.type !== 'text') refuse();
			anthropicText(block);
		}
	});
	// Function tools alone: a provider-side tool (web search, code execution, a computer) has another `type`.
	optional(body, 'tools', (tools) => {
		for (const value of array(tools, 512)) {
			const tool = object(value);
			only(tool, ['name', 'description', 'input_schema', 'type', 'cache_control']);
			string(tool.name);
			optional(tool, 'description', string);
			object(required(tool, 'input_schema'));
			optional(tool, 'type', (kind) => {
				if (kind !== 'custom') refuse();
			});
			optional(tool, 'cache_control', cacheControl);
		}
	});
	optional(body, 'tool_choice', (value) => {
		const choice = object(value);
		only(choice, ['type', 'name', 'disable_parallel_tool_use']);
		optional(choice, 'disable_parallel_tool_use', boolean);
		if (choice.type === 'auto' || choice.type === 'any' || choice.type === 'none') {
			if (Object.hasOwn(choice, 'name')) refuse();
		} else if (choice.type === 'tool') string(choice.name);
		else refuse();
	});
}

function openaiContent(value: unknown, nullable: boolean): void {
	if (value === null && nullable) return;
	if (typeof value === 'string') return;
	for (const part of array(value, 10_000)) {
		const text = object(part);
		only(text, ['type', 'text']);
		if (text.type !== 'text') refuse();
		string(text.text);
	}
}

function openaiBody(body: Json): void {
	only(body, [
		'model',
		'messages',
		'max_tokens',
		'temperature',
		'top_p',
		'stop',
		'stream',
		'stream_options',
		'tools',
		'tool_choice',
		'parallel_tool_calls',
		'prompt_cache_key',
	]);
	maxTokens(body);
	optional(body, 'temperature', number);
	optional(body, 'top_p', number);
	optional(body, 'stream', boolean);
	optional(body, 'parallel_tool_calls', boolean);
	optional(body, 'stop', (stop) => {
		if (typeof stop !== 'string') strings(stop);
	});
	optional(body, 'stream_options', (value) => {
		const options = object(value);
		only(options, ['include_usage']);
		optional(options, 'include_usage', boolean);
	});
	optional(body, 'prompt_cache_key', (key) => {
		if (typeof key !== 'string' || Buffer.byteLength(key, 'utf8') > 64) refuse();
	});
	for (const value of array(required(body, 'messages'), 100_000)) {
		const message = object(value);
		switch (message.role) {
			case 'system':
			case 'developer':
			case 'user':
				only(message, ['role', 'content', 'name']);
				openaiContent(required(message, 'content'), false);
				break;
			case 'assistant':
				only(message, ['role', 'content', 'name', 'tool_calls', 'refusal']);
				optional(message, 'content', (content) => openaiContent(content, true));
				optional(message, 'refusal', (refusal) => {
					if (refusal !== null && typeof refusal !== 'string') refuse();
				});
				optional(message, 'tool_calls', (calls) => {
					for (const value of array(calls, 512)) {
						const call = object(value);
						only(call, ['id', 'type', 'function']);
						string(call.id);
						if (call.type !== 'function') refuse();
						const fn = object(required(call, 'function'));
						only(fn, ['name', 'arguments']);
						string(fn.name);
						string(fn.arguments);
					}
				});
				break;
			case 'tool':
				only(message, ['role', 'content', 'tool_call_id']);
				string(message.tool_call_id);
				openaiContent(required(message, 'content'), false);
				break;
			default:
				refuse();
		}
		optional(message, 'name', string);
	}
	optional(body, 'tools', (tools) => {
		for (const value of array(tools, 512)) {
			const tool = object(value);
			only(tool, ['type', 'function']);
			if (tool.type !== 'function') refuse();
			const fn = object(required(tool, 'function'));
			only(fn, ['name', 'description', 'parameters', 'strict']);
			string(fn.name);
			optional(fn, 'description', string);
			optional(fn, 'parameters', object);
			optional(fn, 'strict', boolean);
		}
	});
	optional(body, 'tool_choice', (choice) => {
		if (choice === 'auto' || choice === 'none' || choice === 'required') return;
		const map = object(choice);
		only(map, ['type', 'function']);
		if (map.type !== 'function') refuse();
		const fn = object(required(map, 'function'));
		only(fn, ['name']);
		string(fn.name);
	});
}

/**
 * The body to send for `kind`, as `models.rs`' `checked_body`: checked whole against the kind's allow-list, then
 * `max_tokens` capped at the hosted turn's budget, `model` set to the configured one and `stream` on, with usage for
 * the Chat Completions kinds. For `openai` alone the cap travels as `max_completion_tokens`: OpenAI's own endpoint
 * refuses `max_tokens` for its current models (`unsupported_parameter`) and takes `max_completion_tokens` for every
 * model, while an `openai-compatible` server may know only `max_tokens`. `undefined` when it is refused; the caller
 * answers `MODEL_BODY_REFUSED`.
 */
export function checkedModelBody(
	kind: ModelKind,
	model: string,
	body: unknown
): Record<string, unknown> | undefined {
	try {
		// A copy, so the caller's parsed value is never the one changed.
		const map = structuredClone(object(body));
		if (kind === 'anthropic') {
			dropNullCacheControl(map);
			anthropicBody(map);
		} else openaiBody(map);
		map.max_tokens = Math.min(map.max_tokens as number, HOSTED_OUTPUT_TOKENS);
		if (kind === 'openai') {
			map.max_completion_tokens = map.max_tokens;
			delete map.max_tokens;
		}
		map.model = model;
		map.stream = true;
		if (kind !== 'anthropic') map.stream_options = { include_usage: true };
		return map;
	} catch (cause) {
		if (cause === REFUSED) return undefined;
		throw cause;
	}
}
