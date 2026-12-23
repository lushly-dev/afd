/**
 * A run's joined text, end to end (phase 5 specification, 3.2 and 4.2; #5545): synthetic provider streams go through
 * a relay's key guard, the kernel's ports, the real TanStack runtime and the panel's client. A key split between a
 * run's requests, between two calls that share an id, or by the panel's length limit never reaches what a person
 * sees, what a command is called with or the reply Loam stores; a run without a key reads exactly as streamed.
 *
 * The hosted relay is the server's own module. The desktop relay is the page's own transport over a stand-in for the
 * Rust host, which checks and guards with the hosted code: Rust's own guard is held to the same answers by the shared
 * fixture `model-run-cases.json`.
 */

import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createInProcessLauncher } from '@lushly-dev/loam-copilot';
import { createCopilotHost, type ModelTransportV1 } from '@lushly-dev/loam-kernel/copilot';
import { SERVER_LIMITS_V1 } from '@lushly-dev/loam-manifest/server';
import { afterEach, describe, expect, it } from 'vitest';
import { CopilotConversation } from '../../../chrome/src/copilot/conversation.js';
import { checkedModelBody, type ModelKind } from '../../../host/src/copilot-body.js';
import { createCopilotModule } from '../../../host/src/copilot-module.js';
import { earlierReply } from '../../../host/src/copilot-stream-calls.js';
import { ModelStreamGuard } from '../../../host/src/copilot-stream-guard.js';
import { createDesktopModelTransport, createHostedModelTransport } from '../../src/copilot.js';

const KEY = 'sk-run-0123456789abcdef';
const HEAD = KEY.slice(0, 9);
const TAIL = KEY.slice(9);
/** The most characters the panel keeps of one event's field (3.2). */
const FIELD = 65_536;
const SESSION = 'cps_0000000000000001';
const KINDS = ['anthropic', 'openai', 'openai-compatible'] as const;
const RELAYS = ['hosted', 'desktop'] as const;

interface Call {
	id: string;
	/** The pieces its arguments stream in. */
	args: string[];
}

/** One request's answer: text pieces, then calls. */
interface Round {
	text?: string[];
	calls?: Call[];
	/** Chat Completions alone: `tool_calls` entries as a server sends them, in place of `calls`. */
	entries?: Record<string, unknown>[];
	/** The answer's own frames, each its `event:` name, if any, and its data, in place of all the rest. */
	sent?: [event: string, data: Record<string, unknown>][];
	/** What its bytes start with. */
	before?: string;
}

const frames = (events: readonly (string | Record<string, unknown>)[]): string =>
	events
		.map((event) =>
			typeof event === 'string'
				? `data: ${event}\n\n`
				: `${typeof event.type === 'string' ? `event: ${event.type}\n` : ''}data: ${JSON.stringify(event)}\n\n`
		)
		.join('');

function anthropicStream(n: number, { text, calls = [] }: Round): string {
	const events: Record<string, unknown>[] = [
		{
			type: 'message_start',
			message: {
				id: `m${n}`,
				type: 'message',
				role: 'assistant',
				model: 'm',
				content: [],
				stop_reason: null,
				usage: { input_tokens: 1, output_tokens: 1 },
			},
		},
	];
	const blocks = [
		...(text
			? [
					{
						content_block: { type: 'text', text: '' },
						deltas: text.map((piece) => ({ type: 'text_delta', text: piece })),
					},
				]
			: []),
		...calls.map(({ id, args }) => ({
			content_block: { type: 'tool_use', id, name: 'note-list', input: {} },
			deltas: args.map((piece) => ({ type: 'input_json_delta', partial_json: piece })),
		})),
	];
	blocks.forEach(({ content_block, deltas }, index) => {
		events.push({ type: 'content_block_start', index, content_block });
		for (const delta of deltas) events.push({ type: 'content_block_delta', index, delta });
		events.push({ type: 'content_block_stop', index });
	});
	events.push(
		{
			type: 'message_delta',
			delta: { stop_reason: calls.length > 0 ? 'tool_use' : 'end_turn', stop_sequence: null },
			usage: { output_tokens: 5 },
		},
		{ type: 'message_stop' }
	);
	return frames(events);
}

