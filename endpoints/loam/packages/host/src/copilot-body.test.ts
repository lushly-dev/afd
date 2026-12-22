/**
 * P5-C5's allow-list half (phase 5 specification, 4.2 and 10.2.3 step 3): the body `api/copilot/model` forwards, key for
 * key as the desktop's `models.rs`, the two-step `max_tokens` rule, the server's overrides, and the stream's key redactor
 * across chunk boundaries, raw and JSON-escaped.
 */

import { pickBody } from '@lushly-dev/loam-kernel/copilot';
import { describe, expect, it } from 'vitest';
import { checkedModelBody, HOSTED_OUTPUT_TOKENS, OUTPUT_TOKENS_MAX } from './copilot-body.js';
import { modelRequestOf, upstreamRequest, withoutTrailingSlashes } from './copilot-module.js';
import { ModelStreamGuard } from './copilot-stream-guard.js';

const ANTHROPIC = {
	model: 'whatever-the-runtime-said',
	max_tokens: 1024,
	stream: false,
	system: [{ type: 'text', text: 'You are Loam.', cache_control: { type: 'ephemeral' } }],
	messages: [
		{ role: 'user', content: 'hi' },
		{
			role: 'assistant',
			content: [
				{ type: 'text', text: 'calling', cache_control: null },
				{ type: 'tool_use', id: 't1', name: 'project-list', input: {} },
			],
		},
		{
			role: 'user',
			content: [
				{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'none' }] },
			],
		},
	],
	tools: [
		{
			name: 'project-list',
			description: 'List',
			input_schema: { type: 'object' },
			cache_control: null,
		},
	],
	tool_choice: { type: 'auto' },
};

const OPENAI = {
	model: 'x',
	max_tokens: 4096,
	messages: [
		{ role: 'system', content: 'You are Loam.' },
		{ role: 'user', content: [{ type: 'text', text: 'hi' }] },
		{
			role: 'assistant',
			content: null,
			tool_calls: [
				{ id: 'c1', type: 'function', function: { name: 'project-list', arguments: '{}' } },
			],
		},
		{ role: 'tool', tool_call_id: 'c1', content: 'none' },
	],
	tools: [{ type: 'function', function: { name: 'project-list', parameters: { type: 'object' } } }],
	tool_choice: 'auto',
	stream_options: { include_usage: false },
	prompt_cache_key: 'cps_0123456789abcdef',
};

/** The Responses API's body, for `openai` alone (#5447). */
const RESPONSES = {
	model: 'x',
	max_tokens: 4096,
	instructions: 'You are a copilot',
	input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
	tools: [{ type: 'function', name: 'project-list', parameters: { type: 'object' } }],
	prompt_cache_key: 'cps_0123456789abcdef',
};

