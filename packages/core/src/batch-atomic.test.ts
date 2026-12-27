import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BatchRequest } from './batch.js';
import { executeAtomicBatch, executeBatch } from './batch-atomic.js';
import type { AtomicBatchReservation, ExecutorOptions } from './command-execution.js';
import type { CommandContext } from './commands.js';
import type { CommandError } from './errors.js';
import type { CommandExecutor } from './pipeline-executor.js';
import { failure, success } from './result.js';

/*
 * The executor's side of `reserveBatch` (`spec/atomic-batch.md`, A13): when it asks for the hold,
 * when it asks for the refusal and how it ends the hold. What a hold means for a repeat is the
 * host's, and is tested in the server package with the shared vectors.
 */

const REFUSED: CommandError = {
	code: 'IDEMPOTENCY_KEY_REUSED',
	message: 'spent',
	suggestion: 'Send the batch with a new key',
	retryable: false,
};

/** An account with `credit` (undone by `debit`) and `fail`, and every call it ran. */
function account() {
	const calls: string[] = [];
	const contexts: CommandContext[] = [];
	const execute: CommandExecutor = async (name, _input, context) => {
		calls.push(name);
		contexts.push(context ?? {});
		if (name === 'fail') return failure({ code: 'NO', message: 'no', suggestion: 'Stop' });
		return name === 'credit'
			? success('ok', { undoCommand: 'debit', undoArgs: {} })
			: success('undone');
	};
	return { calls, contexts, execute };
}

function hold(over: Partial<AtomicBatchReservation> = {}) {
	const settled: boolean[] = [];
	const reservation: AtomicBatchReservation = {
		context: { traceId: 'held' },
		refusal: () => undefined,
		settle: async (spent) => {
			settled.push(spent);
		},
		...over,
	};
	return { settled, reservation };
}

const batch = (names: string[], timeout?: number): BatchRequest => ({
	commands: names.map((command) => ({ command, input: {} })),
	options: { atomic: true, ...(timeout !== undefined && { timeout }) },
});

const options = (over: ExecutorOptions): ExecutorOptions => ({
	validateCommand: () => undefined,
	...over,
});

afterEach(() => {
	vi.useRealTimers();
});

