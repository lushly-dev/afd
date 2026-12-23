import type { CommandResult, JournalEntry } from '@lushly-dev/afd-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	createFixturePorts,
	createSteppingClock,
	createTestKernel,
	probeDefinition,
	probeDeployment,
	probeViewManifest,
} from '../testing.js';
import type { FrameAdmit, HandlerFrame, KernelPorts, LoamKernel } from '../types.js';
import { HANDLER_CALL_TIMEOUT_MS, HANDLER_READY_TIMEOUT_MS } from './index.js';

const kernels: LoamKernel[] = [];
afterEach(async () => {
	vi.useRealTimers();
	await Promise.all(kernels.splice(0).map((kernel) => kernel.dispose()));
});

const SANDBOX = 'https://sandbox.loam.test';
const HANDLERS = '<!doctype html><title>Handlers</title>';
const entry = { instance: 'probev', app: 'probev', package: 'apps/probev/' };

function ports(overrides: Partial<KernelPorts> = {}) {
	return {
		...createFixturePorts({
			'apps/probev/': {
				manifest: probeViewManifest(),
				definition: probeDefinition('probev'),
				files: { 'handlers.html': HANDLERS, 'main.html': '<!doctype html><h1>Probe</h1>' },
			},
		}),
		...overrides,
	};
}

async function boot(portsGiven: KernelPorts = ports()) {
	const { kernel, journal } = await createTestKernel({
		deployment: probeDeployment([entry], SANDBOX),
		ports: portsGiven,
		clock: createSteppingClock(),
	});
	kernels.push(kernel);
	return { kernel, journal };
}

/** A frame whose every answer the test decides. */
function fakeFrame(overrides: Partial<HandlerFrame> = {}): HandlerFrame & {
	ask?: (method: string, params: unknown) => Promise<unknown>;
	closed: number;
} {
	const frame = {
		closed: 0,
		ready: Promise.resolve(probeViewCommands()),
		call: () => Promise.resolve({ success: true, data: {} } as CommandResult),
		onRequest(handler: (method: string, params: unknown) => Promise<unknown>) {
			frame.ask = handler;
		},
		close() {
			frame.closed++;
		},
		...overrides,
	} as HandlerFrame & {
		ask?: (method: string, params: unknown) => Promise<unknown>;
		closed: number;
	};
	return frame;
}

const probeViewCommands = () => (probeViewManifest().commands ?? []).map((command) => command.name);

