/**
 * #4944 (phase 5 specification, 9.3's amendment): how a mounted view's task ends, beside the whole route in
 * `late/mounted-view-calls.test.ts`, over a transport this file scripts.
 */

import { describe, expect, it, vi } from 'vitest';
import type { McpTaskState, MountTransport } from '../types.js';
import { awaitViewTask, ViewTaskEnded } from './mounted-view-task.js';

const raced = <T>(work: Promise<T>) => work;
const RESULT = { structuredContent: { success: true, data: { id: 'pic_1' } } };
const task = (over: Partial<McpTaskState> = {}): McpTaskState => ({
	taskId: 'task_1',
	status: 'working',
	createdAt: new Date().toISOString(),
	ttlMs: 60_000,
	pollIntervalMs: 1,
	...over,
});

function lane(states: Array<McpTaskState | Error>, started: unknown = { task: task() }) {
	const getTask = vi.fn(async () => {
		const next = states.shift() ?? task();
		if (next instanceof Error) throw next;
		return next;
	});
	const callToolAsTask = vi.fn(async (): Promise<unknown> => started);
	const transport = {
		callToolAsTask,
		getTask,
		cancelTask: vi.fn(),
	} as unknown as MountTransport;
	return { transport, getTask, callToolAsTask };
}

const run = (transport: MountTransport, mutation = true, signal = new AbortController().signal) =>
	awaitViewTask(
		() => transport,
		{ tool: 'render', firstClass: true, mutation },
		{},
		undefined,
		signal,
		raced,
		Date.now
	);

const endedWith = async (work: Promise<unknown>) => {
	const ended = await work.catch((cause) => cause);
	expect(ended).toBeInstanceOf(ViewTaskEnded);
	return (ended as ViewTaskEnded).result.error;
};