describe('executeAtomicBatch with reserveBatch', () => {
	it('reserves once, after validation, and runs every call with the reservation’s context', async () => {
		const { calls, contexts, execute } = account();
		const { settled, reservation } = hold({ context: { userId: 'held' } });
		const order: string[] = [];
		const context = { userId: 'caller' };
		const reserveBatch = vi.fn(async () => {
			order.push('reserve');
			return reservation;
		});

		const result = await executeAtomicBatch(
			batch(['credit', 'fail'], 5_000),
			execute,
			context,
			options({
				validateCommand: () => {
					order.push('validate');
					return undefined;
				},
				reserveBatch,
			})
		);

		expect(order).toEqual(['validate', 'validate', 'reserve']);
		expect(reserveBatch).toHaveBeenCalledExactlyOnceWith(context, 5_000);
		expect(calls).toEqual(['credit', 'fail', 'debit']);
		expect(contexts.map((seen) => seen.userId)).toEqual(['held', 'held', 'held']);
		expect(result.summary).toMatchObject({ rolledBack: 1, notRolledBack: [] });
		expect(settled).toEqual([true]);
	});

	it.each([
		{ what: 'a success', names: ['credit', 'credit'], success: true },
		{ what: 'a failure with nothing to undo', names: ['fail', 'credit'], success: false },
	])('ends the hold unspent after $what', async ({ names, success: succeeded }) => {
		const { execute } = account();
		const { settled, reservation } = hold();

		const result = await executeAtomicBatch(
			batch(names),
			execute,
			{},
			options({ reserveBatch: async () => reservation })
		);

		expect(result.success).toBe(succeeded);
		expect(settled).toEqual([false]);
	});

	it('does not reserve for a batch that fails validation', async () => {
		const { calls, execute } = account();
		const reserveBatch = vi.fn(async () => undefined);

		const result = await executeAtomicBatch(
			batch(['credit']),
			execute,
			{},
			options({ validateCommand: () => REFUSED, reserveBatch })
		);

		expect(result.error).toMatchObject({ code: REFUSED.code, details: { commandIndex: 0 } });
		expect(reserveBatch).not.toHaveBeenCalled();
		expect(calls).toEqual([]);
	});

	it('answers a refusal shown by an entry as if nothing ran, and undoes nothing', async () => {
		const { calls, execute } = account();
		const { reservation } = hold({ refusal: () => REFUSED });

		const result = await executeAtomicBatch(
			batch(['credit', 'fail']),
			execute,
			{},
			options({ reserveBatch: async () => reservation })
		);

		expect(calls).toEqual(['credit']);
		expect(result).toMatchObject({ success: false, error: REFUSED, results: [] });
		expect(result.summary).toMatchObject({ atomic: true, rolledBack: 0, notRolledBack: [] });
	});

	it('answers a refusal that only an undo call shows', async () => {
		const { calls, execute } = account();
		const { reservation } = hold({
			refusal: () => (calls.includes('debit') ? REFUSED : undefined),
		});

		const result = await executeAtomicBatch(
			batch(['credit', 'credit', 'fail']),
			execute,
			{},
			options({ reserveBatch: async () => reservation })
		);

		expect(calls).toEqual(['credit', 'credit', 'fail', 'debit']);
		expect(result).toMatchObject({ success: false, error: REFUSED, results: [] });
	});

	it('runs nothing when the hook throws', async () => {
		const { calls, execute } = account();

		const result = await executeAtomicBatch(
			batch(['credit']),
			execute,
			{},
			options({
				reserveBatch: async () => {
					throw new Error('store down');
				},
			})
		);

		expect(result.error?.code).toBe('COMMAND_EXECUTION_ERROR');
		expect(result.error?.suggestion).toBeTruthy();
		expect(calls).toEqual([]);
	});

	it('gives the hold back when the caller cancels while it is being made', async () => {
		const { calls, execute } = account();
		const { settled, reservation } = hold();
		const caller = new AbortController();

		const result = await executeAtomicBatch(
			batch(['credit']),
			execute,
			{ signal: caller.signal },
			options({
				reserveBatch: async () => {
					caller.abort();
					return reservation;
				},
			})
		);

		expect(result.error?.code).toBe('COMMAND_CANCELLED');
		expect(calls).toEqual([]);
		expect(settled).toEqual([false]);
	});

	it('gives back a hold that arrives after the deadline', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
		const { calls, execute } = account();
		const { settled, reservation } = hold();
		const store = Promise.withResolvers<AtomicBatchReservation>();

		const running = executeAtomicBatch(
			batch(['credit'], 100),
			execute,
			{},
			options({ reserveBatch: () => store.promise })
		);
		await vi.advanceTimersByTimeAsync(100);
		const result = await running;

		expect(result.error?.code).toBe('BATCH_TIMEOUT');
		expect(settled).toEqual([]);
		store.resolve(reservation);
		await vi.advanceTimersByTimeAsync(0);
		expect(settled).toEqual([false]);
		expect(calls).toEqual([]);
	});

	it('waits for a store that ends the hold no longer than the batch has left', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
		const { execute } = account();
		const settle = vi.fn(() => new Promise<void>(() => {}));
		const { reservation } = hold({ settle });
		let answered = false;

		const running = executeAtomicBatch(
			batch(['credit', 'fail'], 100),
			execute,
			{},
			options({ reserveBatch: async () => reservation })
		).finally(() => {
			answered = true;
		});
		await vi.advanceTimersByTimeAsync(99);
		expect(settle).toHaveBeenCalledExactlyOnceWith(true);
		expect(answered).toBe(false);
		await vi.advanceTimersByTimeAsync(1);

		expect((await running).summary).toMatchObject({ rolledBack: 1, notRolledBack: [] });
	});
});