function chatStream({ text = [], calls = [], entries = [] }: Round): string {
	const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null) => ({
		id: 'c',
		object: 'chat.completion.chunk',
		created: 1,
		model: 'm',
		choices: [{ index: 0, delta, finish_reason }],
	});
	return frames([
		...text.map((content) => chunk({ role: 'assistant', content })),
		...calls.flatMap(({ id, args }, index) => [
			chunk({
				tool_calls: [
					{ index, id, type: 'function', function: { name: 'note-list', arguments: '' } },
				],
			}),
			...args.map((piece) => chunk({ tool_calls: [{ index, function: { arguments: piece } }] })),
		]),
		...entries.map((entry) => chunk({ tool_calls: [entry] })),
		chunk({}, calls.length + entries.length > 0 ? 'tool_calls' : 'stop'),
		'[DONE]',
	]);
}

function responsesStream(n: number, { text, calls = [] }: Round): string {
	const events: Record<string, unknown>[] = [
		{ type: 'response.created', response: { id: `r${n}`, output: [] } },
	];
	const output: Record<string, unknown>[] = [];
	if (text) {
		const id = `msg_${n}`;
		const at = { item_id: id, output_index: 0, content_index: 0 };
		const message = { type: 'message', role: 'assistant', id };
		const item = {
			...message,
			status: 'completed',
			content: [{ type: 'output_text', text: text.join(''), annotations: [] }],
		};
		events.push(
			{
				type: 'response.output_item.added',
				output_index: 0,
				item: { ...message, content: [] },
			},
			{
				type: 'response.content_part.added',
				...at,
				part: { type: 'output_text', text: '', annotations: [] },
			},
			...text.map((delta) => ({ type: 'response.output_text.delta', ...at, delta })),
			{ type: 'response.output_item.done', output_index: 0, item }
		);
		output.push(item);
	}
	for (const { id: call_id, args } of calls) {
		const output_index = output.length;
		const id = `fc_${n}_${output_index}`;
		const item = {
			type: 'function_call',
			id,
			call_id,
			name: 'note-list',
			arguments: args.join(''),
		};
		events.push(
			{ type: 'response.output_item.added', output_index, item: { ...item, arguments: '' } },
			...args.map((delta) => ({
				type: 'response.function_call_arguments.delta',
				item_id: id,
				output_index,
				delta,
			})),
			{ type: 'response.output_item.done', output_index, item }
		);
		output.push(item);
	}
	events.push({
		type: 'response.completed',
		response: {
			id: `r${n}`,
			status: 'completed',
			output,
			usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
		},
	});
	return frames(events);
}

function stream(kind: ModelKind, n: number, { before = '', ...round }: Round): string {
	if (before) return before + stream(kind, n, round);
	if (round.sent)
		return round.sent
			.map(([event, data]) => `${event && `event: ${event}\n`}data: ${JSON.stringify(data)}\n\n`)
			.join('');
	if (kind === 'anthropic') return anthropicStream(n, round);
	return kind === 'openai' ? responsesStream(n, round) : chatStream(round);
}

const realFetch = globalThis.fetch;
const servers: Server[] = [];
afterEach(async () => {
	globalThis.fetch = realFetch;
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		await new Promise((done) => server.close(done));
	}
});

/** The hosted server's own model route, its provider answered by `provide`. */
async function hostedRelay(kind: ModelKind, provide: () => string): Promise<ModelTransportV1> {
	const local: typeof fetch = async (url, init) =>
		String(url).startsWith('http://127.0.0.1')
			? realFetch(url, init)
			: new Response(provide(), { status: 200 });
	globalThis.fetch = local;
	const endpoint = kind === 'openai-compatible' ? { endpoint: 'https://compat.invalid/v1/' } : {};
	const handler = createCopilotModule({
		providers: [{ id: 'p', kind, model: 'm', key: KEY, ...endpoint }],
	}).register({
		origin: 'https://loam.invalid',
		base: '/',
		workspace: 'w',
		limits: { ...SERVER_LIMITS_V1 },
		sessionPrincipal: async () => ({
			ok: true,
			principal: { person: 'u', role: 'member', digest: '' },
		}),
		callAs: async () => {
			throw new Error('No command is called through the module here');
		},
	} as never);
	const server = createServer((incoming, outgoing) => void handler(incoming, outgoing, '/model'));
	servers.push(server);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return createHostedModelTransport({
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
		person: () => 'u',
		refreshSession() {},
		fetch: local,
	});
}

