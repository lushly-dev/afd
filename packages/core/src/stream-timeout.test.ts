/**
 * `StreamOptions.timeout` (registry) and `timeout` (core `executeStream`) are a
 * deadline for the whole stream. The registry used to ignore it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { executeStream } from './command-execution.js';
import { type CommandDefinition, createCommandRegistry } from './commands.js';
import type { CommandResult } from './result.js';
import { success } from './result.js';
import type { StreamChunk } from './streaming.js';

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

async function collect<T>(stream: AsyncGenerator<StreamChunk<T>, void, unknown>) {
	const chunks: StreamChunk<T>[] = [];
	for await (const chunk of stream) chunks.push(chunk);
	return chunks;
}

function command(handler: CommandDefinition['handler']): CommandDefinition {
	return { name: 'item-list', description: 'List items', parameters: [], handler };
}

describe('registry executeStream honors StreamOptions.timeout', () => {
	it('ends with STREAM_TIMEOUT and aborts the command signal when the deadline passes', async () => {
		vi.useFakeTimers();
		let signal: AbortSignal | undefined;
		const registry = createCommandRegistry();
		registry.register(
			command(async (_input, context) => {
				signal = context?.signal;
				// Ignores the signal: the deadline must still end the stream.
				await new Promise((resolve) => setTimeout(resolve, 60_000));
				return success(['late']);
			})
		);

		const chunks = collect(registry.executeStream('item-list', {}, { timeout: 50 }));
		await vi.advanceTimersByTimeAsync(50);
		const result = await chunks;

		expect(result).toHaveLength(1);
		expect(result[0]).toMatchObject({
			type: 'error',
			error: { code: 'STREAM_TIMEOUT', message: 'Stream timed out after 50ms', retryable: true },
			recoverable: true,
		});
		expect(signal?.aborted).toBe(true);
	});

	it('streams normally when the command finishes before the deadline', async () => {
		vi.useFakeTimers();
		const registry = createCommandRegistry();
		registry.register(command(async () => success(['a', 'b'])));

		const chunks = await collect(registry.executeStream('item-list', {}, { timeout: 5_000 }));

		expect(chunks.map((chunk) => chunk.type)).toEqual(['data', 'data', 'complete']);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('still reports a caller abort as STREAM_ABORTED when a timeout is set', async () => {
		const controller = new AbortController();
		const registry = createCommandRegistry();
		registry.register(
			command(async () => {
				controller.abort();
				return success(['a']);
			})
		);

		const chunks = await collect(
			registry.executeStream('item-list', {}, { timeout: 5_000, signal: controller.signal })
		);

		expect(chunks).toHaveLength(1);
		expect(chunks[0]).toMatchObject({ type: 'error', error: { code: 'STREAM_ABORTED' } });
	});

	it('rejects an invalid timeout without running the command', async () => {
		const handler = vi.fn(async () => success('x'));
		const registry = createCommandRegistry();
		registry.register(command(handler));

		for (const timeout of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
			const chunks = await collect(registry.executeStream('item-list', {}, { timeout }));
			expect(chunks).toHaveLength(1);
			expect(chunks[0]).toMatchObject({
				type: 'error',
				error: { code: 'VALIDATION_ERROR' },
				recoverable: false,
			});
		}
		expect(handler).not.toHaveBeenCalled();
	});
});

describe('core executeStream timeout', () => {
	it('stops between data chunks once the deadline passes and says where to resume', async () => {
		vi.useFakeTimers();
		const stream = executeStream(
			'item-list',
			{},
			async (): Promise<CommandResult> => success([1, 2, 3]),
			{},
			{ timeout: 100 }
		);

		expect((await stream.next()).value).toMatchObject({ type: 'data', data: 1 });
		// A slow consumer: the deadline passes while the stream is paused.
		await vi.advanceTimersByTimeAsync(100);
		const stopped = (await stream.next()).value;

		expect(stopped).toMatchObject({
			type: 'error',
			error: { code: 'STREAM_TIMEOUT' },
			chunksBeforeError: 1,
			resumeFrom: 1,
		});
		expect((await stream.next()).done).toBe(true);
	});

	it('passes the deadline signal to the command, combined with the caller signal', async () => {
		const caller = new AbortController();
		let seen: AbortSignal | undefined;
		const stream = executeStream(
			'item-list',
			{},
			async (_name, _input, context) => {
				seen = context.signal as AbortSignal;
				caller.abort();
				return success('x');
			},
			{ signal: caller.signal, traceId: 'trace-1' },
			{ timeout: 5_000 }
		);

		const chunks = await collect(stream);

		expect(seen).not.toBe(caller.signal);
		expect(seen?.aborted).toBe(true);
		expect(chunks[0]).toMatchObject({ error: { code: 'STREAM_ABORTED' } });
	});

	it('clears the deadline timer when the consumer stops early', async () => {
		vi.useFakeTimers();
		const stream = executeStream(
			'item-list',
			{},
			async () => success([1, 2]),
			{},
			{ timeout: 1_000 }
		);

		await stream.next();
		await stream.return(undefined);

		expect(vi.getTimerCount()).toBe(0);
	});

	// 2_147_483_647 is the control: the largest delay a timer takes.
	for (const timeout of [2_147_483_647, 3_000_000_000]) {
		it(`stream: a 50 ms command finishes inside timeout ${timeout}`, async () => {
			const slow = async () => {
				await new Promise((resolve) => setTimeout(resolve, 50));
				return success('done');
			};
			const chunks = [];
			for await (const chunk of executeStream('item-get', {}, slow, {}, { timeout }))
				chunks.push(chunk);
			expect(chunks.at(-1)).toMatchObject({ type: 'complete' });
		});
	}

	it('accepts a stream command finishing at 9 ms inside a 10 ms deadline', async () => {
		vi.useFakeTimers();
		let now = 100;
		vi.spyOn(performance, 'now').mockImplementation(() => now);

		let signal: AbortSignal | undefined;
		const chunks = await collect(
			executeStream(
				'item-get',
				{},
				async (_name, _input, context) => {
					signal = context.signal as AbortSignal;
					now += 9;
					return success(['ok']);
				},
				{},
				{ timeout: 10 }
			)
		);

		expect(signal?.aborted).toBe(false);
		expect(chunks).toEqual([
			{ type: 'data', data: 'ok', index: 0, isLast: true },
			expect.objectContaining({ type: 'complete', totalChunks: 1 }),
		]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('reports STREAM_TIMEOUT and aborts the signal at 11 ms before the 10 ms timer runs', async () => {
		vi.useFakeTimers();
		let now = 100;
		vi.spyOn(performance, 'now').mockImplementation(() => now);

		let signal: AbortSignal | undefined;
		const chunks = await collect(
			executeStream(
				'item-get',
				{},
				async (_name, _input, context) => {
					signal = context.signal as AbortSignal;
					now += 11;
					return success(['late']);
				},
				{},
				{ timeout: 10 }
			)
		);

		expect(signal?.aborted).toBe(true);
		expect(chunks).toHaveLength(1);
		expect(chunks[0]).toMatchObject({
			type: 'error',
			error: { code: 'STREAM_TIMEOUT', retryable: true },
			chunksBeforeError: 0,
			recoverable: true,
		});
		expect(vi.getTimerCount()).toBe(0);
	});

	it('ends with STREAM_ABORTED and no data when a pending handler is cancelled without hanging', async () => {
		const controller = new AbortController();
		let started = false;
		const pending = collect(
			executeStream(
				'item-list',
				{},
				() => {
					started = true;
					return new Promise<CommandResult>(() => {});
				},
				{ signal: controller.signal }
			)
		);

		expect(started).toBe(true);
		controller.abort();

		let guard: ReturnType<typeof setTimeout> | undefined;
		const chunks = await Promise.race([
			pending,
			new Promise<never>((_, reject) => {
				guard = setTimeout(() => reject(new Error('stream hung after abort')), 100);
			}),
		]).finally(() => clearTimeout(guard));

		expect(chunks).toHaveLength(1);
		expect(chunks[0]).toMatchObject({
			type: 'error',
			error: { code: 'STREAM_ABORTED', retryable: true },
			chunksBeforeError: 0,
			recoverable: true,
		});
	});

	it('ends with STREAM_ABORTED and no data when a pending handler with a timeout is cancelled', async () => {
		vi.useFakeTimers();
		const controller = new AbortController();
		const pending = collect(
			executeStream(
				'item-list',
				{},
				() => new Promise<CommandResult>(() => {}),
				{ signal: controller.signal },
				{ timeout: 60_000 }
			)
		);

		controller.abort();
		let settled = false;
		void pending.then(() => {
			settled = true;
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(settled).toBe(true);

		const chunks = await pending;
		expect(chunks).toHaveLength(1);
		expect(chunks[0]).toMatchObject({
			type: 'error',
			error: { code: 'STREAM_ABORTED', retryable: true },
			chunksBeforeError: 0,
			recoverable: true,
		});
		expect(vi.getTimerCount()).toBe(0);
	});

	it('reports STREAM_ABORTED with no data when a handler throws on abort', async () => {
		const controller = new AbortController();
		const chunks = await collect(
			executeStream(
				'item-list',
				{},
				async (_name, _input, context) => {
					const signal = context.signal as AbortSignal;
					await new Promise<never>((_resolve, reject) => {
						signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
						controller.abort();
					});
					return success(['never']);
				},
				{ signal: controller.signal }
			)
		);

		expect(chunks).toHaveLength(1);
		expect(chunks[0]).toMatchObject({
			type: 'error',
			error: { code: 'STREAM_ABORTED', retryable: true },
			chunksBeforeError: 0,
			recoverable: true,
		});
	});

	it('stops after the only data chunk on caller abort with count and resumeFrom 1 and no complete', async () => {
		const controller = new AbortController();
		const stream = executeStream<string>('item-get', {}, async () => success('only'), {
			signal: controller.signal,
		});

		expect((await stream.next()).value).toMatchObject({
			type: 'data',
			data: 'only',
			index: 0,
			isLast: true,
		});
		controller.abort();
		const rest: StreamChunk<string>[] = [];
		for await (const chunk of stream) rest.push(chunk);

		expect(rest).toEqual([
			expect.objectContaining({
				type: 'error',
				chunksBeforeError: 1,
				recoverable: true,
				resumeFrom: 1,
				error: expect.objectContaining({ code: 'STREAM_ABORTED' }),
			}),
		]);
	});

	it('stops after the only data chunk on timeout with count and resumeFrom 1 and no complete', async () => {
		vi.useFakeTimers();
		const stream = executeStream<string>(
			'item-get',
			{},
			async () => success('only'),
			{},
			{ timeout: 100 }
		);

		expect((await stream.next()).value).toMatchObject({
			type: 'data',
			data: 'only',
			index: 0,
			isLast: true,
		});
		await vi.advanceTimersByTimeAsync(100);
		const rest: StreamChunk<string>[] = [];
		for await (const chunk of stream) rest.push(chunk);

		expect(rest).toEqual([
			expect.objectContaining({
				type: 'error',
				chunksBeforeError: 1,
				recoverable: true,
				resumeFrom: 1,
				error: expect.objectContaining({ code: 'STREAM_TIMEOUT' }),
			}),
		]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('preserves STREAM_TIMEOUT when caller aborts after deadline elapsed and STREAM_ABORTED when caller aborts first', async () => {
		vi.useFakeTimers();
		let now = 100;
		vi.spyOn(performance, 'now').mockImplementation(() => now);

		const lateAbort = new AbortController();
		const timedOutChunks = await collect(
			executeStream(
				'item-get',
				{},
				async () => {
					now += 11;
					lateAbort.abort();
					return success(['late']);
				},
				{ signal: lateAbort.signal },
				{ timeout: 10 }
			)
		);

		expect(timedOutChunks).toHaveLength(1);
		expect(timedOutChunks[0]).toMatchObject({
			type: 'error',
			error: { code: 'STREAM_TIMEOUT', retryable: true },
			chunksBeforeError: 0,
		});

		now = 100;
		const earlyAbort = new AbortController();
		const abortedChunks = await collect(
			executeStream(
				'item-get',
				{},
				async () => {
					earlyAbort.abort();
					now += 11;
					return success(['late']);
				},
				{ signal: earlyAbort.signal },
				{ timeout: 10 }
			)
		);

		expect(abortedChunks).toHaveLength(1);
		expect(abortedChunks[0]).toMatchObject({
			type: 'error',
			error: { code: 'STREAM_ABORTED', retryable: true },
			chunksBeforeError: 0,
		});
		expect(vi.getTimerCount()).toBe(0);
	});

	it('still ends a pending stream when the handler calls stopImmediatePropagation on abort', async () => {
		vi.useFakeTimers();
		const pending = collect(
			executeStream(
				'item-list',
				{},
				(_name, _input, context) => {
					(context.signal as AbortSignal).addEventListener('abort', (event) => {
						event.stopImmediatePropagation();
					});
					return new Promise<CommandResult>(() => {});
				},
				{},
				{ timeout: 50 }
			)
		);

		await vi.advanceTimersByTimeAsync(50);
		let settled = false;
		void pending.then(() => {
			settled = true;
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(settled).toBe(true);

		const chunks = await pending;
		expect(chunks).toHaveLength(1);
		expect(chunks[0]).toMatchObject({
			type: 'error',
			error: { code: 'STREAM_TIMEOUT', retryable: true },
			chunksBeforeError: 0,
		});
		expect(vi.getTimerCount()).toBe(0);

		const controller = new AbortController();
		controller.signal.addEventListener('abort', (event) => {
			event.stopImmediatePropagation();
		});
		const callerPending = collect(
			executeStream('item-list', {}, () => new Promise<CommandResult>(() => {}), {
				signal: controller.signal,
			})
		);
		controller.abort();
		let callerSettled = false;
		void callerPending.then(() => {
			callerSettled = true;
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(callerSettled).toBe(true);
		const callerChunks = await callerPending;
		expect(callerChunks).toHaveLength(1);
		expect(callerChunks[0]).toMatchObject({
			type: 'error',
			error: { code: 'STREAM_ABORTED', retryable: true },
			chunksBeforeError: 0,
		});
	});

	it('never emits resumeFrom 0 if the clock crosses the deadline after execution for an empty result', async () => {
		vi.useFakeTimers();
		// startTime=100, pre-check=100, post-execution=109, completion=111
		const readings = [100, 100, 109, 111];
		let i = 0;
		vi.spyOn(performance, 'now').mockImplementation(() => readings[i++] ?? 111);

		const chunks = await collect(
			executeStream('item-list', {}, async () => success([]), {}, { timeout: 10 })
		);

		expect(chunks).toEqual([expect.objectContaining({ type: 'complete', totalChunks: 0 })]);
		expect(vi.getTimerCount()).toBe(0);
	});
});