describe('#4944: a mounted view’s task', () => {
	it('answers at once when the server does, and otherwise with the completed task’s result', async () => {
		expect(await run(lane([], { result: RESULT }).transport)).toEqual(RESULT);
		// A creation answer that is not an object, or names a task id no instance may give, is not read.
		for (const started of ['ok', { task: task({ taskId: 'x'.repeat(129) }) }])
			await expect(run(lane([], started).transport)).rejects.toMatchObject({
				code: 'MOUNT_RESULT_INVALID',
			});
		// Once the task exists, before its first read, the call leaves the instance's count for a confirmation's hold.
		const order: string[] = [];
		const counted = lane([task({ status: 'completed', result: RESULT })]);
		counted.getTask.mockImplementationOnce(async () => {
			order.push('read');
			return task({ status: 'completed', result: RESULT });
		});
		await awaitViewTask(
			() => counted.transport,
			{ tool: 'render', mutation: true },
			{},
			undefined,
			new AbortController().signal,
			raced,
			Date.now,
			() => order.push('left')
		);
		expect(order).toEqual(['left', 'read']);
		// A read that failed on its way is read again, at the floor's pace.
		vi.useFakeTimers();
		try {
			// Turned away for now, by the relay or a dropped session, or failed with no code: the run is not affected.
			const { transport, getTask } = lane([
				Object.assign(new Error('down'), { code: 'MOUNT_UNREACHABLE' }),
				Object.assign(new Error('busy'), { code: 'MOUNT_LIMIT' }),
				Object.assign(new Error('gone'), { code: 'MOUNT_SESSION_UNKNOWN' }),
				new Error('no code'),
				task(),
				task({ status: 'completed', result: RESULT }),
			]);
			const waiting = run(transport);
			await vi.advanceTimersByTimeAsync(12_000);
			expect(await waiting).toEqual(RESULT);
			expect(getTask).toHaveBeenCalledTimes(6);
		} finally {
			vi.useRealTimers();
		}
	});

	it('ends a cancelled or outlived task with an answer that does not offer the run again', async () => {
		vi.useFakeTimers();
		try {
			const endsAs = async (states: Array<McpTaskState | Error>, transport?: MountTransport) => {
				const given = transport ?? lane(states).transport;
				// A transport given here is gone once the task exists, as after the instance failed.
				let asked = 0;
				const ended = endedWith(
					awaitViewTask(
						() => (transport !== undefined && asked++ > 0 ? undefined : given),
						{ tool: 'render', mutation: true },
						{},
						undefined,
						new AbortController().signal,
						raced,
						Date.now
					)
				);
				await vi.advanceTimersByTimeAsync(2_000);
				return ended;
			};
			expect(await endsAs([task({ status: 'cancelled' })])).toMatchObject({
				code: 'CALL_ABORTED',
				retryable: false,
			});
			// A refusal that is not for now, or a run the instance has stopped reading for: it may still finish.
			for (const states of [[Object.assign(new Error('no'), { code: 'MOUNT_UNAUTHORIZED' })]])
				expect(await endsAs(states)).toMatchObject({ code: 'MOUNT_TIMEOUT', retryable: false });
			const { transport: gone } = lane([]);
			expect(await endsAs([], gone)).toMatchObject({ code: 'MOUNT_TIMEOUT', retryable: false });
			// Input no one here can give, or a status no task has, ends it; a forgotten task is said so.
			for (const status of ['input_required', 'later', 'failed'])
				expect(await endsAs([task({ status: status as 'working' })])).toMatchObject({
					code: 'MOUNT_RESULT_INVALID',
				});
			const unknown = Object.assign(new Error('?'), { code: 'MOUNT_TASK_UNKNOWN' });
			expect(await endsAs([unknown])).toMatchObject({
				code: 'MOUNT_TASK_UNKNOWN',
				retryable: false,
			});
		} finally {
			vi.useRealTimers();
		}
		vi.useFakeTimers();
		try {
			// A lifetime shorter than one read is read once, at its end: a mutation may still land, a read may run again.
			for (const [mutation, retryable] of [
				[true, false],
				[false, true],
			]) {
				const short = lane([], { task: task({ ttlMs: 1_000 }) });
				const ended = endedWith(run(short.transport, mutation));
				await vi.advanceTimersByTimeAsync(1_000);
				expect(await ended).toMatchObject({ code: 'MOUNT_TIMEOUT', retryable });
				expect(short.getTask).toHaveBeenCalledTimes(1);
			}
			// A server's clock behind the kernel's by more than the lifetime, or no lifetime: still read.
			const done = task({ status: 'completed', result: RESULT });
			for (const given of [
				task({ createdAt: new Date(Date.now() - 3_600_000).toISOString() }),
				task({ ttlMs: null as unknown as number }),
			]) {
				const waiting = run(lane([done], { task: given }).transport);
				await vi.advanceTimersByTimeAsync(2_000);
				expect(await waiting).toEqual(RESULT);
			}
		} finally {
			vi.useRealTimers();
		}
		// The server's limit on running tasks: wait for one, since a view's are not in task-list.
		const busy = lane([]);
		busy.callToolAsTask.mockRejectedValueOnce(
			Object.assign(new Error('busy'), { code: 'RATE_LIMITED' })
		);
		expect(await endedWith(run(busy.transport))).toMatchObject({
			code: 'RATE_LIMITED',
			retryable: true,
			suggestion: 'Wait for one to finish, then call again',
		});
	});

	it('says MOUNT_TIMEOUT when creating the task passes its deadline, and the caller’s end as it is', async () => {
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		const created = new AbortController();
		const spy = vi
			.spyOn(AbortSignal, 'timeout')
			.mockImplementation((ms) => (ms === 60_000 ? created.signal : timeout(ms)));
		try {
			const transport = {
				callToolAsTask: (_t: string, _a: unknown, signal: AbortSignal) =>
					new Promise((_resolve, reject) =>
						signal.addEventListener('abort', () => reject(signal.reason), { once: true })
					),
				getTask: vi.fn(),
				cancelTask: vi.fn(),
			} as unknown as MountTransport;
			const raceAbort = <T>(work: Promise<T>) => work;
			const pending = awaitViewTask(
				() => transport,
				{ tool: 'render', mutation: true },
				{},
				undefined,
				new AbortController().signal,
				raceAbort,
				Date.now
			);
			created.abort(new DOMException('timed out', 'TimeoutError'));
			await expect(pending).rejects.toMatchObject({ code: 'MOUNT_TIMEOUT' });
			const caller = new AbortController();
			const stopped = run(lane([]).transport, true, caller.signal);
			caller.abort(new Error('closed'));
			await expect(stopped).rejects.toThrow('closed');
		} finally {
			spy.mockRestore();
		}
	});
});
