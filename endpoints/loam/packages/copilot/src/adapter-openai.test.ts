/**
 * The OpenAI adapters over the model port (4.3, #5447), with a scripted `fetch`: a reasoning model's tool round over
 * the Responses API, whose second request is the shared relay contract's permitted control, so what the sandbox sends
 * is what `host/src/copilot-body-contract.test.ts` and `desktop/src-tauri/tests/copilot_body_contract.rs` take. Every
 * response is invented; nothing leaves this process.
 */

import { readFileSync } from 'node:fs';
import { chat, maxIterations } from '@tanstack/ai';
import { describe, expect, it } from 'vitest';
import { openaiAdapter, openaiModelReasons } from './adapter-openai.js';
import type { CopilotProviderV1 } from './types.js';

type Json = Record<string, unknown>;

const fixture = JSON.parse(
	readFileSync(
		new URL('../../manifest/test/fixtures/copilot-body-contract-cases.json', import.meta.url),
		'utf8'
	)
) as { bodies: Array<{ name: string; kind: string; body: Json }> };
const control = fixture.bodies.find((entry) =>
	entry.name.startsWith("permitted control: a reasoning model's tool turn")
)?.body as Json;

const sse = (...events: Json[]): Response =>
	new Response(
		events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
		{ headers: { 'content-type': 'text/event-stream' } }
	);
const created = { type: 'response.created', response: { id: 'resp_ex', status: 'in_progress' } };
const completed = (output: unknown[] = []): Json => ({
	type: 'response.completed',
	response: {
		id: 'resp_ex',
		status: 'completed',
		output,
		usage: { input_tokens: 9, output_tokens: 4, total_tokens: 13 },
	},
});
const reasoning = {
	type: 'reasoning',
	id: 'rs_ex1',
	summary: [{ type: 'summary_text', text: 'Two notes are wanted.' }],
	encrypted_content: 'invented-ciphertext',
};
const call = {
	type: 'function_call',
	id: 'fc_ex1',
	call_id: 'call_ex1',
	name: 'note-list',
	arguments: '{"limit":2}',
	status: 'completed',
};
/** A round that reasons and calls the tool. */
const toolRound = (): Response =>
	sse(
		created,
		{
			type: 'response.output_item.added',
			output_index: 0,
			item: { type: 'reasoning', id: 'rs_ex1', summary: [] },
		},
		{
			type: 'response.reasoning_summary_text.delta',
			item_id: 'rs_ex1',
			output_index: 0,
			summary_index: 0,
			delta: 'Two notes are wanted.',
		},
		{ type: 'response.output_item.done', output_index: 0, item: reasoning },
		{
			type: 'response.output_item.added',
			output_index: 1,
			item: { ...call, arguments: '', status: 'in_progress' },
		},
		{
			type: 'response.function_call_arguments.delta',
			item_id: 'fc_ex1',
			output_index: 1,
			delta: '{"limit":2}',
		},
		{
			type: 'response.function_call_arguments.done',
			item_id: 'fc_ex1',
			output_index: 1,
			arguments: '{"limit":2}',
		},
		{ type: 'response.output_item.done', output_index: 1, item: call },
		completed([reasoning, call])
	);
const said = (text: string): Response =>
	sse(
		created,
		{
			type: 'response.output_item.added',
			output_index: 0,
			item: { type: 'message', id: 'msg_ex1', role: 'assistant', content: [] },
		},
		{
			type: 'response.output_text.delta',
			item_id: 'msg_ex1',
			output_index: 0,
			content_index: 0,
			delta: text,
		},
		completed()
	);

/** Runs a turn against scripted responses, and gives each request with the turn's events. */
async function turn(provider: Pick<CopilotProviderV1, 'kind' | 'model'>, script: Response[]) {
	const requests: Array<{ url: string; body: Json }> = [];
	const fetchImpl = (async (url: unknown, init?: RequestInit) => {
		requests.push({
			url: url instanceof Request ? url.url : String(url),
			body: JSON.parse(String(init?.body)) as Json,
		});
		const next = script.shift();
		if (!next) throw new Error('No response is scripted');
		return next;
	}) as typeof fetch;
	const events: Json[] = [];
	const calls: unknown[] = [];
	const stream = chat({
		adapter: openaiAdapter({ id: 'p', ...provider }, fetchImpl),
		messages: [{ role: 'user', content: 'List two notes.' }],
		systemPrompts: ['You are an invented assistant.'],
		tools: [
			{
				name: 'note-list',
				description: 'Lists notes',
				inputSchema: { type: 'object', properties: { limit: { type: 'number' } } },
				execute: async (args: unknown) => {
					calls.push(args);
					return 'two invented notes';
				},
			},
		],
		agentLoopStrategy: maxIterations(4),
		threadId: 'cps_ex1',
		runId: 'run_ex1',
		modelOptions: { max_tokens: 2048 },
	} as never) as AsyncIterable<Json>;
	for await (const event of stream) events.push(event);
	return { requests, events, calls };
}