/** The page's desktop transport over a stand-in for the Rust host's `model_send`. */
function desktopRelay(kind: ModelKind, provide: () => string): ModelTransportV1 {
	const page = new EventTarget();
	const emit = (detail: Record<string, unknown>) =>
		page.dispatchEvent(new CustomEvent('loam:model', { detail }));
	const invoke = async (command: string, args?: Record<string, unknown>) => {
		if (command !== 'model_send') return null;
		const id = args?.stream as number;
		const body = checkedModelBody(kind, 'm', args?.body);
		if (!body) throw 'MODEL_BODY_REFUSED';
		emit({ stream: id, status: 200 });
		const guard = new ModelStreamGuard(KEY, undefined, earlierReply(kind, body));
		for (const step of [guard.take(provide()), guard.finish()]) {
			if (step.kind !== 'emit') {
				const code = step.kind === 'limit' ? 'MODEL_STREAM_LIMIT' : 'MODEL_STREAM_REFUSED';
				emit({ stream: id, done: true, status: 502, code });
				return id;
			}
			emit({ stream: id, chunk: step.text });
		}
		emit({ stream: id, done: true, status: 200 });
		return id;
	};
	return createDesktopModelTransport(page as unknown as Window, invoke as never);
}

interface Outcome {
	reply: string;
	state: string;
	failure?: { code: string };
}

interface Drawn {
	text: string;
	calls: { id: string; args: string }[];
}

/** One person's message, answered by `rounds`, one a request. */
async function run(relay: (typeof RELAYS)[number], kind: ModelKind, rounds: readonly Round[]) {
	let requests = 0;
	const provide = () => {
		const n = requests;
		requests += 1;
		return stream(kind, n, rounds[n] ?? { text: ['No more rounds'] });
	};
	const transport =
		relay === 'hosted' ? await hostedRelay(kind, provide) : desktopRelay(kind, provide);
	const launcher = createInProcessLauncher();
	const host = createCopilotHost({ launcher, transport });
	const inputs: unknown[] = [];
	let settle: (outcome: Outcome) => void = () => {};
	const settled = new Promise<Outcome>((resolve) => {
		settle = resolve;
	});
	const agent = {
		listCommands: async () => [
			{
				name: 'note-list',
				description: 'Lists notes',
				inputSchema: { type: 'object', properties: {} },
			},
		],
		call: async (_name: string, input: unknown) => {
			inputs.push(input);
			return { success: true, data: {} };
		},
		refuse: async () => ({ success: false }),
		unit: async () => ({}),
		confirmation: async () => ({}),
		composing: () => undefined,
	};
	const kernel = {
		async call(name: string, input: { text: string }) {
			if (name === 'copilot-session-start')
				return { success: true, data: { session: { id: SESSION } } };
			if (name === 'copilot-message-send')
				host.start({
					session: { id: SESSION },
					turn: 1,
					runId: host.takeRunId(SESSION),
					provider: { id: 'p', kind, model: 'm' },
					history: [],
					text: input.text,
					signal: new AbortController().signal,
					settle,
					agent,
				} as never);
			return { success: true, data: { turn: { seq: 1 } } };
		},
	};
	/** Every state the panel drew: a person reads each one, not only the last. */
	const drawn: Drawn[] = [];
	const conversation = new CopilotConversation(kernel as never, host, {
		messages(messages) {
			const parts = messages
				.filter((message) => message.role === 'assistant')
				.flatMap((message) => message.parts);
			drawn.push({
				text: parts.map((part) => (part.type === 'text' ? part.content : '')).join(''),
				calls: parts.flatMap((part) =>
					part.type === 'tool-call' ? [{ id: part.id, args: part.arguments }] : []
				),
			});
		},
		status() {},
		notice() {},
	});
	await conversation.submit('go');
	const outcome = await settled;
	// The panel's client still draws after both: the run is over once it has drawn nothing for five turns of a timer.
	for (let quiet = 0; quiet < 5; quiet += 1) {
		const before = drawn.length;
		await new Promise((turn) => setTimeout(turn, 10));
		if (drawn.length !== before) quiet = -1;
	}
	launcher.reset();
	return {
		outcome,
		drawn,
		last: drawn.at(-1) as Drawn,
		inputs,
		requests,
	};
}