describe('the handler frame (6.3, D61)', () => {
	it('opens lazily, once, from `view.handlers`, and runs the same definition', async () => {
		const given = ports();
		const html: string[] = [];
		const opener = given.openHandlerFrame;
		given.openHandlerFrame = (instance, text) => {
			html.push(text);
			return opener(instance, text);
		};
		const { kernel } = await boot(given);
		expect(given.framesOpened).toEqual([]);
		expect((await kernel.call('app-get', { instance: 'probev' })).data).toMatchObject({
			kind: 'view',
			trust: 'sandboxed',
			trustLine: 'Sandboxed: its grants are enforced.',
		});
		const noted = await kernel.call<{ key: string; greeting: string | null }>('probev-note', {
			text: 'one',
		});
		expect(noted.success).toBe(true);
		const listed = await kernel.call<{ items: unknown[] }>('probev-list');
		expect(listed.data?.items).toHaveLength(1);
		expect(given.framesOpened).toEqual(['probev']);
		expect(html).toEqual([HANDLERS]);
	});

	it("passes the instance's gate as openHandlerFrame's third argument, refusing notifications and requests (phase 4's section 11)", async () => {
		const given = ports();
		const opener = given.openHandlerFrame;
		const admits: Array<FrameAdmit | undefined> = [];
		given.openHandlerFrame = (instance, text, admit) => {
			admits.push(admit);
			return opener(instance, text, admit);
		};
		const { kernel, journal } = await boot(given);
		expect((await kernel.call('probev-list')).success).toBe(true);
		const admit = admits[0] as FrameAdmit;
		expect(typeof admit).toBe('function');
		expect(admit({ jsonrpc: '2.0', method: 'notifications/message', params: { data: 'hi' } })).toBe(
			undefined
		);
		const pad = 'x'.repeat(1_048_576);
		// A notification over messageBytes: refused, so the channel drops it, and counted.
		expect(
			admit({ jsonrpc: '2.0', method: 'notifications/message', params: { data: pad } })
		).toMatchObject({ code: 'INPUT_TOO_LARGE', rpcCode: -32602, details: { limit: 1_048_576 } });
		// A request over it, refused, and a value with no JSON form, over every limit.
		expect(
			admit({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'probev-list', pad } })
		).toMatchObject({ code: 'INPUT_TOO_LARGE' });
		expect(
			admit({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'probev-list', n: 1n } })
		).toMatchObject({ code: 'VALIDATION_ERROR', rpcCode: -32602 });
		// Concurrent `void guard.refuse(...)` calls hash and append independently (#1669), so check as an unordered set.
		const byKey = (pair: [unknown, unknown]) => JSON.stringify(pair);
		const expected: Array<[unknown, unknown]> = (
			[
				[{ command: 'notifications/message', limit: 'messageBytes', bound: 1_048_576 }, 'probev'],
				[{ command: 'probev-list', limit: 'messageBytes', bound: 1_048_576 }, 'probev'],
				[
					{ command: 'probev-list', limit: 'messageBytes', bound: 1_048_576, reason: 'json' },
					'probev',
				],
			] as Array<[unknown, unknown]>
		).sort((a, b) => byKey(a).localeCompare(byKey(b)));
		await expect
			.poll(async () =>
				(await journal.read())
					.filter((entry) => entry.command === 'app-limit-refuse')
					.map((entry): [unknown, unknown] => [entry.input, entry.context?.caller])
					.sort((a, b) => byKey(a).localeCompare(byKey(b)))
			)
			.toEqual(expected);
	});

	it('records all concurrent app-limit-refuse entries even when journal appends complete in reverse order (#1669)', async () => {
		const given = ports();
		const opener = given.openHandlerFrame;
		const admits: Array<FrameAdmit | undefined> = [];
		given.openHandlerFrame = (instance, text, admit) => {
			admits.push(admit);
			return opener(instance, text, admit);
		};
		const { kernel, journal } = await boot(given);
		expect((await kernel.call('probev-list')).success).toBe(true);
		const origAppend = journal.append.bind(journal);
		let refusedSeen = 0;
		journal.append = async (record) => {
			if (record.command === 'app-limit-refuse') {
				const order = ++refusedSeen;
				// Delay earlier refusals longer so the third appends first and the first appends last.
				await new Promise((resolve) => setTimeout(resolve, (4 - order) * 10));
			}
			return origAppend(record);
		};
		const admit = admits[0] as FrameAdmit;
		const pad = 'x'.repeat(1_048_576);
		admit({ jsonrpc: '2.0', method: 'notifications/message', params: { data: pad } });
		admit({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'probev-list', pad } });
		admit({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'probev-list', n: 1n } });
		const byKey = (pair: [unknown, unknown]) => JSON.stringify(pair);
		const expected: Array<[unknown, unknown]> = (
			[
				[{ command: 'notifications/message', limit: 'messageBytes', bound: 1_048_576 }, 'probev'],
				[{ command: 'probev-list', limit: 'messageBytes', bound: 1_048_576 }, 'probev'],
				[
					{ command: 'probev-list', limit: 'messageBytes', bound: 1_048_576, reason: 'json' },
					'probev',
				],
			] as Array<[unknown, unknown]>
		).sort((a, b) => byKey(a).localeCompare(byKey(b)));
		await expect
			.poll(async () =>
				(await journal.read())
					.filter((entry) => entry.command === 'app-limit-refuse')
					.map((entry): [unknown, unknown] => [entry.input, entry.context?.caller])
					.sort((a, b) => byKey(a).localeCompare(byKey(b)))
			)
			.toEqual(expected);
	});

	it('gives a frame one clock reading and one random seed, on the tape', async () => {
		const { kernel, journal } = await boot();
		await kernel.call('probev-note', { text: 'one' });
		const recorded = (await journal.read()).at(-1) as JournalEntry;
		expect(recorded.tape?.random).toHaveLength(1);
		const key = (recorded.result.data as { key: string }).key;
		expect(recorded.tape?.clock).toContain(Number(key.replace('note-', '')));
	});

	it('runs nested queries and refuses nested mutations through the broker', async () => {
		const { kernel, journal } = await boot();
		expect((await kernel.call<{ count: number }>('probev-count')).data?.count).toBe(0);
		expect((await kernel.call<{ refused: string }>('probev-sneak')).data?.refused).toBe(
			'NESTED_MUTATION_REFUSED'
		);
		expect((await kernel.call<{ refused: string }>('probev-peek')).data?.refused).toBe(
			'CALL_NOT_GRANTED'
		);
		const entries = await journal.read();
		expect(entries.find((recorded) => recorded.command === 'probev-list')?.context?.parent).toBe(
			entries.find((recorded) => recorded.command === 'probev-count')?.traceId
		);
	});

	it('refuses a frame request outside a call in flight', async () => {
		const frame = fakeFrame();
		const { kernel, journal } = await boot(
			ports({ openHandlerFrame: () => Promise.resolve(frame) })
		);
		await kernel.call('probev-list');
		const before = (await journal.read()).length;
		await expect(
			frame.ask?.('dev.loam/store', { callId: 'old', op: 'put', key: 'a', value: 1 })
		).rejects.toMatchObject({ code: 'HANDLER_NO_CALL', details: { rpcCode: -32600 } });
		await expect(
			frame.ask?.('tools/call', { name: 'probev-list', arguments: {} })
		).rejects.toMatchObject({ code: 'HANDLER_NO_CALL' });
		await expect(frame.ask?.('other/method', {})).rejects.toMatchObject({
			details: { rpcCode: -32601 },
		});
		expect(await journal.read()).toHaveLength(before);
	});

	it('refuses the store with -32601 without the grant', async () => {
		const manifest = { ...probeViewManifest(), grants: [] };
		manifest.commands = manifest.commands?.map((command) => ({
			...command,
			effects: ['plugin-state'],
		})) as typeof manifest.commands;
		const frame = fakeFrame();
		const given = createFixturePorts({
			'apps/probev/': { manifest, files: { 'handlers.html': HANDLERS } },
		});
		given.openHandlerFrame = () => Promise.resolve(frame);
		const { kernel } = await boot(given);
		await kernel.call('probev-list');
		await expect(
			frame.ask?.('dev.loam/store', { callId: 'any', op: 'get', key: 'a' })
		).rejects.toMatchObject({ details: { rpcCode: -32601 } });
	});

	it('refuses a command its visibility hides from the app, with -32602', async () => {
		const manifest = probeViewManifest();
		manifest.commands = manifest.commands?.map((command) =>
			command.name === 'probev-list'
				? { ...command, tool_meta: { ui: { visibility: ['model'] } } }
				: command.name === 'probev-note'
					? { ...command, tool_meta: { ui: { visibility: ['app'] } } }
					: command
		) as typeof manifest.commands;
		let answer: unknown;
		const frame = fakeFrame({
			async call({ callId }, _signal, onRequest) {
				answer = await onRequest?.('tools/call', {
					name: 'probev-list',
					arguments: {},
					_meta: { 'dev.loam/call': callId },
				}).catch((refusal: unknown) => refusal);
				return { success: true, data: {} };
			},
		});
		const given = createFixturePorts({
			'apps/probev/': { manifest, files: { 'handlers.html': HANDLERS } },
		});
		given.openHandlerFrame = () => Promise.resolve(frame);
		const { kernel } = await boot(given);
		await kernel.call('probev-count');
		expect(answer).toMatchObject({ details: { rpcCode: -32602 } });
		// Hidden from the model: not the agent's.
		expect(kernel.agent.listCommands().map((command) => command.name)).not.toContain('probev-note');
	});

	it('answers a frame that never reports ready, then opens it again', async () => {
		vi.useFakeTimers();
		const never = fakeFrame({ ready: new Promise(() => {}) });
		const good = fakeFrame();
		const frames = [never, good];
		const { kernel } = await boot(
			ports({ openHandlerFrame: () => Promise.resolve(frames.shift() as HandlerFrame) })
		);
		const pending = kernel.call('probev-list');
		await vi.advanceTimersByTimeAsync(HANDLER_READY_TIMEOUT_MS + 1);
		const result = await pending;
		expect(result.error?.code).toBe('HANDLER_READY_TIMEOUT');
		expect(result.error?.retryable).toBe(true);
		expect(never.closed).toBe(1);
		expect((await kernel.call('probev-list')).success).toBe(true);
	});

	it('answers a call unanswered in time, discards the frame and re-creates it', async () => {
		vi.useFakeTimers();
		const slow = fakeFrame({ call: () => new Promise(() => {}) });
		const good = fakeFrame();
		const frames = [slow, good];
		const opened: string[] = [];
		const { kernel } = await boot(
			ports({
				openHandlerFrame: (instance) => {
					opened.push(instance);
					return Promise.resolve(frames.shift() as HandlerFrame);
				},
			})
		);
		const pending = kernel.call('probev-list');
		await vi.advanceTimersByTimeAsync(HANDLER_CALL_TIMEOUT_MS + 1);
		expect((await pending).error?.code).toBe('HANDLER_TIMEOUT');
		expect(slow.closed).toBe(1);
		expect((await kernel.call('probev-list')).success).toBe(true);
		expect(opened).toHaveLength(2);
	});

	it('does not close the replacement frame when an older call times out', async () => {
		vi.useFakeTimers();
		const first = fakeFrame({ call: () => new Promise(() => {}) });
		const second = fakeFrame({ call: () => new Promise(() => {}) });
		const frames = [first, second];
		const { kernel } = await boot(
			ports({ openHandlerFrame: () => Promise.resolve(frames.shift() as HandlerFrame) })
		);
		const earliest = kernel.call('probev-list');
		await vi.advanceTimersByTimeAsync(HANDLER_CALL_TIMEOUT_MS / 2);
		const stale = kernel.call('probev-list');
		await vi.advanceTimersByTimeAsync(HANDLER_CALL_TIMEOUT_MS / 2 + 1);
		await earliest;
		expect(first.closed).toBe(1);
		const current = kernel.call('probev-list');
		await vi.advanceTimersByTimeAsync(HANDLER_CALL_TIMEOUT_MS / 2 + 1);
		await stale;
		expect(second.closed).toBe(0);
		await vi.advanceTimersByTimeAsync(HANDLER_CALL_TIMEOUT_MS);
		await current;
		expect(second.closed).toBe(1);
	});

	it('refuses malformed frame requests with -32602, and names no value', async () => {
		let answers: unknown[] = [];
		const frame = fakeFrame({
			async call({ callId }, _signal, onRequest) {
				const ask = (method: string, params: Record<string, unknown>) =>
					(onRequest as NonNullable<typeof onRequest>)(method, { callId, ...params }).catch(
						(refusal: unknown) => refusal
					);
				answers = await Promise.all([
					ask('dev.loam/store', { op: 'put', key: 5, value: 1 }),
					ask('dev.loam/store', { op: 'wipe', key: 'a' }),
					ask('dev.loam/store', { op: 'list', prefix: 5 }),
					ask('tools/call', { name: { toString: 1 }, _meta: { 'dev.loam/call': callId } }),
				]);
				return { success: true, data: {} };
			},
		});
		const { kernel } = await boot(ports({ openHandlerFrame: () => Promise.resolve(frame) }));
		await kernel.call('probev-list');
		expect(answers).toHaveLength(4);
		for (const answer of answers) expect(answer).toMatchObject({ details: { rpcCode: -32602 } });
	});

	it('refuses any request that says who is calling, as the view is refused (#5639)', async () => {
		let answers: unknown[] = [];
		const frame = fakeFrame({
			async call(_call, _signal, onRequest) {
				const ask = (method: string, params: Record<string, unknown>) =>
					(onRequest as NonNullable<typeof onRequest>)(method, params).catch(
						(refusal: unknown) => refusal
					);
				answers = await Promise.all([
					ask('tools/call', { name: 'probev-count', _meta: { 'dev.loam/account': {} } }),
					ask('dev.loam/store', { op: 'list', _meta: { 'dev.loam/callingApp': {} } }),
				]);
				return { success: true, data: {} };
			},
		});
		const { kernel } = await boot(ports({ openHandlerFrame: () => Promise.resolve(frame) }));
		await kernel.call('probev-list');
		expect(answers).toHaveLength(2);
		for (const answer of answers)
			expect(answer).toMatchObject({ code: 'VIEW_CALL_REFUSED', details: { rpcCode: -32602 } });
	});

	it('refuses a result that is not a CommandResult', async () => {
		const answers: unknown[] = [{ nope: true }, { success: false }, 'text'];
		const frame = fakeFrame({ call: () => Promise.resolve(answers.shift() as CommandResult) });
		const { kernel } = await boot(ports({ openHandlerFrame: () => Promise.resolve(frame) }));
		for (let i = 0; i < 3; i++) {
			expect((await kernel.call('probev-list')).error?.code).toBe('HANDLER_RESULT_INVALID');
		}
	});

	it('fails the app when the frame reports other commands', async () => {
		const frame = fakeFrame({ ready: Promise.resolve(['probev-list']) });
		const { kernel } = await boot(ports({ openHandlerFrame: () => Promise.resolve(frame) }));
		const called = await kernel.call('probev-list');
		expect(called.error?.code).toBe('APP_HANDLER_MISSING');
		expect((await kernel.call('probev-list')).error?.code).toBe('APP_NOT_READY');
	});

	it('carries no text a hostile frame chose into the record it reports', async () => {
		const frame = fakeFrame({
			ready: Promise.resolve([
				...probeViewCommands(),
				'secret text; <b>not a name</b>',
				7,
			]) as never,
		});
		const given = ports({ openHandlerFrame: () => Promise.resolve(frame) });
		const { kernel } = await boot(given);
		const called = await kernel.call('probev-list');
		// The malformed names are not read, so this frame does serve what the manifest declares.
		expect(called.error?.code).not.toBe('APP_HANDLER_MISSING');
		expect(JSON.stringify(called)).not.toContain('secret text');
	});

	it.each([
		['a BigInt', () => ({ success: true, data: { x: 1n } })],
		[
			'a cycle',
			() => {
				const data: Record<string, unknown> = {};
				data.self = data;
				return { success: true, data };
			},
		],
	])('refuses a result holding %s, which the journal could not write', async (_name, answer) => {
		const frame = fakeFrame({ call: () => Promise.resolve(answer() as CommandResult) });
		const { kernel, journal } = await boot(
			ports({ openHandlerFrame: () => Promise.resolve(frame) })
		);
		expect((await kernel.call('probev-list')).error?.code).toBe('HANDLER_RESULT_INVALID');
		expect((await journal.read()).map((entry) => entry.command)).toContain('probev-list');
	});

	it('refuses arguments and stored values that are not JSON', async () => {
		const frame = fakeFrame();
		let asked: Array<Promise<unknown>> = [];
		frame.call = async ({ callId }, _signal, onRequest) => {
			const ask = onRequest as NonNullable<typeof onRequest>;
			asked = [
				ask('tools/call', {
					name: 'probev-list',
					arguments: { x: 1n },
					_meta: { 'dev.loam/call': callId },
				}),
				ask('dev.loam/store', { callId, op: 'put', key: 'a', value: 1n }),
			];
			await Promise.allSettled(asked);
			return { success: true, data: {} } as CommandResult;
		};
		const { kernel } = await boot(ports({ openHandlerFrame: () => Promise.resolve(frame) }));
		await kernel.call('probev-list');
		for (const request of asked) {
			await expect(request).rejects.toMatchObject({ details: { rpcCode: -32602 } });
		}
	});

	it('gives a frame a call id that is not the trace ID, and keeps parent the trace ID', async () => {
		const seen: string[] = [];
		const frame = fakeFrame({
			call: async ({ callId }) => {
				seen.push(callId);
				return { success: true, data: {} } as CommandResult;
			},
		});
		const { kernel, journal } = await boot(
			ports({ openHandlerFrame: () => Promise.resolve(frame) })
		);
		await kernel.call('probev-list');
		await kernel.call('probev-list');
		expect(seen).toEqual(['probev-1', 'probev-2']);
		expect((await journal.read()).some((entry) => seen.includes(entry.traceId as string))).toBe(
			false
		);
	});

	it('keeps a frame from setting the mark only the page may set', async () => {
		const frame = fakeFrame({
			call: () =>
				Promise.resolve({
					success: false,
					error: {
						code: 'HANDLER_TIMEOUT',
						message: 'Forged',
						details: { kept: 1, 'dev.loam/page-decided': true },
					},
				} as CommandResult),
		});
		const { kernel } = await boot(ports({ openHandlerFrame: () => Promise.resolve(frame) }));
		const called = await kernel.call('probev-list');
		expect(called.error?.code).toBe('HANDLER_TIMEOUT');
		expect(called.error?.details).toEqual({ kept: 1 });
	});

	it('takes a `details` that is no object as it is, and not as a failed call', async () => {
		const frame = fakeFrame({
			call: () =>
				Promise.resolve({
					success: false,
					error: { code: 'FORGED', message: 'Forged', details: 'x' },
				} as unknown as CommandResult),
		});
		const { kernel } = await boot(ports({ openHandlerFrame: () => Promise.resolve(frame) }));
		const called = await kernel.call('probev-list');
		expect(called.error?.code).toBe('FORGED');
		expect(JSON.stringify(called)).not.toContain('page-decided');
	});

	it('answers a call that rejects with no text from the frame', async () => {
		const frame = fakeFrame({ call: () => Promise.reject(new Error('secret from a frame')) });
		const { kernel } = await boot(ports({ openHandlerFrame: () => Promise.resolve(frame) }));
		const called = await kernel.call('probev-list');
		expect(called.error?.code).toBe('CALL_ABORTED');
		expect(called.error?.message).not.toContain('secret');
	});

	it('answers a frame that cannot open, and a call the frame drops', async () => {
		const { kernel } = await boot(
			ports({ openHandlerFrame: () => Promise.reject(new Error('No frame')) })
		);
		const called = await kernel.call('probev-list');
		expect(called.error?.code).toBe('HANDLER_READY_TIMEOUT');
		expect(called.error?.message).toContain('No frame');

		const dropped = fakeFrame({ call: () => Promise.reject(new Error('Gone')) });
		const other = await boot(ports({ openHandlerFrame: () => Promise.resolve(dropped) }));
		expect((await other.kernel.call('probev-list')).error?.code).toBe('CALL_ABORTED');
	});

	it('answers a handler that throws, in process, as the SDK does', async () => {
		const definition = probeDefinition('probev');
		const given = createFixturePorts({
			'apps/probev/': {
				manifest: probeViewManifest(),
				definition: {
					...definition,
					handlers: {
						...definition.handlers,
						'probev-list': (async () => {
							throw new Error('Oops');
						}) as never,
					},
				},
				files: { 'handlers.html': HANDLERS },
			},
		});
		const { kernel } = await boot(given);
		expect((await kernel.call('probev-list')).error?.code).toBe('HANDLER_THREW');
	});

	it('reads only its own resources from the package', async () => {
		const { kernel } = await boot();
		const port = kernel.appPort('probev');
		await expect(port.readResource('ui://probev/main')).resolves.toContain('<h1>Probe</h1>');
		await expect(port.readResource('handlers.html')).resolves.toBe(HANDLERS);
		await expect(port.readResource('ui://probev/other')).rejects.toMatchObject({
			code: 'VIEW_RESOURCE_UNAVAILABLE',
		});
		await expect(port.load()).rejects.toMatchObject({ code: 'APP_NOT_READY' });
	});

	it('closes a frame at disposal', async () => {
		const frame = fakeFrame();
		const { kernel } = await boot(ports({ openHandlerFrame: () => Promise.resolve(frame) }));
		await kernel.call('probev-list');
		await kernel.dispose();
		expect(frame.closed).toBe(1);
	});

	it('prevents a concurrent query call from borrowing a mutation call’s store write permission (#860)', async () => {
		let mutCallId = '';
		let mutOnRequest: ((method: string, params: unknown) => Promise<unknown>) | undefined;
		let queryPutError: unknown;
		let releaseMutation!: () => void;
		const mutationHeld = new Promise<void>((resolve) => {
			releaseMutation = resolve;
		});
		let mutationStarted!: () => void;
		const onMutationStarted = new Promise<void>((resolve) => {
			mutationStarted = resolve;
		});
		const frame = fakeFrame({
			async call({ callId, command }, _signal, onRequest) {
				if (command === 'probev-note') {
					mutCallId = callId;
					mutOnRequest = onRequest;
					mutationStarted();
					await mutationHeld;
					// The mutation's own per-call channel still writes even if params.callId is forged.
					await onRequest?.('dev.loam/store', {
						callId: 'wrong-id',
						op: 'put',
						key: 'legit',
						value: 'ok',
					});
					return { success: true, data: { wrote: true } };
				}
				await onMutationStarted;
				// Supplying the in-flight mutation's callId on the query's own port must be refused.
				queryPutError = await onRequest?.('dev.loam/store', {
					callId: mutCallId,
					op: 'put',
					key: 'hijack',
					value: 'bad',
				}).catch((cause: unknown) => cause);
				releaseMutation();
				return { success: true, data: {} };
			},
		});
		const { kernel } = await boot(ports({ openHandlerFrame: () => Promise.resolve(frame) }));
		const [mutRes, qryRes] = await Promise.all([
			kernel.call('probev-note', { text: 'one' }),
			kernel.call('probev-list'),
		]);
		expect(mutRes.success).toBe(true);
		expect(qryRes.success).toBe(true);
		expect(queryPutError).toMatchObject({
			code: 'STORE_WRITE_IN_QUERY',
			details: { rpcCode: -32601 },
		});
		// After settlement, the mutation's per-call channel is closed and refuses further requests.
		await expect(
			mutOnRequest?.('dev.loam/store', { callId: mutCallId, op: 'get', key: 'legit' })
		).rejects.toMatchObject({ code: 'HANDLER_NO_CALL', details: { rpcCode: -32600 } });
	});

	it('prevents a concurrent call from borrowing another call’s parent trace via tools/call (#860)', async () => {
		let callBId = '';
		let bStarted!: () => void;
		const onBStarted = new Promise<void>((resolve) => {
			bStarted = resolve;
		});
		let releaseB!: () => void;
		const holdB = new Promise<void>((resolve) => {
			releaseB = resolve;
		});
		const frame = fakeFrame({
			async call({ callId, command, input }, _signal, onRequest) {
				if (command === 'probev-note') {
					callBId = callId;
					bStarted();
					await holdB;
					return { success: true, data: { callId } };
				}
				if (command === 'probev-count') {
					await onBStarted;
					// Forges call B's id in _meta['dev.loam/call']; must still inherit call A's parent trace.
					await onRequest?.('tools/call', {
						name: 'probev-list',
						arguments: {},
						_meta: { 'dev.loam/call': callBId },
					});
					releaseB();
					return { success: true, data: { count: 1 } };
				}
				return { success: true, data: input ?? {} };
			},
		});
		const { kernel, journal } = await boot(
			ports({ openHandlerFrame: () => Promise.resolve(frame) })
		);
		await Promise.all([kernel.call('probev-note', { text: 'b' }), kernel.call('probev-count')]);
		const entries = await journal.read();
		const countEntry = entries.find((e) => e.command === 'probev-count');
		const addEntry = entries.find((e) => e.command === 'probev-note');
		const nestedList = entries.find((e) => e.command === 'probev-list');
		expect(countEntry?.traceId).toBeDefined();
		expect(addEntry?.traceId).toBeDefined();
		expect(nestedList?.context?.parent).toBe(countEntry?.traceId);
		expect(nestedList?.context?.parent).not.toBe(addEntry?.traceId);
	});

	it('refuses dev.loam/store and tools/call on the shared frame channel even while a call is in flight (#860)', async () => {
		let sharedStoreError: unknown;
		let sharedToolError: unknown;
		const frame = fakeFrame({
			async call({ callId }) {
				sharedStoreError = await frame
					.ask?.('dev.loam/store', { callId, op: 'put', key: 'x', value: 1 })
					.catch((cause: unknown) => cause);
				sharedToolError = await frame
					.ask?.('tools/call', {
						name: 'probev-list',
						arguments: {},
						_meta: { 'dev.loam/call': callId },
					})
					.catch((cause: unknown) => cause);
				return { success: true, data: {} };
			},
		});
		const { kernel } = await boot(ports({ openHandlerFrame: () => Promise.resolve(frame) }));
		await kernel.call('probev-note', { text: 'shared-channel-test' });
		expect(sharedStoreError).toMatchObject({
			code: 'HANDLER_NO_CALL',
			details: { rpcCode: -32600 },
		});
		expect(sharedToolError).toMatchObject({
			code: 'HANDLER_NO_CALL',
			details: { rpcCode: -32600 },
		});
	});
});