describe('P5-C5: the model body allow-list (4.2, 10.2.3 step 3)', () => {
	it('P5-C5: forwards an Anthropic body with the configured model, streamed, null cache_control dropped', () => {
		const out = checkedModelBody('anthropic', 'claude-sonnet-4-5', ANTHROPIC);
		expect(out).toMatchObject({ model: 'claude-sonnet-4-5', stream: true, max_tokens: 1024 });
		expect(out?.stream_options).toBeUndefined();
		const tools = out?.tools as Array<Record<string, unknown>>;
		expect(Object.hasOwn(tools[0] ?? {}, 'cache_control')).toBe(false);
		// The caller's value is not changed.
		expect(ANTHROPIC.model).toBe('whatever-the-runtime-said');
	});

	it('P5-C5: forwards a Chat Completions body with usage forced on', () => {
		const out = checkedModelBody('openai-compatible', 'local', OPENAI);
		expect(out).toMatchObject({
			model: 'local',
			stream: true,
			max_tokens: OPENAI.max_tokens,
			stream_options: { include_usage: true },
		});
		expect(Object.hasOwn(out ?? {}, 'max_completion_tokens')).toBe(false);
	});

	it("P5-C5: sends OpenAI's own endpoint the Responses API's body, stored nowhere", () => {
		const out = checkedModelBody('openai', 'gpt-6.3-astra', RESPONSES);
		const { max_tokens, ...rest } = RESPONSES;
		expect(out).toEqual({
			...rest,
			model: 'gpt-6.3-astra',
			max_output_tokens: max_tokens,
			store: false,
			stream: true,
		});
		// Still capped first, then renamed.
		expect(
			checkedModelBody('openai', 'm', { ...RESPONSES, max_tokens: OUTPUT_TOKENS_MAX })
				?.max_output_tokens
		).toBe(HOSTED_OUTPUT_TOKENS);
		// Neither kind takes the other's body.
		expect(checkedModelBody('openai', 'm', OPENAI)).toBe(undefined);
		expect(checkedModelBody('openai-compatible', 'm', RESPONSES)).toBe(undefined);
		expect(
			checkedModelBody('openai', 'm', { ...RESPONSES, prompt_cache_key: 'x'.repeat(65) })
		).toBe(undefined);
	});

	it('P5-C5: validates max_tokens first (1..131072, a whole number, present), then caps it at 16384', () => {
		for (const max_tokens of [undefined, 0, -1, 1.5, '10', OUTPUT_TOKENS_MAX + 1, Number.NaN])
			expect(
				checkedModelBody('anthropic', 'm', { ...ANTHROPIC, max_tokens }),
				String(max_tokens)
			).toBe(undefined);
		expect(
			checkedModelBody('anthropic', 'm', { ...ANTHROPIC, max_tokens: OUTPUT_TOKENS_MAX })
				?.max_tokens
		).toBe(HOSTED_OUTPUT_TOKENS);
		expect(
			checkedModelBody('openai', 'm', { ...RESPONSES, max_tokens: 1 })?.max_output_tokens
		).toBe(1);
	});

	it("P5-C5: passes back an assistant's thinking as it came, and refuses it anywhere else", () => {
		// A model that thinks before its tool calls returns a signed thinking block, empty unless asked to show it;
		// the next turn refuses a tool round without it (seen in phase 8's Trial B).
		const thinking = { type: 'thinking', thinking: '', signature: 'c2ln' };
		const redacted = { type: 'redacted_thinking', data: 'ZW5j' };
		const assistant = (content: unknown[]) => ({
			...ANTHROPIC,
			messages: [
				{ role: 'user', content: 'hi' },
				{ role: 'assistant', content },
			],
		});
		const tool = { type: 'tool_use', id: 't1', name: 'project-list', input: {} };
		const out = checkedModelBody('anthropic', 'm', assistant([thinking, redacted, tool]));
		expect(out).toBeDefined();
		expect((out?.messages as Array<{ content: unknown }> | undefined)?.[1]?.content).toEqual([
			thinking,
			redacted,
			tool,
		]);
		for (const body of [
			{ ...ANTHROPIC, messages: [{ role: 'user', content: [thinking] }] },
			{ ...ANTHROPIC, messages: [{ role: 'user', content: [redacted] }] },
			assistant([{ ...thinking, cache_control: { type: 'ephemeral' } }]),
			assistant([{ type: 'thinking', thinking: '' }]),
			assistant([{ type: 'redacted_thinking', data: 1 }]),
		])
			expect(checkedModelBody('anthropic', 'm', body), JSON.stringify(body).slice(0, 120)).toBe(
				undefined
			);
	});

	it('P5-C5: refuses every Anthropic key, block, tool and choice outside the allow-list', () => {
		const user = (content: unknown) => ({ ...ANTHROPIC, messages: [{ role: 'user', content }] });
		for (const body of [
			{ ...ANTHROPIC, metadata: { user_id: 'x' } },
			{ ...ANTHROPIC, mcp_servers: [] },
			{ ...ANTHROPIC, thinking: { type: 'enabled' } },
			{ ...ANTHROPIC, messages: [{ role: 'system', content: 'x' }] },
			user([{ type: 'image', source: {} }]),
			user([{ type: 'document', source: {} }]),
			user([{ type: 'thinking', thinking: 'x' }]),
			user([{ type: 'server_tool_use', id: 'x', name: 'web_search', input: {} }]),
			user([{ type: 'text', text: 'x', citations: [] }]),
			user([{ type: 'text', text: 'x', cache_control: { type: 'persistent' } }]),
			{ ...ANTHROPIC, tools: [{ type: 'web_search_20250305', name: 'web_search' }] },
			{ ...ANTHROPIC, tools: [{ name: 't', input_schema: {}, type: 'computer_20250124' }] },
			{ ...ANTHROPIC, tools: Array.from({ length: 513 }, () => ({ name: 't', input_schema: {} })) },
			{ ...ANTHROPIC, tool_choice: { type: 'auto', name: 'x' } },
			{ ...ANTHROPIC, tool_choice: { type: 'tool' } },
			{ ...ANTHROPIC, stop_sequences: Array.from({ length: 17 }, () => 'x') },
			{ ...ANTHROPIC, temperature: '1' },
		])
			expect(checkedModelBody('anthropic', 'm', body), JSON.stringify(body).slice(0, 80)).toBe(
				undefined
			);
	});

	it('P5-C5: refuses every Chat Completions key, part, role and tool outside the allow-list', () => {
		const user = (content: unknown) => ({ ...OPENAI, messages: [{ role: 'user', content }] });
		for (const body of [
			{ ...OPENAI, response_format: { type: 'json_object' } },
			{ ...OPENAI, n: 2 },
			{ ...OPENAI, user: 'x' },
			{ ...OPENAI, web_search_options: {} },
			user([{ type: 'image_url', image_url: { url: 'https://evil.example/x.png' } }]),
			user([{ type: 'input_audio', input_audio: {} }]),
			user([{ type: 'file', file: {} }]),
			{ ...OPENAI, messages: [{ role: 'function', content: 'x', name: 'f' }] },
			{ ...OPENAI, tools: [{ type: 'web_search' }] },
			{ ...OPENAI, tool_choice: 'any' },
			{ ...OPENAI, stream_options: { include_obfuscation: true } },
			{ ...OPENAI, prompt_cache_key: 'x'.repeat(65) },
		])
			expect(
				checkedModelBody('openai-compatible', 'm', body),
				JSON.stringify(body).slice(0, 80)
			).toBe(undefined);
	});

	it('P5-C5: reads the request as exactly { provider, body }, within depth 32', () => {
		expect(modelRequestOf('{"provider":"claude","body":{}}')).toEqual({
			provider: 'claude',
			body: {},
		});
		for (const text of [
			'',
			'[]',
			'{"provider":"claude"}',
			'{"provider":"","body":{}}',
			`{"provider":"${'a'.repeat(65)}","body":{}}`,
			'{"provider":"claude","body":[]}',
			'{"provider":"claude","body":{},"extra":1}',
			`{"provider":"claude","body":${'{"a":'.repeat(40)}1${'}'.repeat(40)}}`,
		])
			expect(modelRequestOf(text), text.slice(0, 60)).toBe(undefined);
	});
});