const OPENAI = { kind: 'openai', model: 'example-reasoner-1' } as const;

describe('the OpenAI adapters (4.3, #5447)', () => {
	it('answers a reasoning model’s tool call over the Responses API, its encrypted reasoning beside the result', async () => {
		const { requests, events, calls } = await turn(OPENAI, [toolRound(), said('Two notes.')]);
		expect(requests.map(({ url }) => new URL(url).pathname)).toEqual([
			'/v1/responses',
			'/v1/responses',
		]);
		expect(calls).toEqual([{ limit: 2 }]);
		expect(requests[1]?.body).toEqual(control);
		expect(events.filter((e) => e.type === 'TEXT_MESSAGE_CONTENT').map((e) => e.delta)).toEqual([
			'Two notes.',
		]);
		expect(events.at(-1)?.type).toBe('RUN_FINISHED');
	});

	it('asks for encrypted reasoning alone, and only of a model that reasons', async () => {
		const reasons = await turn(OPENAI, [said('Hi.')]);
		expect(reasons.requests[0]?.body.include).toEqual(['reasoning.encrypted_content']);
		const older = await turn({ kind: 'openai', model: 'gpt-4.1' }, [said('Hi.')]);
		expect(older.requests[0]?.body).not.toHaveProperty('include');
		for (const { body } of [...reasons.requests, ...older.requests])
			for (const key of ['reasoning', 'store', 'max_output_tokens', 'previous_response_id'])
				expect(body, key).not.toHaveProperty(key);
	});

	it('knows the closed set of OpenAI models that do not reason', () => {
		for (const model of ['gpt-3.5-turbo', 'gpt-4o', 'gpt-4.1-mini', 'chatgpt-4o-latest'])
			expect(openaiModelReasons(model), model).toBe(false);
		for (const model of [
			'ft:gpt-4o:acme::1',
			'gpt-5-chat-latest',
			'gpt-5.1-chat-latest',
			'gpt-6.1-terra',
			'ft:gpt-6.1-terra:acme::1',
			'o3-deep-research',
			'gpt-audio-mini',
		])
			expect(openaiModelReasons(model), model).toBe(false);
		for (const model of [
			'gpt-5',
			'gpt-5.2-chat-latest',
			'gpt-chat-latest',
			'gpt-6.3-astra',
			'o3',
			'o4-mini',
			'ft:o4-mini:acme::1',
		])
			expect(openaiModelReasons(model), model).toBe(true);
	});

	it('ends the turn in an error on a failed response, with no second request', async () => {
		const failed = sse(created, {
			type: 'response.failed',
			response: {
				id: 'resp_ex',
				status: 'failed',
				error: { code: 'server_error', message: 'invented failure' },
			},
		});
		const { requests, events } = await turn(OPENAI, [failed]);
		expect(requests).toHaveLength(1);
		expect(events.at(-1)?.type).toBe('RUN_ERROR');
	});

	it('ends the turn on a model’s refusal, with no tool call', async () => {
		const { requests, calls, events } = await turn(OPENAI, [
			sse(
				created,
				{
					type: 'response.output_item.added',
					output_index: 0,
					item: { type: 'message', id: 'msg_ex1', role: 'assistant', content: [] },
				},
				{
					type: 'response.refusal.delta',
					item_id: 'msg_ex1',
					output_index: 0,
					content_index: 0,
					delta: 'I cannot help with that.',
				},
				{
					type: 'response.content_part.done',
					item_id: 'msg_ex1',
					output_index: 0,
					content_index: 0,
					part: { type: 'refusal', refusal: 'I cannot help with that.' },
				},
				completed()
			),
		]);
		expect(requests).toHaveLength(1);
		expect(calls).toEqual([]);
		expect(events.at(-1)).toMatchObject({ type: 'RUN_ERROR', code: 'refusal' });
	});

	it('keeps Chat Completions for a compatible server', async () => {
		const chunk = (delta: Json, finish_reason: string | null = null): string =>
			`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'local', choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
		const { requests } = await turn({ kind: 'openai-compatible', model: 'local' }, [
			new Response(
				`${chunk({ role: 'assistant', content: 'Hi.' })}${chunk({}, 'stop')}data: [DONE]\n\n`,
				{
					headers: { 'content-type': 'text/event-stream' },
				}
			),
		]);
		expect(new URL(requests[0]?.url ?? '').pathname).toBe('/v1/chat/completions');
		expect(requests[0]?.body).toHaveProperty('messages');
		expect(requests[0]?.body).not.toHaveProperty('input');
	});
});
