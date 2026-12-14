/**
 * @fileoverview A mounted view's own call of a command its instance runs as a task (phase 5 specification, 9.3's
 * amendment for #4944, D239). The view calls the tool as it calls any other; once the kernel's gates have passed the
 * call, the instance creates the task and the kernel reads it until it ends, so the view gets the command's own result
 * however long it takes, within the task's lifetime. The page sees no task and no task method: only its call's answer.
 *
 * Only a call `mounted-call.ts` made for this instance's own view carries the mark, and only that instance's transport
 * creates and reads the task, so no other caller and no other instance is reached this way.
 */

import type { CommandContext, CommandResult } from '@lushly-dev/afd-core';
import { kernelFailure } from '../errors.js';
import type { McpTaskState, McpToolCallResult, MountTransport } from '../types.js';
import { MOUNT_FAILURES, MOUNT_TIMEOUT_UNSETTLED } from './mounted-failures.js';

/** Set by a mounted view's caller to its instance; a module symbol, so nothing else can claim it. */
export const VIEW_TASK = Symbol('dev.loam/view-task');

/** How often a view's task is read: the server's `pollIntervalMs`, as the shell's task panel reads one, within these. */
export const VIEW_TASK_POLL = Object.freeze({ floorMs: 2_000, ceilingMs: 30_000 });
/** The longest a view waits, whatever lifetime a server gives its task: the kernel's own task retention. */
export const WAIT_MAX_MS = 24 * 60 * 60 * 1000;

/** The end of a view task's wait: the caller's abort, a confirmed run's hold, or `WAIT_MAX_MS`. */
export function waitSignal(caller?: AbortSignal, hold?: AbortSignal): AbortSignal {
	return AbortSignal.any([
		AbortSignal.timeout(WAIT_MAX_MS),
		...(caller ? [caller] : []),
		...(hold ? [hold] : []),
	]);
}

/** Whether `context` is `instance`'s own view's call, which `mounted-call.ts` marks. */
export function isOwnViewCall(context: CommandContext, instance: string): boolean {
	const fields = context as CommandContext & { [VIEW_TASK]?: unknown; caller?: unknown };
	return fields[VIEW_TASK] === instance && fields.caller === instance;
}

/** A view task that ended with the kernel's own answer, which the caller returns as it is. */
export class ViewTaskEnded extends Error {
	constructor(readonly result: CommandResult<never>) {
		super(result.error?.message);
	}
}

type TaskTransport = MountTransport &
	Required<Pick<MountTransport, 'callToolAsTask' | 'getTask' | 'cancelTask'>>;

/** Creating a task has a mounted call's deadline, and each read of it a discovery's (`mounted.ts`). */
const CREATE_MS = 60_000;
const READ_MS = 10_000;

/** The catalog command: its tool, whether it is called as one, and whether it changes state. */
type TaskCommand = { tool: string; firstClass?: boolean; mutation: boolean };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const coded = (code: string) => Object.assign(new Error(code), { code });

function pause(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) return reject(signal.reason);
		const timer = setTimeout(() => {
			signal.removeEventListener('abort', abort);
			resolve();
		}, ms);
		const abort = () => {
			clearTimeout(timer);
			reject(signal.reason);
		};
		signal.addEventListener('abort', abort, { once: true });
	});
}

/** The task outlived the wait: a change may still land, so a mutation is not offered again (part 1 of #4944). */
function outlived(mutation: boolean): ViewTaskEnded {
	const { message, suggestion, retryable } = mutation
		? MOUNT_TIMEOUT_UNSETTLED
		: MOUNT_FAILURES.MOUNT_TIMEOUT;
	return new ViewTaskEnded(kernelFailure('MOUNT_TIMEOUT', message, suggestion, { retryable }));
}

/** Reads that failed on their way, or were turned away for now, and are read again: the run is not affected. */
const READ_AGAIN = new Set([
	'MOUNT_UNREACHABLE',
	'MOUNT_TIMEOUT',
	'MOUNT_LIMIT',
	'MOUNT_SESSION_UNKNOWN',
	'RATE_LIMITED',
]);

const ended = (code: 'MOUNT_TASK_UNKNOWN' | 'MOUNT_RESULT_INVALID') => {
	const { message, suggestion, retryable } = MOUNT_FAILURES[code];
	return new ViewTaskEnded(kernelFailure(code, message, suggestion, { retryable }));
};

/**
 * Create the task and read it until it ends. Resolves with the tool's own answer, as a call's would be. Before the task
 * exists, rejects with a transport's coded failure for the caller's `failed`, since nothing runs yet; once it exists,
 * with `ViewTaskEnded` for every end but the caller's own, so no failure of a read offers a running mutation again.
 */
