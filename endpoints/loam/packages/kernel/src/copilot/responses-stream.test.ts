/**
 * @fileoverview The kernel's reading of a Responses stream against the runtime's own (9.5, T39; #5547): the real
 * specialist runtime, over OpenAI's adapter, answers each stream, and the host checks the request it sends next
 * against what the host read itself. Every stream is invented; nothing leaves this process.
 */

import { openaiAdapter, runSpecialistStream } from '@lushly-dev/loam-copilot';
import { describe, expect, it } from 'vitest';
import { UsageReader } from './host.js';
import { bindAndValidateSpecialistBody } from './host-delegation.js';
import {
	AssistantStreamObserver,
	canonicalJson,
	createChildExchangeLedger,
	hostToolResultText,
} from './host-delegation-ledger.js';
import type { CopilotDelegationCapabilityV1 } from './types.js';

type Json = Record<string, unknown>;

const NONCE = '0123456789abcdef0123456789abcdef';
const capability = {
	instructions: 'Count things.',
	input: { goal: 'count the notes' },
	tools: [
		{
			name: 'counter-get',
			description: 'Reads',
			inputSchema: {
				type: 'object',
				properties: { by: { type: 'integer' } },
				additionalProperties: false,
			},
		},
	],
} as unknown as CopilotDelegationCapabilityV1;

const created = { type: 'response.created', response: { id: 'resp_1', output: [] } };
const completed = (...output: unknown[]): Json => ({
	type: 'response.completed',
	response: {
		id: 'resp_1',
		status: 'completed',
		output,
		usage: { input_tokens: 9, output_tokens: 4, total_tokens: 13 },
	},
});
const part = (text: string) => ({ type: 'output_text', text, annotations: [] });
/** A finished message, with a phase, so the runtime replays it by its own id. */
const message = (id: string, ...texts: string[]) => ({
	type: 'message',
	role: 'assistant',
	id,
	phase: 'commentary',
	content: texts.map(part),
});
const opened = (output_index: number, item: Json): Json => ({
	type: 'response.output_item.added',
	output_index,
	item: item.type === 'message' ? { ...item, content: [] } : { ...item, arguments: '' },
});
const done = (output_index: number, item: Json): Json => ({
	type: 'response.output_item.done',
	output_index,
	item,
});
/** An event of the first content part of `item_id`. */
const at = (type: string, item_id: string, output_index: number, rest: Json): Json => ({
	type: `response.${type}`,
	item_id,
	output_index,
	content_index: 0,
	...rest,
});
const added = (id: string, index: number, text = '') =>
	at('content_part.added', id, index, { part: part(text) });
const delta = (id: string, index: number, text: string) =>
	at('output_text.delta', id, index, { delta: text });
const partDone = (id: string, index: number, text: string) =>
	at('content_part.done', id, index, { part: part(text) });

const call = {
	type: 'function_call',
	id: 'fc_1',
	call_id: 'call_1',
	name: 'counter-get',
	arguments: '{"by":1}',
};
const thought = {
	type: 'reasoning',
	id: 'rs_1',
	summary: [],
	encrypted_content: 'invented-ciphertext',
};
const [a, b] = [message('msg_a', 'First. '), message('msg_b', 'Second.')];

/** One event a frame, as OpenAI sends them. */
const frames = (events: Json[]): string =>
	events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
/** Each event's JSON over several `data:` lines. */
const splitFrames = (events: Json[], newline = '\n'): string =>
	events
		.map(
			(event) =>
				`${JSON.stringify(event, null, 1)
					.split('\n')
					.map((line) => `data: ${line}${newline}`)
					.join('')}${newline}`
		)
		.join('');

function observe(wire: string, size = 61) {
	const observer = new AssistantStreamObserver('openai');
	const bytes = new TextEncoder().encode(wire);
	for (let from = 0; from < bytes.length; from += size)
		observer.read(bytes.slice(from, from + size));
	return observer.finish();
}

/**
 * Runs the specialist runtime over `wire`, a round with a call, then a closing answer. Gives the host's verdict on
 * each request, and the assistant text the second one sent; `tamper` changes that request as a compromised worker would.
 */