type Ran = Awaited<ReturnType<typeof run>>;

function expectNoKey({ outcome, drawn, inputs }: Ran): void {
	expect(outcome.reply.includes(KEY), 'the stored reply has the key').toBe(false);
	expect(
		drawn.some(
			({ text, calls }) => text.includes(KEY) || calls.some(({ args }) => args.includes(KEY))
		),
		'the panel drew the key'
	).toBe(false);
	expect(JSON.stringify(inputs).includes(KEY), 'a command was called with the key').toBe(false);
}

function expectRefused(ran: Ran): void {
	expectNoKey(ran);
	expect(ran.outcome).toMatchObject({
		state: 'failed',
		failure: { code: 'MODEL_STREAM_REFUSED' },
	});
}

const NONE: Call = { id: 'c1', args: ['{}'] };

const tool = (id: string) => ({ type: 'tool_use', id, name: 'note-list', input: {} });
const opened = (index: number, content_block: Record<string, unknown>): [string, object] => [
	'content_block_start',
	{ type: 'content_block_start', index, content_block },
];
const added = (index: number, delta: Record<string, unknown>): [string, object] => [
	'content_block_delta',
	{ type: 'content_block_delta', index, delta },
];
const closed = (index: number): [string, object] => [
	'content_block_stop',
	{ type: 'content_block_stop', index },
];
const chat = (delta: unknown, finish_reason: string | null = null) => ({
	index: 0,
	delta,
	finish_reason,
});

/** An answer in the provider's own frames, between the frames that open and end it. */
function sent(kind: 'anthropic' | 'openai-compatible', events: [string, object][]): Round {
	const all: [string, object][] =
		kind === 'anthropic'
			? [
					[
						'message_start',
						{ type: 'message_start', message: { id: 'm', model: 'm', usage: { input_tokens: 1 } } },
					],
					...events,
					[
						'message_delta',
						{
							type: 'message_delta',
							delta: { stop_reason: 'tool_use' },
							usage: { output_tokens: 1 },
						},
					],
					['message_stop', { type: 'message_stop' }],
				]
			: [...events, ['message', { id: 'c', model: 'm', choices: [chat({}, 'stop')] }]];
	return { sent: all as Round['sent'] };
}