describe('P5-C5: the upstream request (10.2.3 step 3)', () => {
	it('P5-C5: takes the URL from the kind alone and the key in its own header', () => {
		expect(upstreamRequest({ id: 'c', kind: 'anthropic', model: 'm', key: 'sk-ant' })).toEqual({
			url: 'https://api.anthropic.com/v1/messages',
			headers: expect.objectContaining({
				'x-api-key': 'sk-ant',
				'anthropic-version': '2023-06-01',
			}),
		});
		expect(upstreamRequest({ id: 'g', kind: 'openai', model: 'm', key: 'sk-o' })).toEqual({
			url: 'https://api.openai.com/v1/responses',
			headers: expect.objectContaining({ authorization: 'Bearer sk-o' }),
		});
		const local = upstreamRequest({
			id: 'l',
			kind: 'openai-compatible',
			model: 'm',
			endpoint: 'http://127.0.0.1:11434/v1///',
		});
		expect(local.url).toBe('http://127.0.0.1:11434/v1/chat/completions');
		expect(local.headers.authorization).toBeUndefined();
	});

	it('strips trailing slashes linearly', () => {
		expect(withoutTrailingSlashes('a/b//')).toBe('a/b');
		expect(withoutTrailingSlashes('////')).toBe('');
		const long = `x${'/'.repeat(100_000)}y`;
		const started = performance.now();
		expect(withoutTrailingSlashes(long)).toBe(long);
		expect(performance.now() - started).toBeLessThan(100);
	});
});