export async function awaitViewTask(
	/** The instance's transport now: none once it failed, was disposed or is between discoveries' connections. */
	transportOf: () => MountTransport | undefined,
	command: TaskCommand,
	/** Its input, with any file's bytes. */
	input: unknown,
	meta: Record<string, unknown> | undefined,
	/** The caller's own end: its abort, a confirmed run's hold, or `WAIT_MAX_MS`. */
	signal: AbortSignal,
	raced: <T>(work: Promise<T>, signal: AbortSignal) => Promise<T>,
	now: () => number,
	/** Once the task exists: the call leaves the instance's count, so a confirmation's hold need not wait for it. */
	onCreated: () => void = () => {}
): Promise<McpToolCallResult> {
	const mutation = command.mutation;
	const [tool, args] = command.firstClass
		? [command.tool, input]
		: ['afd-call', { command: command.tool, input }];
	const create = AbortSignal.any([signal, AbortSignal.timeout(CREATE_MS)]);
	let started: Awaited<ReturnType<TaskTransport['callToolAsTask']>>;
	try {
		const transport = transportOf() as TaskTransport | undefined;
		if (!transport) throw coded('MOUNT_UNREACHABLE');
		started = await raced(transport.callToolAsTask(tool, args, create, meta), create);
	} catch (cause) {
		// Its own deadline, not the caller's end: said as a call's would be, so a mutation is not offered again.
		if (create.aborted && !signal.aborted) throw coded('MOUNT_TIMEOUT');
		// The server's own limit on running tasks: a view's are not in `task-list`, so its advice is not the shell's.
		if ((cause as { code?: unknown } | null)?.code === 'RATE_LIMITED')
			throw new ViewTaskEnded(
				kernelFailure(
					'RATE_LIMITED',
					'Too many runs are going on this instance',
					'Wait for one to finish, then call again',
					{ retryable: true }
				)
			);
		throw cause;
	}
	if (!isRecord(started)) throw coded('MOUNT_RESULT_INVALID');
	// A server may answer at once, as it would a call.
	if ('result' in started && isRecord(started.result)) return started.result;
	const task = 'task' in started ? started.task : undefined;
	// A task id as the kernel's task records bound one.
	if (!isRecord(task) || typeof task.taskId !== 'string' || !/^.{1,128}$/s.test(task.taskId))
		throw coded('MOUNT_RESULT_INVALID');
	onCreated();
	const created = Date.parse(String(task.createdAt));
	// No lifetime, or none a number can hold (MCP's null is unlimited): the kernel's retention bounds it.
	const lifetime = Number.isFinite(task.ttlMs) && task.ttlMs > 0 ? task.ttlMs : WAIT_MAX_MS;
	const from = Number.isFinite(created) ? Math.min(created, now()) : now();
	const until = from + Math.min(lifetime, WAIT_MAX_MS);
	let interval = task.pollIntervalMs;
	let reads = 0;
	for (;;) {
		const wait = Math.min(
			Math.max(Number.isFinite(interval) ? (interval as number) : 0, VIEW_TASK_POLL.floorMs),
			VIEW_TASK_POLL.ceilingMs
		);
		// The last read falls at the end of its lifetime, not a whole interval before it, and a clock behind the
		// kernel's still gets one read.
		const left = until - now();
		if (left <= 0 && reads > 0) throw outlived(mutation);
		await pause(Math.min(wait, Math.max(left, 0)), signal);
		// The connection a rediscovery made, if one did; none once the instance failed or is gone.
		const transport = transportOf() as TaskTransport | undefined;
		if (!transport) throw outlived(mutation);
		const read = AbortSignal.any([signal, AbortSignal.timeout(READ_MS)]);
		let state: McpTaskState;
		reads += 1;
		try {
			state = await raced(transport.getTask(task.taskId, read), read);
		} catch (cause) {
			if (signal.aborted) throw cause;
			const code = (cause as { code?: unknown } | null)?.code;
			if (read.aborted || code === undefined || READ_AGAIN.has(String(code))) continue;
			if (code === 'MOUNT_TASK_UNKNOWN') throw ended('MOUNT_TASK_UNKNOWN');
			// Any other refusal of a read leaves the run as it was: it may still finish.
			throw outlived(mutation);
		}
		if (!isRecord(state)) throw ended('MOUNT_RESULT_INVALID');
		if (state.status === 'completed' && isRecord(state.result)) return state.result;
		if (state.status === 'cancelled')
			throw new ViewTaskEnded(
				kernelFailure(
					'CALL_ABORTED',
					'The instance cancelled this run before it finished',
					"Read the app's state to see what it did before running it again",
					{ retryable: false }
				)
			);
		// Still running; anything else (failed, a result missing, or input no one here can give) has ended.
		if (state.status !== 'working') throw ended('MOUNT_RESULT_INVALID');
		interval = state.pollIntervalMs ?? interval;
	}
}