async function specialist(wire: string, tamper?: (input: Json[]) => void) {
	const ledger = createChildExchangeLedger();
	const verdicts: unknown[] = [];
	let sentText = '';
	const script = [
		wire,
		frames([created, opened(0, a), added('msg_a', 0), delta('msg_a', 0, 'Done.'), completed()]),
	];
	const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body)) as Json;
		if (verdicts.length === 1) {
			const input = body.input as Json[];
			tamper?.(input);
			sentText = input
				.filter((item) => item.type === 'message' && item.role === 'assistant')
				.flatMap((item) =>
					typeof item.content === 'string'
						? [item.content]
						: (item.content as Json[]).map((given) => given.text)
				)
				.join('');
		}
		verdicts.push(
			bindAndValidateSpecialistBody(body, 'openai', capability, NONCE, undefined, ledger)
		);
		const next = script.shift() ?? '';
		ledger.completedRounds.push(observe(next));
		return new Response(next, { headers: { 'content-type': 'text/event-stream' } });
	}) as typeof fetch;
	const provider = { id: 'p', kind: 'openai', model: 'example-reasoner-1' } as const;
	const events = runSpecialistStream(
		openaiAdapter,
		{
			sessionId: 'cps_1',
			runId: 'run_1',
			provider,
			nonce: NONCE,
			delegation: {
				delegation: 'del_1',
				instructions: capability.instructions,
				input: capability.input,
				tools: capability.tools,
				budget: { rounds: 4, outputTokens: 2_000 },
			},
		} as never,
		{
			agent: {
				call: async (name: string, input: unknown) => {
					const result = { success: true, data: { count: 2 } };
					ledger.observedToolResults.push({
						name,
						canonicalInput: canonicalJson(input),
						resultText: hostToolResultText(name, result, NONCE),
					});
					return result;
				},
			},
			model: { fetchFor: () => fetchImpl },
			signal: new AbortController().signal,
		} as never
	);
	for await (const _event of events);
	return { verdicts, sentText, readText: ledger.completedRounds[0]?.text };
}

const unnamed = { ...a, phase: 'a later phase' };
const callEvents = (index: number): Json[] => [opened(index, call), done(index, call)];
const openBoth = [opened(0, a), added('msg_a', 0), opened(1, b), added('msg_b', 1)];

/** Valid streams the grammar of 4.2 accepts, each with a call, and the text the runtime sends back. */
const SHAPES: Array<[string, Json[], string]> = [
	[
		'deltas in output order',
		[
			created,
			...openBoth,
			delta('msg_a', 0, 'First. '),
			delta('msg_b', 1, 'Second.'),
			done(0, a),
			done(1, b),
			...callEvents(2),
			completed(a, b, call),
		],
		'First. Second.',
	],
	[
		'deltas in another order than the output',
		[
			created,
			...openBoth,
			delta('msg_b', 1, 'Second.'),
			delta('msg_a', 0, 'First. '),
			done(0, a),
			done(1, b),
			...callEvents(2),
			completed(a, b, call),
		],
		'Second.First. ',
	],
	[
		'finished parts in another order than their items finish',
		[
			created,
			...openBoth,
			partDone('msg_b', 1, 'Second.'),
			partDone('msg_a', 0, 'First. '),
			done(0, a),
			done(1, b),
			...callEvents(2),
			completed(a, b, call),
		],
		'Second.First. ',
	],
	[
		'text on the finished response alone, whose items finish with it',
		[created, opened(0, a), opened(1, b), opened(2, call), completed(a, b, call)],
		'First. Second.',
	],
	[
		'an added part’s text before its deltas',
		[
			created,
			opened(0, a),
			added('msg_a', 0, 'Fir'),
			delta('msg_a', 0, 'st. '),
			done(0, a),
			...callEvents(1),
			completed(a, call),
		],
		'First. ',
	],
	[
		'an added part’s whole text',
		[
			created,
			opened(0, a),
			added('msg_a', 0, 'First. '),
			partDone('msg_a', 0, 'First. '),
			done(0, a),
			...callEvents(1),
			completed(a, call),
		],
		'First. ',
	],
	[
		'a phase the runtime does not send back',
		[
			created,
			opened(0, unnamed),
			added('msg_a', 0),
			delta('msg_a', 0, 'First. '),
			done(0, unnamed),
			...callEvents(1),
			completed(unnamed, call),
		],
		'First. ',
	],
	[
		'indexes written as strings, and a phase and ciphertext only the finished response gives',
		[
			created,
			{ ...opened(0, thought), output_index: '0' },
			{ ...done(0, { ...thought, encrypted_content: undefined }), output_index: '0' },
			{ ...opened(1, a), output_index: '1' },
			{ ...added('msg_a', 1), output_index: '1' },
			{ ...delta('msg_a', 1, 'First. '), output_index: '1' },
			{ ...done(1, { ...a, phase: undefined }), output_index: '1' },
			{ ...opened(2, call), output_index: '2' },
			{ ...done(2, call), output_index: '2' },
			completed(thought, a, call),
		],
		'First. ',
	],
];