describe('P5-C5: the stream key guard (10.2.3 step 6)', () => {
	const KEY = 'sk-test/AB<C>&D-0123456789';
	const forms = [
		KEY,
		KEY.replaceAll('/', '\\/'),
		KEY.replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026'),
	];
	const run = (chunks: string[]) => {
		const guard = new ModelStreamGuard(KEY);
		let out = '';
		for (const chunk of chunks) {
			const step = guard.take(chunk);
			if (step.kind !== 'emit') return { outcome: step.kind, out };
			out += step.text;
		}
		const fin = guard.finish('');
		if (fin.kind !== 'emit') return { outcome: fin.kind, out };
		return { outcome: 'ok' as const, out: out + fin.text };
	};

	it('P5-C5: refuses the key, raw and JSON-escaped, split at every offset across two chunks with zero leakage', () => {
		for (const form of forms) {
			const text = `data: {"x":"before ${form} after"}\n\n`;
			for (let at = 0; at <= text.length; at += 1) {
				const res = run([text.slice(0, at), text.slice(at)]);
				expect(res.outcome, `${form} at ${at}`).toBe('refused');
				expect(res.out, `${form} at ${at}`).toBe('');
			}
		}
	});

	it('P5-C5: refuses the key arriving one character at a time with zero prefix leakage', () => {
		const text = `a ${KEY} b ${KEY} c`;
		const res = run([...text]);
		expect(res.outcome).toBe('refused');
		expect(res.out).toBe('');
	});

	it('passes text through unchanged when there is no key', () => {
		const guard = new ModelStreamGuard(undefined);
		expect(guard.take('abc')).toEqual({ kind: 'emit', text: 'abc' });
		expect(guard.finish('')).toEqual({ kind: 'emit', text: '' });
	});
});

describe('P7-C3: the grading picker’s body (phase 7, 13.3)', () => {
	const pick = {
		system: 'Loam affordance grading.',
		prompt: 'Put milk on the list',
		tools: [
			{
				name: 'groceries-item-add',
				description: 'A command of groceries, an app built in this workspace',
				inputSchema: {
					type: 'object',
					properties: { name: { type: 'string' } },
					required: ['name'],
				},
			},
		],
	};

	it('P7-C3: the body the host builds for a pick passes the hosted allow-list whole, for each kind', () => {
		for (const kind of ['anthropic', 'openai', 'openai-compatible'] as const) {
			const body = pickBody({ id: 'p', kind, model: 'm' }, pick);
			const checked = checkedModelBody(kind, 'm', body);
			expect(checked, kind).toBeDefined();
			// Nothing the provider needs is dropped: the system line, the prompt and the tool all reach it.
			const sent = JSON.stringify(checked);
			for (const part of [pick.system, pick.prompt, 'groceries-item-add', '"name"'])
				expect(sent, `${kind}: ${part}`).toContain(part);
		}
	});
});