describe('executeAtomicBatch with an entry that another call is still running (A14)', () => {
	const KEYED: CommandContext = { idempotencyKey: 'order-1' };
	const allKeyed = () => 'keyed' as const;

	/** `credit` applies, and `held` answers that another call is still running it. */
	function busy() {
		const { calls, execute } = account();
		const run: CommandExecutor = async (name, input, context) => {
			if (name !== 'held') return execute(name, input, context);
			calls.push(name);
			return failure({
				code: 'IDEMPOTENCY_IN_PROGRESS',
				message: 'Running',
				suggestion: 'Wait',
				retryable: true,
			});
		};
		return { calls, run };
	}

	it.each([
		['the hold cannot say whose it is', {}],
		['the hold is not shown to be the caller’s', { held: () => false }],
	])('undoes nothing and is not retryable when %s', async (_why, over) => {
		const { calls, run } = busy();
		const { settled, reservation } = hold(over);
		const result = await executeAtomicBatch(
			batch(['credit', 'held']),
			run,
			KEYED,
			options({ reserveBatch: async () => reservation, idempotencyOf: allKeyed })
		);
		expect(result.error).toMatchObject({
			code: 'IDEMPOTENCY_IN_PROGRESS',
			retryable: false,
			recovery: { kind: 'external' },
		});
		expect(result.summary).toMatchObject({ rolledBack: 0, notRolledBack: ['cmd-0'] });
		expect(calls).toEqual(['credit', 'held']);
		expect(settled).toEqual([false]);
	});

	it.each([
		['the host does not say what commands declare', KEYED, undefined],
		['the entry’s command declares nothing', KEYED, () => undefined],
		['the request has no key', {}, allKeyed],
	])('rolls back as for any other failure when %s', async (_why, context, idempotencyOf) => {
		const { calls, run } = busy();
		const result = await executeAtomicBatch(
			batch(['credit', 'held']),
			run,
			context,
			options({ ...(idempotencyOf && { idempotencyOf }) })
		);
		expect(result.summary).toMatchObject({ rolledBack: 1, notRolledBack: [] });
		expect(calls).toEqual(['credit', 'held', 'debit']);
	});

	it('answers by the deadline when the store never ends the hold', async () => {
		vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
		const { run } = busy();
		const { reservation } = hold({ held: () => true, settle: () => new Promise(() => {}) });
		const pending = executeAtomicBatch(
			batch(['credit', 'held'], 50),
			run,
			KEYED,
			options({ reserveBatch: async () => reservation, idempotencyOf: allKeyed })
		);
		await vi.advanceTimersByTimeAsync(50);
		expect((await pending).error).toMatchObject({
			code: 'IDEMPOTENCY_IN_PROGRESS',
			retryable: true,
		});
	});
});

describe('executeAtomicBatch timeout bounds', () => {
	// 2_147_483_647 is the control: the largest delay a timer takes.
	for (const timeout of [2_147_483_647, 3_000_000_000]) {
		it(`atomic batch: a 50 ms command finishes inside timeout ${timeout}`, async () => {
			const slow = async () => {
				await new Promise((resolve) => setTimeout(resolve, 50));
				return success('done');
			};
			const result = await executeBatch(
				{ commands: [{ command: 'item-get', input: {} }], options: { timeout, atomic: true } },
				slow,
				{},
				{ validateCommand: async () => undefined }
			);
			expect(result.results[0]?.result).toMatchObject({ success: true, data: 'done' });
		});
	}

	it('atomic batch: endHold waits for settle when timeout exceeds 2^31 - 1 ms', async () => {
		let settleFinished = false;
		const { reservation } = hold({
			settle: async () => {
				await new Promise((resolve) => setTimeout(resolve, 50));
				settleFinished = true;
			},
		});
		const result = await executeAtomicBatch(
			batch(['credit'], 3_000_000_000),
			async () => success('done'),
			{},
			options({ reserveBatch: async () => reservation })
		);
		expect(result.results[0]?.result).toMatchObject({ success: true, data: 'done' });
		expect(settleFinished).toBe(true);
	});

	it('atomic batch: a short timeout still expires when a command runs past it', async () => {
		const slow = async () => {
			await new Promise((resolve) => setTimeout(resolve, 100));
			return success('done');
		};
		const result = await executeBatch(
			{ commands: [{ command: 'item-get', input: {} }], options: { timeout: 20, atomic: true } },
			slow,
			{},
			{ validateCommand: async () => undefined }
		);
		expect(result.results[0]?.result).toMatchObject({
			success: false,
			error: { code: 'BATCH_TIMEOUT' },
		});
	});
});