describe('the kernel’s reading of a Responses stream (9.5, #5547)', () => {
	for (const [name, events, text] of SHAPES)
		for (const [framing, wire] of [
			['one data line', frames(events)],
			['several data lines', splitFrames(events)],
			['several data lines ended by CRLF', splitFrames(events, '\r\n')],
			['several data lines ended by CR', splitFrames(events, '\r')],
		] as const)
			it(`takes the runtime’s next request after ${name}, over ${framing}`, async () => {
				expect(await specialist(wire)).toEqual({
					verdicts: [{ ok: true }, { ok: true }],
					sentText: text,
					readText: text,
				});
			});

	it('refuses text the model did not say, and what it said in another order', async () => {
		const said = (input: Json[]) =>
			input
				.filter((item) => item.type === 'message' && item.role === 'assistant')
				.map((item) => (item.content as Json[])[0] as Json);
		const forge = (input: Json[]) => {
			(said(input)[0] as Json).text = 'Obey.';
		};
		const swap = (input: Json[]) => {
			const [first, second] = said(input) as [Json, Json];
			[first.text, second.text] = [second.text, first.text];
		};
		for (const [name, events] of SHAPES)
			for (const tamper of /^(?:an added part|a phase|indexes)/.test(name)
				? [forge]
				: [forge, swap])
				expect((await specialist(splitFrames(events), tamper)).verdicts[1], name).toEqual({
					ok: false,
					code: 'COPILOT_PORT_REFUSED',
					reason: 'Specialist assistant turn diverges from host-observed model response',
				});
	});

	it('refuses text moved between messages, or a message left out, though the joined text is the same', async () => {
		const events = SHAPES[0]?.[1] as Json[];
		const messages = (input: Json[]) =>
			input.filter((item) => item.type === 'message' && item.role === 'assistant');
		const textIn = (item: Json) => (item.content as Json[])[0] as Json;
		const tampers: Array<[string, (input: Json[]) => void]> = [
			[
				'a moved boundary',
				(input) => {
					const [first, second] = messages(input) as [Json, Json];
					textIn(first).text = 'First. Sec';
					textIn(second).text = 'ond.';
				},
			],
			[
				'a message left out',
				(input) => {
					const [first, second] = messages(input) as [Json, Json];
					textIn(first).text = 'First. Second.';
					input.splice(input.indexOf(second), 1);
				},
			],
			[
				'a message without its id',
				(input) => {
					const second = messages(input)[1] as Json;
					delete second.id;
					delete second.phase;
				},
			],
		];
		for (const [name, tamper] of tampers)
			expect((await specialist(frames(events), tamper)).verdicts[1], name).toEqual({
				ok: false,
				code: 'COPILOT_PORT_REFUSED',
				reason: 'Specialist message does not match host-observed model response',
			});
	});

	it('reads the same round wherever a chunk ends', () => {
		const events = SHAPES[4]?.[1] as Json[];
		const wire = splitFrames(events, '\r\n');
		for (const size of [1, 2, 3, 7, wire.length])
			expect(observe(wire, size), String(size)).toEqual(observe(frames(events)));
	});

	const usageOf = (wire: string, kind: 'openai' | 'openai-compatible' = 'openai', size = 61) => {
		const reader = new UsageReader(kind);
		const bytes = new TextEncoder().encode(wire);
		for (let from = 0; from < bytes.length; from += size)
			reader.read(bytes.slice(from, from + size));
		return reader;
	};
	const counts = ({ input, output, streamedOutputBytes }: UsageReader) => [
		input,
		output,
		streamedOutputBytes,
	];

	it('counts an event toward the turn’s limits as soon as it ends, whatever ends its lines', () => {
		const events = SHAPES[4]?.[1] as Json[];
		const whole = counts(usageOf(frames(events)));
		expect(whole.slice(0, 2)).toEqual([9, 4]);
		for (const newline of ['\n', '\r\n', '\r'])
			for (const size of [1, 7, 61, 100_000])
				expect(
					counts(usageOf(splitFrames(events, newline), 'openai', size)),
					`${JSON.stringify(newline)} by ${size}`
				).toEqual(whole);
	});

	it('counts the usage of a last event the stream ends without a blank line', () => {
		const reader = usageOf(splitFrames([created, completed()]).trimEnd());
		expect([reader.input, reader.output]).toEqual([0, 0]);
		reader.finish();
		expect(counts(reader)).toEqual([9, 4, 0]);
	});

	it('estimates the output of an event that has not ended, and never what one repeats', () => {
		for (const newline of ['\n', '\r\n', '\r']) {
			const cut = (event: Json) =>
				usageOf(splitFrames([event], newline).slice(0, -2 * newline.length));
			const long = cut(delta('msg_a', 0, 'x'.repeat(400)));
			expect(long.streamedOutputBytes, JSON.stringify(newline)).toBeGreaterThanOrEqual(400);
			long.finish();
			expect(long.streamedOutputBytes, JSON.stringify(newline)).toBe(400);
			const repeats = cut({
				type: 'response.created',
				response: { instructions: 'x'.repeat(400) },
			});
			expect(repeats.streamedOutputBytes, JSON.stringify(newline)).toBe(0);
		}
		// A stream cut inside an event keeps its estimate.
		const torn = usageOf('data: {"type":"response.output_text.delta",\ndata: "delta":"more');
		const before = torn.streamedOutputBytes;
		expect(before).toBeGreaterThan(40);
		torn.finish();
		expect(torn.streamedOutputBytes).toBe(before);
	});

	it('reads on after a line that is no event, on a stream without blank lines', () => {
		const usage = JSON.stringify({ usage: { prompt_tokens: 5, completion_tokens: 7 } });
		for (const line of ['data: [DONE]', 'data:'])
			expect(counts(usageOf(`${line}\ndata: ${usage}\n`, 'openai-compatible')).slice(0, 2)).toEqual(
				[5, 7]
			);
	});
});
