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

/** The Chat Completions API, for `openai-compatible`, as TanStack's adapter sends it. */
function chatBody(body: Json): void {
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
	optional(body, 'prompt_cache_key', promptCacheKey);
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

/** Refuses a cache hint that is not a string of at most 64 bytes: the session's id, which the provider may see. */
function promptCacheKey(key: unknown): void {
	if (typeof key !== 'string' || Buffer.byteLength(key, 'utf8') > 64) refuse();
}

/** A Responses message's content: a string, or parts of `type` alone (no image, file or audio part). */
function responsesContent(value: unknown, type: 'input_text' | 'output_text'): void {
	if (typeof value === 'string') return;
	for (const item of array(value, 10_000)) {
		const part = object(item);
		if (part.type !== type) refuse();
		only(part, type === 'output_text' ? ['type', 'text', 'annotations'] : ['type', 'text']);
		string(part.text);
		// An annotation names a URL or a file, so the list a returned text carries goes back empty.
		optional(part, 'annotations', (annotations) => void array(annotations, 0));
	}
}

/**
 * One item of a Responses `input`: a person's text, the model's text, its function calls, their results, and the
 * reasoning it returned, passed back encrypted as it came. No system message (`instructions` holds it), stored item
 * (`item_reference`), compaction or provider-side tool's call.
 */
function responsesItem(value: unknown): void {
	const item = object(value);
	switch (item.type) {
		case 'message':
			if (item.role === 'user') {
				only(item, ['type', 'role', 'content']);
				responsesContent(required(item, 'content'), 'input_text');
				return;
			}
			if (item.role !== 'assistant') refuse();
			only(item, ['type', 'role', 'content', 'id', 'status', 'phase']);
			responsesContent(required(item, 'content'), 'output_text');
			optional(item, 'id', string);
			optional(item, 'status', (status) => {
				if (status !== 'completed') refuse();
			});
			optional(item, 'phase', (phase) => {
				if (phase !== 'commentary' && phase !== 'final_answer') refuse();
			});
			return;
		case 'function_call':
			only(item, ['type', 'id', 'call_id', 'name', 'arguments']);
			optional(item, 'id', string);
			string(item.call_id);
			string(item.name);
			string(item.arguments);
			return;
		case 'function_call_output':
			only(item, ['type', 'call_id', 'output']);
			string(item.call_id);
			responsesContent(required(item, 'output'), 'input_text');
			return;
		case 'reasoning':
			only(item, ['type', 'id', 'encrypted_content', 'summary']);
			string(item.id);
			string(item.encrypted_content);
			for (const entry of array(required(item, 'summary'), 10_000)) {
				const part = object(entry);
				only(part, ['type', 'text']);
				if (part.type !== 'summary_text') refuse();
				string(part.text);
			}
			return;
		default:
			refuse();
	}
}

/**
 * OpenAI's own Responses API, for `openai`, as TanStack's adapter sends it, with `max_tokens` as every kind's body
 * names it here. Nothing of the server's own state (`store`, `previous_response_id`, `conversation`, `prompt`), no
 * `reasoning` setting, and `include` only for the encrypted reasoning.
 */
function responsesBody(body: Json): void {
	only(body, [
		'model',
		'instructions',
		'input',
		'max_tokens',
		'temperature',
		'top_p',
		'stream',
		'include',
		'tools',
		'tool_choice',
		'parallel_tool_calls',
		'prompt_cache_key',
	]);
	maxTokens(body);
	optional(body, 'instructions', string);
	optional(body, 'temperature', number);
	optional(body, 'top_p', number);
	optional(body, 'stream', boolean);
	optional(body, 'parallel_tool_calls', boolean);
	optional(body, 'prompt_cache_key', promptCacheKey);
	optional(body, 'include', (include) => {
		const items = array(include, 1);
		if (items.length !== 1 || items[0] !== 'reasoning.encrypted_content') refuse();
	});
	for (const item of array(required(body, 'input'), 100_000)) responsesItem(item);
	// Function tools alone: a provider-side tool (web search, file search, a computer, remote MCP) has another `type`.
	optional(body, 'tools', (tools) => {
		for (const value of array(tools, 512)) {
			const tool = object(value);
			only(tool, ['type', 'name', 'description', 'parameters', 'strict']);
			if (tool.type !== 'function') refuse();
			string(tool.name);
			optional(tool, 'description', string);
			optional(tool, 'parameters', object);
			optional(tool, 'strict', boolean);
		}
	});
	optional(body, 'tool_choice', (choice) => {
		if (choice === 'auto' || choice === 'none' || choice === 'required') return;
		const map = object(choice);
		only(map, ['type', 'name']);
		if (map.type !== 'function') refuse();
		string(map.name);
	});
}

/**
 * The body to send for `kind`, as `models.rs`' `checked_body`: checked whole against the kind's allow-list, then
 * `max_tokens` capped at the hosted turn's budget, `model` set to the configured one and `stream` on, with usage for
 * Chat Completions, whose stream leaves it out unasked. For `openai` the cap travels as `max_output_tokens`, the
 * Responses API's name for it, and `store` is off, since that API keeps every response unless told not to.
 * `undefined` when it is refused; the caller answers `MODEL_BODY_REFUSED`.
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
		} else if (kind === 'openai') responsesBody(map);
		else chatBody(map);
		map.max_tokens = Math.min(map.max_tokens as number, HOSTED_OUTPUT_TOKENS);
		if (kind === 'openai') {
			map.max_output_tokens = map.max_tokens;
			delete map.max_tokens;
			map.store = false;
		}
		map.model = model;
		map.stream = true;
		if (kind === 'openai-compatible') map.stream_options = { include_usage: true };
		return map;
	} catch (cause) {
		if (cause === REFUSED) return undefined;
		throw cause;
	}
}