for (const relay of RELAYS) {
	describe(`calls the runtime places itself, through the ${relay} relay (#5545)`, () => {
		const name = 'note-list';
		const shapes: Record<string, Record<string, unknown>[]> = {
			'after a call that names no index': [
				{ index: 0, id: 'c1', function: { name } },
				{ id: 'c2', function: { name, arguments: `{"q":"${HEAD}` } },
				{ index: 0, function: { arguments: '{}' } },
				{ index: 1, function: { arguments: `${TAIL}"}` } },
			],
			'before their call is named': [
				{ index: 0, id: 'c1', function: { name } },
				{ id: 'c2', function: { arguments: `{"q":"${HEAD}` } },
				{ index: 1, function: { name, arguments: `${TAIL}"}` } },
			],
			'around a call that is never named': [
				{ index: 0, id: 'c1', function: { name, arguments: `{"q":"${HEAD}` } },
				{ index: 1, id: 'c1', function: { arguments: '{}' } },
				{ index: 2, id: 'c1', function: { name, arguments: `${TAIL}"}` } },
			],
		};
		for (const [where, entries] of Object.entries(shapes))
			it(`refuses a key split ${where}`, async () => {
				expectRefused(await run(relay, 'openai-compatible', [{ entries }]));
			});
	});

	describe(`what the runtime reads and passes over, through the ${relay} relay (#5545)`, () => {
		const first: Round = { text: [HEAD], calls: [NONE] };
		const start = opened(0, { type: 'text', text: '' });
		const tail = added(0, { type: 'text_delta', text: TAIL });
		const texts: Record<string, [string, object][]> = {
			'the text a block opens with': [opened(0, { type: 'text', text: 'zz' }), tail],
			'the text of another kind of piece': [
				start,
				added(0, { type: 'citations_delta', text: 'zz' }),
				tail,
			],
			'a frame of an event it does not know': [
				start,
				[
					'note',
					{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'z' } },
				],
				tail,
			],
			'a frame that names no event': [
				start,
				['', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'z' } }],
				tail,
			],
		};
		for (const [what, events] of Object.entries(texts)) {
			it(`refuses a key split between two requests by ${what}`, async () => {
				expectRefused(await run(relay, 'anthropic', [first, sent('anthropic', events)]));
			});

			it(`refuses a key split within an answer by ${what}`, async () => {
				const before: [string, object][] = [
					opened(1, { type: 'text', text: '' }),
					added(1, { type: 'text_delta', text: HEAD }),
					closed(1),
				];
				expectRefused(await run(relay, 'anthropic', [sent('anthropic', [...before, ...events])]));
			});
		}

		it('refuses a key split between arguments a list and a text hold, anthropic', async () => {
			const events = [
				opened(0, tool('c1')),
				added(0, { type: 'input_json_delta', partial_json: `{"q":"${HEAD}` }),
				added(0, { type: 'input_json_delta', partial_json: [`${TAIL}"}`] }),
				closed(0),
			];
			expectRefused(await run(relay, 'anthropic', [sent('anthropic', events)]));
		});

		const call = (entry: Record<string, unknown>): [string, object] => [
			'message',
			{ id: 'c', model: 'm', choices: [chat({ tool_calls: [entry] })] },
		];
		const name = 'note-list';

		it('refuses a key split between arguments a list and a text hold, openai-compatible', async () => {
			const events = [
				call({ index: 0, id: 'c1', function: { name, arguments: `{"q":"${HEAD}` } }),
				call({ index: 0, function: { arguments: [`${TAIL}"}`] } }),
			];
			expectRefused(await run(relay, 'openai-compatible', [sent('openai-compatible', events)]));
		});

		it('refuses a key split by choices that are not a list', async () => {
			const events: [string, object][] = [
				['message', { id: 'c', model: 'm', choices: [chat({ content: HEAD })] }],
				['message', { id: 'c', model: 'm', choices: { 0: chat({ content: TAIL }) } }],
			];
			expectRefused(await run(relay, 'openai-compatible', [sent('openai-compatible', events)]));
		});

		it('keeps the text of an event of any name, openai-compatible', async () => {
			const events: [string, object][] = [HEAD, 'zz', TAIL].map((content, n) => [
				n === 1 ? 'thread.note' : '',
				{ id: 'c', model: 'm', choices: [chat({ content })] },
			]);
			const ran = await run(relay, 'openai-compatible', [sent('openai-compatible', events)]);
			expect(ran.outcome).toMatchObject({ state: 'done', reply: `${HEAD}zz${TAIL}` });
		});

		it('refuses a call that takes the id of an earlier request’s once it is announced', async () => {
			const ran = await run(relay, 'openai-compatible', [
				{ entries: [{ index: 0, id: 'c1', function: { name, arguments: `{"q":"${HEAD}` } }] },
				{
					entries: [
						{ index: 0, id: 'c2', function: { name, arguments: '' } },
						{ index: 0, id: 'c1', function: { arguments: `${TAIL}"}` } },
					],
				},
			]);
			expectRefused(ran);
		});
	});

	for (const kind of KINDS) {
		describe(`a run through the ${relay} relay, ${kind} (#5545)`, () => {
			it('refuses a key split between the text of two requests', async () => {
				const ran = await run(relay, kind, [
					{ text: ['Look ', HEAD], calls: [NONE] },
					{ text: [TAIL, ' done'] },
				]);
				expectRefused(ran);
				expect(ran.outcome.reply).toBe(`Look ${HEAD}`);
			});

			it('refuses a key split by an answer that starts with byte order marks', async () => {
				// Each decoder on the way drops one, so the guard must not read past a frame the runtime reads.
				for (const marks of [2, 3, 4]) {
					const before = '\u{feff}'.repeat(marks);
					const ran = await run(relay, kind, [
						{ text: [HEAD], calls: [NONE] },
						{ before, text: [TAIL] },
					]);
					expectRefused(ran);
				}
			});

			it('reads an answer that starts with one byte order mark', async () => {
				const ran = await run(relay, kind, [{ before: '\u{feff}', text: ['Hello ', 'there'] }]);
				expect(ran.outcome).toMatchObject({ state: 'done', reply: 'Hello there' });
			});

			it('refuses a key split across three requests', async () => {
				const ran = await run(relay, kind, [
					{ text: [HEAD], calls: [NONE] },
					{ text: [TAIL.slice(0, 5)], calls: [{ ...NONE, id: 'c2' }] },
					{ text: [TAIL.slice(5)] },
				]);
				expectRefused(ran);
				expect(ran.requests).toBe(3);
			});

			it('keeps the arguments of an id a later request uses again apart', async () => {
				const ran = await run(relay, kind, [
					{ calls: [{ id: 'c1', args: [`{"q":"${HEAD}"}`] }] },
					{ calls: [{ id: 'c1', args: [`{"q":"${TAIL}"}`] }] },
					{ text: ['ok'] },
				]);
				expectNoKey(ran);
				expect(ran.outcome).toMatchObject({ state: 'done', reply: 'ok' });
				expect(ran.last.calls).toEqual([
					{ id: 'c1', args: `{"q":"${HEAD}"}` },
					{ id: 'c1', args: `{"q":"${TAIL}"}` },
				]);
				expect(ran.inputs).toEqual([{ q: HEAD }, { q: TAIL }]);
			});

			it('refuses a key split between two calls of one request that share an id', async () => {
				expectRefused(
					await run(relay, kind, [
						{
							calls: [
								{ id: 'c1', args: [`{"q":"${HEAD}`] },
								{ id: 'c1', args: [`${TAIL}"}`] },
							],
						},
					])
				);
			});

			it('refuses a key split around another call by two that share an id', async () => {
				expectRefused(
					await run(relay, kind, [
						{
							calls: [
								{ id: 'c1', args: [`{"q":"${HEAD}`] },
								{ id: 'c2', args: ['{}'] },
								{ id: 'c1', args: [`${TAIL}"}`] },
							],
						},
					])
				);
			});

			it('never joins the text on each side of the panel’s length limit', async () => {
				const text = ['a'.repeat(FIELD - HEAD.length) + HEAD, 'zz', TAIL, ' done'];
				const ran = await run(relay, kind, [{ text: [`${text[0]}${text[1]}`, ...text.slice(2)] }]);
				expectNoKey(ran);
				// The Responses grammar refuses a piece this long; the others draw it whole.
				if (kind === 'openai') return expectRefused(ran);
				expect(ran.outcome.state).toBe('done');
				expect(ran.last.text === text.join(''), 'the text is drawn whole').toBe(true);
				expect(ran.outcome.reply === text[0], 'the reply is its first 65,536').toBe(true);
			});

			it('never joins the arguments on each side of the panel’s length limit', async () => {
				const open = '{"q":"';
				const first = `${open}${'a'.repeat(FIELD - open.length - HEAD.length)}${HEAD}zz`;
				const ran = await run(relay, kind, [
					{ calls: [{ id: 'c1', args: [first, `${TAIL}"}`] }] },
					{ text: ['ok'] },
				]);
				expectNoKey(ran);
				if (kind === 'openai') return expectRefused(ran);
				expect(ran.outcome).toMatchObject({ state: 'done', reply: 'ok' });
				expect(ran.last.calls[0]?.args === `${first}${TAIL}"}`, 'drawn whole').toBe(true);
			});

			it('leaves a run without the key as it streamed', async () => {
				const ran = await run(relay, kind, [
					{
						text: ['Reading ', `the notes that start ${HEAD}`],
						calls: [
							{ id: 'c1', args: ['{"q":', '"first"}'] },
							{ id: 'c2', args: ['{"q":"second"}'] },
						],
					},
					{ text: [', then more. '], calls: [{ id: 'c3', args: ['{"q":"third"}'] }] },
					{ text: ['All ', 'read.'] },
				]);
				const reply = `Reading the notes that start ${HEAD}, then more. All read.`;
				expect(ran.outcome).toMatchObject({ state: 'done', reply });
				expect(ran.last).toEqual({
					text: reply,
					calls: [
						{ id: 'c1', args: '{"q":"first"}' },
						{ id: 'c2', args: '{"q":"second"}' },
						{ id: 'c3', args: '{"q":"third"}' },
					],
				});
				expect(ran.inputs).toEqual([{ q: 'first' }, { q: 'second' }, { q: 'third' }]);
			});
		});
	}
}
