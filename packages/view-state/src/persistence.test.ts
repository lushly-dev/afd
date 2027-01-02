import { type DataAdapter, MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DebouncedPersistence } from './persistence.js';

function mockAdapter(): DataAdapter {
	return {
		get: vi.fn().mockResolvedValue(null),
		list: vi.fn(),
		create: vi.fn().mockResolvedValue({}),
		update: vi.fn().mockResolvedValue({}),
		remove: vi.fn(),
		batch: vi.fn(),
		health: vi.fn(),
	};
}

describe('DebouncedPersistence', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it('batches writes until debounce fires', async () => {
		const adapter = mockAdapter();
		const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 100);

		dp.schedule('a', { open: true });
		dp.schedule('b', { tab: 'styles' });

		expect(adapter.update).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(100);

		expect(adapter.update).toHaveBeenCalledTimes(2);
	});

	it('flush writes immediately without waiting for debounce', async () => {
		const adapter = mockAdapter();
		const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 5000);

		dp.schedule('a', { open: true });
		await dp.flush();

		expect(adapter.update).toHaveBeenCalledTimes(1);
	});

	it('latest value wins when same ID scheduled multiple times', async () => {
		const adapter = mockAdapter();
		const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 100);

		dp.schedule('a', { open: true });
		dp.schedule('a', { open: false });

		await vi.advanceTimersByTimeAsync(100);

		expect(adapter.update).toHaveBeenCalledTimes(1);
		expect(adapter.update).toHaveBeenCalledWith(
			'settings',
			'a',
			expect.objectContaining({
				value: { open: false },
			})
		);
	});

	it('creates the record when update reports it does not exist', async () => {
		const adapter = mockAdapter();
		(adapter.update as ReturnType<typeof vi.fn>).mockRejectedValue(
			new Error('HTTP 404: Not Found')
		);
		const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 100);

		dp.schedule('new-id', { x: 1 });
		await vi.advanceTimersByTimeAsync(100);

		expect(adapter.create).toHaveBeenCalledTimes(1);
		expect(adapter.create).toHaveBeenCalledWith(
			'settings',
			expect.objectContaining({
				id: 'new-id',
				value: { x: 1 },
			})
		);
	});

	it('logs warning but does not throw when both update and create fail', async () => {
		const adapter = mockAdapter();
		(adapter.update as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('fail'));
		(adapter.create as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('also fail'));
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 100);

		dp.schedule('bad', { x: 1 });
		await vi.advanceTimersByTimeAsync(100);

		expect(warnSpy).toHaveBeenCalledTimes(1);
		// Kept and tried again by every flush, it is logged once until a write of it succeeds.
		expect(await dp.flush()).toEqual({ failed: ['bad'] });
		expect(warnSpy).toHaveBeenCalledTimes(1);
		(adapter.update as ReturnType<typeof vi.fn>).mockResolvedValue({});
		expect(await dp.flush()).toEqual({ failed: [] });
		(adapter.update as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('fail again'));
		dp.schedule('bad', { x: 2 });
		expect(await dp.flush()).toEqual({ failed: ['bad'] });
		expect(warnSpy).toHaveBeenCalledTimes(2);
		warnSpy.mockRestore();
	});

	it('reports a failed write and keeps it for the next flush', async () => {
		const adapter = mockAdapter();
		const update = adapter.update as ReturnType<typeof vi.fn>;
		update.mockRejectedValueOnce(new Error('HTTP 500: locked'));
		(adapter.get as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'a' });
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 100);

		dp.schedule('a', { open: true });
		dp.schedule('b', { tab: 'styles' });
		expect(await dp.flush()).toEqual({ failed: ['a'] });
		expect(warnSpy).toHaveBeenCalledTimes(1);
		// The next flush writes it again, and reports nothing.
		expect(await dp.flush()).toEqual({ failed: [] });
		expect(update).toHaveBeenLastCalledWith(
			'settings',
			'a',
			expect.objectContaining({ value: { open: true } })
		);
		expect(update).toHaveBeenCalledTimes(3);
		expect(await dp.flush()).toEqual({ failed: [] });
		expect(update).toHaveBeenCalledTimes(3);
		warnSpy.mockRestore();
	});

	it('never retries a failed write over a newer state scheduled meanwhile', async () => {
		const adapter = mockAdapter();
		const update = adapter.update as ReturnType<typeof vi.fn>;
		(adapter.get as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'a' });
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 100);
		let fail!: (error: Error) => void;
		update.mockImplementationOnce(
			() =>
				new Promise((_, reject) => {
					fail = reject;
				})
		);

		dp.schedule('a', { width: 1 });
		const first = dp.flush();
		await vi.advanceTimersByTimeAsync(0);
		dp.schedule('a', { width: 2 });
		fail(new Error('HTTP 500: locked'));
		expect(await first).toEqual({ failed: ['a'] });
		expect(await dp.flush()).toEqual({ failed: [] });
		expect(update).toHaveBeenLastCalledWith(
			'settings',
			'a',
			expect.objectContaining({ value: { width: 2 } })
		);
		expect(update).toHaveBeenCalledTimes(2);
		warnSpy.mockRestore();
	});

	it('never keeps a write that failed after a hydrate discarded its ID', async () => {
		const adapter = mockAdapter();
		const update = adapter.update as ReturnType<typeof vi.fn>;
		(adapter.get as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'a' });
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 100);
		let fail!: (error: Error) => void;
		update.mockImplementationOnce(
			() =>
				new Promise((_, reject) => {
					fail = reject;
				})
		);

		dp.schedule('a', { width: 1 });
		const first = dp.flush();
		await vi.advanceTimersByTimeAsync(0);
		// A hydrate applies the stored state while the write is in flight, then the write fails.
		dp.discard('a');
		fail(new Error('HTTP 500: locked'));
		expect(await first).toEqual({ failed: ['a'] });
		expect(await dp.flush()).toEqual({ failed: [] });
		expect(update).toHaveBeenCalledTimes(1);
		warnSpy.mockRestore();
	});

	it('destroy flushes and stops accepting new writes', async () => {
		const adapter = mockAdapter();
		const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 5000);

		dp.schedule('a', { open: true });
		await dp.destroy();

		expect(adapter.update).toHaveBeenCalledTimes(1);

		// After destroy, schedule is a no-op
		dp.schedule('b', { open: false });
		await dp.flush();
		expect(adapter.update).toHaveBeenCalledTimes(1);
	});
});

interface Deferred {
	promise: Promise<unknown>;
	resolve: (value?: unknown) => void;
}

function deferred(): Deferred {
	let resolve: (value?: unknown) => void = () => {};
	const promise = new Promise<unknown>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

/**
 * An adapter whose updates stay in flight until the test settles them, in
 * any order, recording the order in which updates start and finish.
 */
function slowAdapter() {
	const adapter = mockAdapter();
	const inFlight: Array<{ value: unknown; settle: Deferred }> = [];
	const started: unknown[] = [];
	const finished: unknown[] = [];
	let concurrent = 0;
	let maxConcurrent = 0;
	(adapter.update as ReturnType<typeof vi.fn>).mockImplementation(
		async (_table: string, _id: string, record: { value: unknown }) => {
			const settle = deferred();
			inFlight.push({ value: record.value, settle });
			started.push(record.value);
			concurrent++;
			maxConcurrent = Math.max(maxConcurrent, concurrent);
			await settle.promise;
			concurrent--;
			finished.push(record.value);
			return {};
		}
	);
	return {
		adapter,
		inFlight,
		started,
		finished,
		maxConcurrent: () => maxConcurrent,
	};
}

describe('DebouncedPersistence single-flight flushes', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it('never overlaps flushes, so the last scheduled state is the last one written', async () => {
		const slow = slowAdapter();
		const dp = new DebouncedPersistence(slow.adapter, 'settings', 'view-state', 100);

		dp.schedule('panel', { width: 1 });
		await vi.advanceTimersByTimeAsync(100); // flush 1 starts writing width 1
		dp.schedule('panel', { width: 2 });
		await vi.advanceTimersByTimeAsync(100); // flush 2 waits for flush 1

		expect(slow.started).toEqual([{ width: 1 }]);

		slow.inFlight[0]?.settle.resolve();
		await vi.advanceTimersByTimeAsync(0);
		expect(slow.started).toEqual([{ width: 1 }, { width: 2 }]);

		slow.inFlight[1]?.settle.resolve();
		await dp.flush();

		expect(slow.finished).toEqual([{ width: 1 }, { width: 2 }]);
		expect(slow.maxConcurrent()).toBe(1);
	});

	it('re-runs after an in-flight flush for state that changed meanwhile', async () => {
		const slow = slowAdapter();
		const dp = new DebouncedPersistence(slow.adapter, 'settings', 'view-state', 5000);

		dp.schedule('panel', { open: true });
		const first = dp.flush();
		await vi.advanceTimersByTimeAsync(0);
		dp.schedule('panel', { open: false });
		const second = dp.flush();

		slow.inFlight[0]?.settle.resolve();
		await first;
		await vi.advanceTimersByTimeAsync(0);
		expect(slow.started).toEqual([{ open: true }, { open: false }]);

		slow.inFlight[1]?.settle.resolve();
		await second;
		expect(slow.finished).toEqual([{ open: true }, { open: false }]);
	});

	it('coalesces flush calls made before the queued flush starts', async () => {
		const slow = slowAdapter();
		const dp = new DebouncedPersistence(slow.adapter, 'settings', 'view-state', 5000);

		dp.schedule('a', { v: 1 });
		const running = dp.flush();
		await vi.advanceTimersByTimeAsync(0);
		dp.schedule('a', { v: 2 });
		const queuedA = dp.flush();
		dp.schedule('b', { v: 3 });
		const queuedB = dp.flush();

		expect(queuedB).toBe(queuedA);
		expect(queuedA).not.toBe(running);

		slow.inFlight[0]?.settle.resolve();
		await vi.advanceTimersByTimeAsync(0);
		for (const entry of slow.inFlight.slice(1)) entry.settle.resolve();
		await vi.advanceTimersByTimeAsync(0);
		slow.inFlight[2]?.settle.resolve();
		await queuedA;

		expect(slow.started).toEqual([{ v: 1 }, { v: 2 }, { v: 3 }]);
	});

	it('destroy waits for an in-flight flush', async () => {
		const slow = slowAdapter();
		const dp = new DebouncedPersistence(slow.adapter, 'settings', 'view-state', 100);

		dp.schedule('panel', { open: true });
		await vi.advanceTimersByTimeAsync(100); // the timer flush is now in flight

		let destroyed = false;
		const destroying = dp.destroy().then(() => {
			destroyed = true;
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(destroyed).toBe(false);

		slow.inFlight[0]?.settle.resolve();
		await destroying;
		expect(destroyed).toBe(true);
		expect(slow.finished).toEqual([{ open: true }]);
	});
});

describe('DebouncedPersistence create fallback', () => {
	const errors: Array<[string, unknown]> = [
		['an HTTP 404 message', new Error('HTTP 404: Not Found')],
		['a 404 status', Object.assign(new Error('missing'), { status: 404 })],
		['a 404 statusCode', Object.assign(new Error('missing'), { statusCode: 404 })],
		['a NOT_FOUND code', Object.assign(new Error('missing'), { code: 'RECORD_NOT_FOUND' })],
	];

	it.each(errors)('creates the record for %s without asking the adapter', async (_label, err) => {
		const adapter = mockAdapter();
		(adapter.update as ReturnType<typeof vi.fn>).mockRejectedValue(err);
		const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 100);

		dp.schedule('panel', { open: true });
		await dp.flush();

		expect(adapter.create).toHaveBeenCalledTimes(1);
		expect(adapter.get).not.toHaveBeenCalled();
	});

	it('does not create when the update failed for another reason and the record exists', async () => {
		const adapter = mockAdapter();
		const failure = new Error('HTTP 500: database locked');
		(adapter.update as ReturnType<typeof vi.fn>).mockRejectedValue(failure);
		(adapter.get as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'panel' });
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 100);

		dp.schedule('panel', { open: true });
		await dp.flush();

		expect(adapter.get).toHaveBeenCalledWith('settings', 'panel');
		expect(adapter.create).not.toHaveBeenCalled();
		expect(warnSpy).toHaveBeenCalledWith('[afd-view-state] Failed to persist "panel":', failure);
		warnSpy.mockRestore();
	});

	it('does not create when the adapter cannot confirm the record is missing', async () => {
		const adapter = mockAdapter();
		(adapter.update as ReturnType<typeof vi.fn>).mockRejectedValue('offline');
		(adapter.get as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('offline'));
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 100);

		dp.schedule('panel', { open: true });
		await dp.flush();

		expect(adapter.create).not.toHaveBeenCalled();
		expect(warnSpy).toHaveBeenCalled();
		warnSpy.mockRestore();
	});

	it('creates when an unrecognised update error hides a missing record', async () => {
		const adapter = mockAdapter();
		(adapter.update as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('no such row'));
		const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 100);

		dp.schedule('panel', { open: true });
		await dp.flush();

		expect(adapter.get).toHaveBeenCalledWith('settings', 'panel');
		expect(adapter.create).toHaveBeenCalledWith(
			'settings',
			expect.objectContaining({ id: 'panel', category: 'view-state', value: { open: true } })
		);
	});
});

describe('DebouncedPersistence batched flushes (#660)', () => {
	it('writes every pending record in one batch of POSTs that read nothing first', async () => {
		const adapter = mockAdapter();
		const batch = adapter.batch as ReturnType<typeof vi.fn>;
		batch.mockImplementation(async (operations: unknown[]) => ({
			results: operations.map(() => ({ status: 201 })),
			summary: { total: operations.length, success: operations.length, failed: 0 },
		}));
		const dp = new DebouncedPersistence(adapter, 'view state', 'view-state', 100);

		dp.schedule('a', { open: true });
		dp.schedule('b', { tab: 'styles' });
		expect(await dp.flush()).toEqual({ failed: [] });

		expect(batch).toHaveBeenCalledTimes(1);
		expect(batch).toHaveBeenCalledWith([
			{
				method: 'POST',
				path: '/view%20state',
				body: expect.objectContaining({ id: 'a', category: 'view-state', value: { open: true } }),
			},
			{
				method: 'POST',
				path: '/view%20state',
				body: expect.objectContaining({
					id: 'b',
					category: 'view-state',
					value: { tab: 'styles' },
				}),
			},
		]);
		expect(adapter.update).not.toHaveBeenCalled();
		expect(adapter.create).not.toHaveBeenCalled();
		// Nothing pending: no empty batch.
		expect(await dp.flush()).toEqual({ failed: [] });
		expect(batch).toHaveBeenCalledTimes(1);
	});

	it('writes each record on its own when the batch fails, and reports only the one that failed', async () => {
		const adapter = mockAdapter();
		(adapter.batch as ReturnType<typeof vi.fn>).mockResolvedValue({
			results: [],
			summary: { total: 2, success: 0, failed: 2 },
		});
		const update = adapter.update as ReturnType<typeof vi.fn>;
		update.mockImplementation(async (_table: string, id: string) => {
			if (id === 'a') throw new Error('HTTP 500: locked');
			return {};
		});
		(adapter.get as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'a' });
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 100);

		dp.schedule('a', { open: true });
		dp.schedule('b', { tab: 'styles' });
		expect(await dp.flush()).toEqual({ failed: ['a'] });
		expect(update).toHaveBeenCalledTimes(2);
		warnSpy.mockRestore();
	});

	it('logs a failure again after a batched flush succeeded in between', async () => {
		const adapter = mockAdapter();
		const batch = adapter.batch as ReturnType<typeof vi.fn>;
		batch.mockRejectedValue(new Error('no batch'));
		(adapter.update as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('fail'));
		(adapter.create as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('also fail'));
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 100);

		dp.schedule('a', { x: 1 });
		expect(await dp.flush()).toEqual({ failed: ['a'] });
		expect(warnSpy).toHaveBeenCalledTimes(1);
		batch.mockImplementation(async (operations: unknown[]) => ({
			results: operations.map(() => ({ status: 201 })),
			summary: { total: operations.length, success: operations.length, failed: 0 },
		}));
		expect(await dp.flush()).toEqual({ failed: [] });
		batch.mockRejectedValue(new Error('no batch'));
		dp.schedule('a', { x: 2 });
		expect(await dp.flush()).toEqual({ failed: ['a'] });
		expect(warnSpy).toHaveBeenCalledTimes(2);
		warnSpy.mockRestore();
	});

	it('falls back to per-record writes when the batch rejects', async () => {
		const adapter = mockAdapter();
		(adapter.batch as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('no batch'));
		const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 100);

		dp.schedule('a', { open: true });
		expect(await dp.flush()).toEqual({ failed: [] });
		expect(adapter.update).toHaveBeenCalledTimes(1);
	});

	it('replaces stored records through a real adapter', async () => {
		const adapter = new MemoryAdapter();
		await adapter.create('settings', { id: 'a', category: 'view-state', value: { old: true } });
		const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 100);

		dp.schedule('a', { open: true });
		dp.schedule('b', { tab: 'styles' });
		expect(await dp.flush()).toEqual({ failed: [] });

		expect(await adapter.get('settings', 'a')).toEqual(
			expect.objectContaining({ id: 'a', value: { open: true } })
		);
		expect(await adapter.get('settings', 'b')).toEqual(
			expect.objectContaining({ id: 'b', value: { tab: 'styles' } })
		);
	});
});

describe('DebouncedPersistence ordered overlapping flushes (#3403)', () => {
	it('starts a second flush immediately while an earlier flush is in flight on an orderedWrites adapter', async () => {
		const adapter = mockAdapter();
		Object.assign(adapter, { orderedWrites: true });
		const firstBatch = deferred();
		const secondBatch = deferred();
		const batches: Array<{ ops: unknown[]; settle: Deferred }> = [];
		(adapter.batch as ReturnType<typeof vi.fn>).mockImplementation(async (ops: unknown[]) => {
			const settle = batches.length === 0 ? firstBatch : secondBatch;
			batches.push({ ops, settle });
			await settle.promise;
			return {
				results: ops.map(() => ({ status: 201 })),
				summary: { total: ops.length, success: ops.length, failed: 0 },
			};
		});
		const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 5000);

		dp.schedule('panel', { width: 1 });
		const flush1 = dp.flush();
		// Flush 1 is in flight (has not settled); state changes and pagehide calls flush() again.
		expect(batches).toHaveLength(1);
		dp.schedule('panel', { width: 2 });
		const flush2 = dp.flush();
		// Flush 2 requested its batch synchronously without waiting for flush 1 to finish.
		expect(batches).toHaveLength(2);
		expect(batches[1]?.ops).toEqual([
			{
				method: 'POST',
				path: '/settings',
				body: expect.objectContaining({ id: 'panel', value: { width: 2 } }),
			},
		]);

		// Flush 2 does not resolve before flush 1 settles.
		let flush2Done = false;
		void flush2.then(() => {
			flush2Done = true;
		});
		secondBatch.resolve();
		await Promise.resolve();
		await Promise.resolve();
		expect(flush2Done).toBe(false);

		firstBatch.resolve();
		expect(await flush1).toEqual({ failed: [] });
		expect(await flush2).toEqual({ failed: [] });
		expect(flush2Done).toBe(true);
	});

	it('keeps flushes single-flight on adapters without orderedWrites', async () => {
		const adapter = mockAdapter();
		const firstBatch = deferred();
		const batch = adapter.batch as ReturnType<typeof vi.fn>;
		batch.mockImplementationOnce(async (ops: unknown[]) => {
			await firstBatch.promise;
			return {
				results: ops.map(() => ({ status: 201 })),
				summary: { total: ops.length, success: ops.length, failed: 0 },
			};
		});
		batch.mockImplementationOnce(async (ops: unknown[]) => ({
			results: ops.map(() => ({ status: 201 })),
			summary: { total: ops.length, success: ops.length, failed: 0 },
		}));
		const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 5000);

		dp.schedule('panel', { width: 1 });
		const flush1 = dp.flush();
		await Promise.resolve();
		dp.schedule('panel', { width: 2 });
		const flush2 = dp.flush();
		await Promise.resolve();
		// Without orderedWrites, flush 2 waits for flush 1 before calling batch.
		expect(batch).toHaveBeenCalledTimes(1);

		firstBatch.resolve();
		await flush1;
		await flush2;
		expect(batch).toHaveBeenCalledTimes(2);
	});

	it('never overwrites a newer overlapping batch when an earlier batch fails and falls back', async () => {
		const adapter = mockAdapter();
		Object.assign(adapter, { orderedWrites: true });
		const firstBatch = deferred();
		const batch = adapter.batch as ReturnType<typeof vi.fn>;
		batch
			.mockImplementationOnce(async () => {
				await firstBatch.promise;
				return { results: [], summary: { total: 2, success: 0, failed: 2 } };
			})
			.mockImplementationOnce(async (ops: unknown[]) => ({
				results: ops.map(() => ({ status: 201 })),
				summary: { total: ops.length, success: ops.length, failed: 0 },
			}));
		const update = adapter.update as ReturnType<typeof vi.fn>;
		const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 5000);

		dp.schedule('a', { v: 1 });
		dp.schedule('b', { v: 1 });
		const flush1 = dp.flush();
		// Newer state for 'a' flushed immediately while flush 1 is in flight.
		dp.schedule('a', { v: 2 });
		const flush2 = dp.flush();

		firstBatch.resolve();
		expect(await flush1).toEqual({ failed: [] });
		expect(await flush2).toEqual({ failed: [] });
		// Fallback wrote only 'b' (still current), never overwriting 'a' with stale v: 1.
		expect(update).toHaveBeenCalledTimes(1);
		expect(update).toHaveBeenCalledWith(
			'settings',
			'b',
			expect.objectContaining({ value: { v: 1 } })
		);
	});

	it('holds new flushes behind an active fallback so per-record writes never race a later batch', async () => {
		const adapter = mockAdapter();
		Object.assign(adapter, { orderedWrites: true });
		const batch = adapter.batch as ReturnType<typeof vi.fn>;
		batch.mockResolvedValueOnce({ results: [], summary: { total: 1, success: 0, failed: 1 } });
		batch.mockImplementationOnce(async (ops: unknown[]) => ({
			results: ops.map(() => ({ status: 201 })),
			summary: { total: ops.length, success: ops.length, failed: 0 },
		}));
		const fallbackUpdate = deferred();
		(adapter.update as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
			await fallbackUpdate.promise;
			return {};
		});
		const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 5000);

		dp.schedule('a', { v: 1 });
		const flush1 = dp.flush();
		// Wait until flush 1 enters fallback and awaits adapter.update.
		for (let i = 0; i < 10; i++) await Promise.resolve();
		expect(adapter.update).toHaveBeenCalledTimes(1);

		dp.schedule('a', { v: 2 });
		const flush2 = dp.flush();
		await Promise.resolve();
		// While fallback is active, flush 2 must wait instead of calling batch concurrently.
		expect(batch).toHaveBeenCalledTimes(1);

		fallbackUpdate.resolve();
		expect(await flush1).toEqual({ failed: [] });
		expect(await flush2).toEqual({ failed: [] });
		expect(batch).toHaveBeenCalledTimes(2);
	});

	it('still runs fallback and reports failure when a later schedule arrived without a flush', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const adapter = mockAdapter();
			Object.assign(adapter, { orderedWrites: true });
			const refuse = new Error('HTTP 500: storage refused');
			(adapter.batch as ReturnType<typeof vi.fn>).mockRejectedValue(refuse);
			(adapter.update as ReturnType<typeof vi.fn>).mockRejectedValue(refuse);
			(adapter.create as ReturnType<typeof vi.fn>).mockRejectedValue(refuse);
			const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 5000);

			dp.schedule('a', { v: 1 });
			const flush1 = dp.flush();
			// A second schedule arrives without flushing (e.g. debounced write-through); flush 1 must not skip fallback.
			dp.schedule('a', { v: 2 });

			expect(await flush1).toEqual({ failed: ['a'] });
			expect(adapter.update).toHaveBeenCalledTimes(1);
			await dp.destroy();
		} finally {
			warn.mockRestore();
		}
	});

	it('retries and reports records left unsaved by a preceding failed ordered flush', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const adapter = mockAdapter();
			Object.assign(adapter, { orderedWrites: true });
			const firstBatch = deferred();
			const refuse = new Error('HTTP 500: storage refused');
			const batch = adapter.batch as ReturnType<typeof vi.fn>;
			batch
				.mockImplementationOnce(async () => {
					await firstBatch.promise;
					throw refuse;
				})
				.mockImplementationOnce(async (ops: unknown[]) => ({
					results: ops.map(() => ({ status: 201 })),
					summary: { total: ops.length, success: ops.length, failed: 0 },
				}))
				.mockRejectedValue(refuse);
			(adapter.update as ReturnType<typeof vi.fn>).mockImplementation(
				async (_table: string, id: string) => {
					if (id === 'a') throw refuse;
					return {};
				}
			);
			(adapter.create as ReturnType<typeof vi.fn>).mockImplementation(
				async (_table: string, data: { id?: string }) => {
					if (data.id === 'a') throw refuse;
					return {};
				}
			);
			const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 5000);

			dp.schedule('a', { v: 1 });
			const flush1 = dp.flush();
			dp.schedule('b', { v: 1 });
			const flush2 = dp.flush();

			firstBatch.resolve();
			expect(await flush1).toEqual({ failed: ['a'] });
			expect(await flush2).toEqual({ failed: ['a'] });
		} finally {
			warn.mockRestore();
		}
	});

	it('starts a pagehide flush immediately even after an empty flush ran while an ordered batch was in flight', async () => {
		const adapter = mockAdapter();
		Object.assign(adapter, { orderedWrites: true });
		const firstBatch = deferred();
		const batch = adapter.batch as ReturnType<typeof vi.fn>;
		batch
			.mockImplementationOnce(async (ops: unknown[]) => {
				await firstBatch.promise;
				return {
					results: ops.map(() => ({ status: 201 })),
					summary: { total: ops.length, success: ops.length, failed: 0 },
				};
			})
			.mockImplementationOnce(async (ops: unknown[]) => ({
				results: ops.map(() => ({ status: 201 })),
				summary: { total: ops.length, success: ops.length, failed: 0 },
			}));
		const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 5000);

		dp.schedule('a', { v: 1 });
		const flush1 = dp.flush();
		expect(batch).toHaveBeenCalledTimes(1);

		// Simulates a visibilitychange flush with nothing pending arriving before pagehide.
		const emptyFlush = dp.flush();
		expect(batch).toHaveBeenCalledTimes(1);

		// New change arrives and pagehide flushes while flush1 is still awaiting completion.
		dp.schedule('b', { v: 2 });
		const pagehideFlush = dp.flush();
		// Must start immediately without waiting for flush1 or emptyFlush.
		expect(batch).toHaveBeenCalledTimes(2);

		firstBatch.resolve();
		expect(await flush1).toEqual({ failed: [] });
		expect(await emptyFlush).toEqual({ failed: [] });
		expect(await pagehideFlush).toEqual({ failed: [] });
	});

	it('keeps a flush queued during fallback waiting when a third ordered flush starts as fallback finishes', async () => {
		const adapter = mockAdapter();
		Object.assign(adapter, { orderedWrites: true });
		const thirdBatch = deferred();
		const batch = adapter.batch as ReturnType<typeof vi.fn>;
		batch
			.mockResolvedValueOnce({ results: [], summary: { total: 1, success: 0, failed: 1 } })
			.mockImplementationOnce(async (ops: unknown[]) => {
				await thirdBatch.promise;
				return {
					results: ops.map(() => ({ status: 201 })),
					summary: { total: ops.length, success: ops.length, failed: 0 },
				};
			});
		const fallbackUpdate = deferred();
		(adapter.update as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
			await fallbackUpdate.promise;
			return {};
		});
		const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 5000);

		dp.schedule('a', { v: 1 });
		const flush1 = dp.flush();
		for (let i = 0; i < 10; i++) await Promise.resolve();
		expect(adapter.update).toHaveBeenCalledTimes(1);

		dp.schedule('b', { v: 1 });
		const flush2 = dp.flush();
		let flush2Done = false;
		void flush2.then(() => {
			flush2Done = true;
		});

		// Finish fallback, advancing microtasks just past `fallingBack = false` before flush2 drains.
		fallbackUpdate.resolve();
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();

		dp.schedule('c', { v: 1 });
		const flush3 = dp.flush();

		for (let i = 0; i < 10; i++) await Promise.resolve();
		expect(await flush1).toEqual({ failed: [] });
		// flush2 must not resolve while its write for 'b' is still in flight.
		expect(flush2Done).toBe(false);

		thirdBatch.resolve();
		expect(await flush2).toEqual({ failed: [] });
		expect(await flush3).toEqual({ failed: [] });
		expect(flush2Done).toBe(true);
	});

	it('reports remaining failures to a flush queued during fallback when a third ordered flush starts as fallback finishes', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const adapter = mockAdapter();
			Object.assign(adapter, { orderedWrites: true });
			const refuse = new Error('HTTP 500: storage refused');
			const thirdBatch = deferred();
			const batch = adapter.batch as ReturnType<typeof vi.fn>;
			batch
				.mockRejectedValueOnce(refuse)
				.mockImplementationOnce(async () => {
					await thirdBatch.promise;
					throw refuse;
				})
				.mockRejectedValue(refuse);
			const fallbackGet = deferred();
			(adapter.get as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
				await fallbackGet.promise;
				return { id: 'a' };
			});
			(adapter.get as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'a' });
			(adapter.update as ReturnType<typeof vi.fn>).mockImplementation(
				async (_table: string, id: string) => {
					if (id === 'a') throw refuse;
					return {};
				}
			);
			const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 5000);

			dp.schedule('a', { v: 1 });
			const flush1 = dp.flush();
			for (let i = 0; i < 10; i++) await Promise.resolve();
			expect(adapter.get).toHaveBeenCalledTimes(1);

			dp.schedule('b', { v: 1 });
			const flush2 = dp.flush();
			let flush2Done = false;
			void flush2.then(() => {
				flush2Done = true;
			});

			// Finish fallback (which fails 'a' and puts it back in pending) before flush2 drains.
			fallbackGet.resolve();
			for (let i = 0; i < 4; i++) await Promise.resolve();

			dp.schedule('c', { v: 1 });
			const flush3 = dp.flush();

			for (let i = 0; i < 10; i++) await Promise.resolve();
			expect(await flush1).toEqual({ failed: ['a'] });
			expect(flush2Done).toBe(false);

			thirdBatch.resolve();
			expect(await flush2).toEqual({ failed: ['a'] });
			expect(await flush3).toEqual({ failed: ['a'] });
		} finally {
			warn.mockRestore();
		}
	});

	it('waits for an earlier failed record even when a third ordered batch takes it before the second flush retries', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const adapter = mockAdapter();
			Object.assign(adapter, { orderedWrites: true });
			const refuse = new Error('HTTP 500: storage refused');
			const firstBatch = deferred();
			const secondBatch = deferred();
			const thirdBatch = deferred();
			const batch = adapter.batch as ReturnType<typeof vi.fn>;
			batch
				.mockImplementationOnce(async () => {
					await firstBatch.promise;
					throw refuse;
				})
				.mockImplementationOnce(async (ops: unknown[]) => {
					await secondBatch.promise;
					return {
						results: ops.map(() => ({ status: 201 })),
						summary: { total: ops.length, success: ops.length, failed: 0 },
					};
				})
				.mockImplementationOnce(async (ops: unknown[]) => {
					await thirdBatch.promise;
					return {
						results: ops.map(() => ({ status: 201 })),
						summary: { total: ops.length, success: ops.length, failed: 0 },
					};
				});
			(adapter.get as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'a' });
			(adapter.update as ReturnType<typeof vi.fn>).mockRejectedValue(refuse);
			const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 5000);

			dp.schedule('a', { v: 1 });
			const flush1 = dp.flush();
			dp.schedule('b', { v: 1 });
			const flush2 = dp.flush();
			let flush2Done = false;
			void flush2.then(() => {
				flush2Done = true;
			});

			firstBatch.resolve();
			expect(await flush1).toEqual({ failed: ['a'] });

			// Third ordered flush starts while flush2 is still waiting on secondBatch.
			dp.schedule('c', { v: 1 });
			const flush3 = dp.flush();

			secondBatch.resolve();
			for (let i = 0; i < 10; i++) await Promise.resolve();
			// flush2 must not resolve while 'a' (failed in flush1) is still pending in thirdBatch.
			expect(flush2Done).toBe(false);

			thirdBatch.resolve();
			expect(await flush2).toEqual({ failed: [] });
			expect(await flush3).toEqual({ failed: [] });
			expect(flush2Done).toBe(true);
		} finally {
			warn.mockRestore();
		}
	});

	it('reports an earlier failed record to the second ordered flush when a third ordered batch takes it and fails', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const adapter = mockAdapter();
			Object.assign(adapter, { orderedWrites: true });
			const refuse = new Error('HTTP 500: storage refused');
			const firstBatch = deferred();
			const secondBatch = deferred();
			const thirdBatch = deferred();
			const batch = adapter.batch as ReturnType<typeof vi.fn>;
			batch
				.mockImplementationOnce(async () => {
					await firstBatch.promise;
					throw refuse;
				})
				.mockImplementationOnce(async (ops: unknown[]) => {
					await secondBatch.promise;
					return {
						results: ops.map(() => ({ status: 201 })),
						summary: { total: ops.length, success: ops.length, failed: 0 },
					};
				})
				.mockImplementationOnce(async () => {
					await thirdBatch.promise;
					throw refuse;
				})
				.mockRejectedValue(refuse);
			(adapter.get as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'a' });
			(adapter.update as ReturnType<typeof vi.fn>).mockImplementation(
				async (_table: string, id: string) => {
					if (id === 'a') throw refuse;
					return {};
				}
			);
			const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 5000);

			dp.schedule('a', { v: 1 });
			const flush1 = dp.flush();
			dp.schedule('b', { v: 1 });
			const flush2 = dp.flush();
			let flush2Done = false;
			void flush2.then(() => {
				flush2Done = true;
			});

			firstBatch.resolve();
			expect(await flush1).toEqual({ failed: ['a'] });

			dp.schedule('c', { v: 1 });
			const flush3 = dp.flush();

			secondBatch.resolve();
			for (let i = 0; i < 10; i++) await Promise.resolve();
			expect(flush2Done).toBe(false);

			thirdBatch.resolve();
			expect(await flush2).toEqual({ failed: ['a'] });
			expect(await flush3).toEqual({ failed: ['a'] });
		} finally {
			warn.mockRestore();
		}
	});

	it('dispatches a page-exit ordered batch synchronously once fallback finishes even while an earlier queued flush waits', async () => {
		const adapter = mockAdapter();
		Object.assign(adapter, { orderedWrites: true });
		const firstBatch = deferred();
		const secondBatch = deferred();
		const thirdBatch = deferred();
		const batch = adapter.batch as ReturnType<typeof vi.fn>;
		batch
			.mockImplementationOnce(async () => {
				await firstBatch.promise;
				return { results: [], summary: { total: 1, success: 0, failed: 1 } };
			})
			.mockImplementationOnce(async (ops: unknown[]) => {
				await secondBatch.promise;
				return {
					results: ops.map(() => ({ status: 201 })),
					summary: { total: ops.length, success: ops.length, failed: 0 },
				};
			})
			.mockImplementationOnce(async (ops: unknown[]) => {
				await thirdBatch.promise;
				return {
					results: ops.map(() => ({ status: 201 })),
					summary: { total: ops.length, success: ops.length, failed: 0 },
				};
			});
		const fallbackUpdate = deferred();
		(adapter.update as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
			await fallbackUpdate.promise;
			return {};
		});
		const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 5000);

		dp.schedule('a', { v: 1 });
		const flush1 = dp.flush();
		dp.schedule('b', { v: 1 });
		const flush2 = dp.flush();

		firstBatch.resolve();
		for (let i = 0; i < 10; i++) await Promise.resolve();
		expect(adapter.update).toHaveBeenCalledTimes(1);

		// Queued behind flush2 while flush1 is in fallback.
		dp.schedule('c', { v: 1 });
		const flush3 = dp.flush();
		let flush3Done = false;
		void flush3.then(() => {
			flush3Done = true;
		});

		// Fallback ends while flush2's batch is still in flight; flush3 remains queued.
		fallbackUpdate.resolve();
		expect(await flush1).toEqual({ failed: [] });

		// Page-exit flush must start synchronously without waiting for flush2's completion event.
		dp.schedule('d', { v: 1 });
		const pagehideFlush = dp.flush();
		expect(batch).toHaveBeenCalledTimes(3);

		secondBatch.resolve();
		for (let i = 0; i < 10; i++) await Promise.resolve();
		expect(await flush2).toEqual({ failed: [] });
		expect(flush3Done).toBe(false);

		thirdBatch.resolve();
		expect(await flush3).toEqual({ failed: [] });
		expect(await pagehideFlush).toEqual({ failed: [] });
	});

	it('does not retry a current-flush failure while retrying an earlier flush failure', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const adapter = mockAdapter();
			Object.assign(adapter, { orderedWrites: true });
			const refuse = new Error('HTTP 500: storage refused');
			const firstBatch = deferred();
			const secondBatch = deferred();
			const thirdBatch = deferred();
			const batch = adapter.batch as ReturnType<typeof vi.fn>;
			batch
				.mockImplementationOnce(async () => {
					await firstBatch.promise;
					throw refuse;
				})
				.mockImplementationOnce(async () => {
					await secondBatch.promise;
					throw refuse;
				})
				.mockImplementationOnce(async (ops: unknown[]) => {
					await thirdBatch.promise;
					return {
						results: ops.map(() => ({ status: 201 })),
						summary: { total: ops.length, success: ops.length, failed: 0 },
					};
				})
				.mockImplementation(async (ops: unknown[]) => ({
					results: ops.map(() => ({ status: 201 })),
					summary: { total: ops.length, success: ops.length, failed: 0 },
				}));
			(adapter.get as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'x' });
			let bFailures = 1;
			(adapter.update as ReturnType<typeof vi.fn>).mockImplementation(
				async (_table: string, id: string) => {
					if (id === 'a') throw refuse;
					if (id === 'b' && bFailures-- > 0) throw refuse;
					return {};
				}
			);
			const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 5000);

			dp.schedule('a', { v: 1 });
			const flush1 = dp.flush();
			dp.schedule('b', { v: 1 });
			const flush2 = dp.flush();
			let batchesAtFlush2 = 0;
			const flush2Observed = flush2.then((result) => {
				batchesAtFlush2 = batch.mock.calls.length;
				return result;
			});

			firstBatch.resolve();
			expect(await flush1).toEqual({ failed: ['a'] });

			// Third batch takes 'a' while flush2 is still awaiting secondBatch.
			dp.schedule('c', { v: 1 });
			const flush3 = dp.flush();

			secondBatch.resolve();
			thirdBatch.resolve();
			// flush2 reports 'b' failed, and must not have drained 'b' out of pending.
			expect(await flush2Observed).toEqual({ failed: ['b'] });
			expect(batchesAtFlush2).toBe(3);
			expect(await flush3).toEqual({ failed: [] });
			// Batch 4 was flush3's retry of 'b' (not flush2's retry).
			expect(batch).toHaveBeenCalledTimes(4);
			expect(batch).toHaveBeenLastCalledWith([
				expect.objectContaining({ body: expect.objectContaining({ id: 'b', value: { v: 1 } }) }),
			]);
		} finally {
			warn.mockRestore();
		}
	});

	it('reports a newer failed state of the same ID even when the current flush batch also wrote that ID', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const adapter = mockAdapter();
			Object.assign(adapter, { orderedWrites: true });
			const refuse = new Error('HTTP 500: storage refused');
			const firstBatch = deferred();
			const secondBatch = deferred();
			const batch = adapter.batch as ReturnType<typeof vi.fn>;
			batch
				.mockImplementationOnce(async () => {
					await firstBatch.promise;
					throw refuse;
				})
				.mockImplementationOnce(async (ops: unknown[]) => {
					await secondBatch.promise;
					return {
						results: ops.map(() => ({ status: 201 })),
						summary: { total: ops.length, success: ops.length, failed: 0 },
					};
				})
				.mockRejectedValue(refuse);
			(adapter.get as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'c' });
			(adapter.update as ReturnType<typeof vi.fn>).mockImplementation(
				async (_table: string, id: string) => {
					if (id === 'c') throw refuse;
					return {};
				}
			);
			const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 5000);

			dp.schedule('c', { v: 1 });
			const flush1 = dp.flush();
			const emptyFlush = dp.flush();
			dp.schedule('c', { v: 2 });
			const flush3 = dp.flush();
			dp.schedule('c', { v: 3 });

			firstBatch.resolve();
			secondBatch.resolve();
			expect(await flush1).toEqual({ failed: [] });
			// emptyFlush drained c3 and failed it; flush3 wrote older c2 and must still report 'c'.
			expect(await emptyFlush).toEqual({ failed: ['c'] });

			dp.schedule('b', { v: 1 });
			const flush4 = dp.flush();
			expect(await flush3).toEqual({ failed: ['c'] });
			expect(await flush4).toEqual({ failed: ['c'] });
		} finally {
			warn.mockRestore();
		}
	});

	it('waits for a superseding ordered batch of the same ID instead of resolving early when the earlier batch fails', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const adapter = mockAdapter();
			Object.assign(adapter, { orderedWrites: true });
			const refuse = new Error('HTTP 500: storage refused');
			const firstBatch = deferred();
			const secondBatch = deferred();
			const thirdBatch = deferred();
			const batch = adapter.batch as ReturnType<typeof vi.fn>;
			batch
				.mockImplementationOnce(async () => {
					await firstBatch.promise;
					throw refuse;
				})
				.mockImplementationOnce(async (ops: unknown[]) => {
					await secondBatch.promise;
					return {
						results: ops.map(() => ({ status: 201 })),
						summary: { total: ops.length, success: ops.length, failed: 0 },
					};
				})
				.mockImplementationOnce(async () => {
					await thirdBatch.promise;
					throw refuse;
				})
				.mockRejectedValue(refuse);
			(adapter.get as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'a' });
			const update = adapter.update as ReturnType<typeof vi.fn>;
			update.mockRejectedValue(refuse);
			const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 5000);

			dp.schedule('a', { v: 1 });
			const flush1 = dp.flush();
			dp.schedule('b', { v: 1 });
			const flush2 = dp.flush();
			dp.schedule('a', { v: 2 });
			const flush3 = dp.flush();

			let flush1Done = false;
			let flush2Done = false;
			void flush1.then(() => {
				flush1Done = true;
			});
			void flush2.then(() => {
				flush2Done = true;
			});

			firstBatch.resolve();
			secondBatch.resolve();
			for (let i = 0; i < 10; i++) await Promise.resolve();
			expect(flush1Done).toBe(false);
			expect(flush2Done).toBe(false);

			thirdBatch.resolve();
			expect(await flush1).toEqual({ failed: ['a'] });
			expect(await flush2).toEqual({ failed: ['a'] });
			expect(await flush3).toEqual({ failed: ['a'] });
			// Stale v: 1 must never be written during fallback; only v: 2 is retried.
			for (const call of update.mock.calls) {
				expect(call[2]).toEqual(expect.objectContaining({ value: { v: 2 } }));
			}
		} finally {
			warn.mockRestore();
		}
	});

	it('does not pull a newer debounced schedule into fallback after retrying a preceding failure succeeds', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const adapter = mockAdapter();
			Object.assign(adapter, { orderedWrites: true });
			const refuse = new Error('HTTP 500: storage refused');
			const firstBatch = deferred();
			const retryBatch = deferred();
			const batch = adapter.batch as ReturnType<typeof vi.fn>;
			batch
				.mockImplementationOnce(async () => {
					await firstBatch.promise;
					throw refuse;
				})
				.mockImplementationOnce(async (ops: unknown[]) => ({
					results: ops.map(() => ({ status: 201 })),
					summary: { total: ops.length, success: ops.length, failed: 0 },
				}))
				.mockImplementationOnce(async (ops: unknown[]) => {
					await retryBatch.promise;
					return {
						results: ops.map(() => ({ status: 201 })),
						summary: { total: ops.length, success: ops.length, failed: 0 },
					};
				})
				.mockImplementationOnce(async (ops: unknown[]) => ({
					results: ops.map(() => ({ status: 201 })),
					summary: { total: ops.length, success: ops.length, failed: 0 },
				}));
			(adapter.get as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'a' });
			(adapter.update as ReturnType<typeof vi.fn>).mockRejectedValueOnce(refuse);
			const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 5000);

			dp.schedule('a', { v: 1 });
			const flush1 = dp.flush();
			dp.schedule('b', { v: 1 });
			const flush2 = dp.flush();

			firstBatch.resolve();
			expect(await flush1).toEqual({ failed: ['a'] });
			for (let i = 0; i < 10; i++) await Promise.resolve();

			// A newer debounced change arrives while flush2's retry batch for a: v1 is in flight.
			dp.schedule('a', { v: 2 });
			retryBatch.resolve();
			expect(await flush2).toEqual({ failed: [] });
			// Only flush1's fallback called update; a: v2 stays batched for the next flush.
			expect(adapter.update).toHaveBeenCalledTimes(1);

			expect(await dp.flush()).toEqual({ failed: [] });
			expect(batch).toHaveBeenLastCalledWith([
				expect.objectContaining({ body: expect.objectContaining({ id: 'a', value: { v: 2 } }) }),
			]);
		} finally {
			warn.mockRestore();
		}
	});

	it('avoids redundant writes after a retry fallback succeeds and clears pending once a later fallback saves the record', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const refuse = new Error('HTTP 500: storage refused');
			// (a) flush2's retry fallback succeeds for 'a'; flush3's fallback must not rewrite 'a'.
			{
				const adapter = mockAdapter();
				Object.assign(adapter, { orderedWrites: true });
				const firstBatch = deferred();
				const secondBatch = deferred();
				const thirdBatch = deferred();
				const batch = adapter.batch as ReturnType<typeof vi.fn>;
				batch
					.mockImplementationOnce(async () => {
						await firstBatch.promise;
						throw refuse;
					})
					.mockImplementationOnce(async (ops: unknown[]) => {
						await secondBatch.promise;
						return {
							results: ops.map(() => ({ status: 201 })),
							summary: { total: ops.length, success: ops.length, failed: 0 },
						};
					})
					.mockImplementationOnce(async () => {
						await thirdBatch.promise;
						throw refuse;
					});
				(adapter.get as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'a' });
				const update = adapter.update as ReturnType<typeof vi.fn>;
				let aAttempts = 0;
				update.mockImplementation(async (_table: string, id: string) => {
					if (id === 'a' && ++aAttempts === 1) throw refuse;
					return {};
				});
				const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 5000);

				dp.schedule('a', { v: 1 });
				const flush1 = dp.flush();
				dp.schedule('b', { v: 1 });
				const flush2 = dp.flush();

				firstBatch.resolve();
				expect(await flush1).toEqual({ failed: ['a'] });

				dp.schedule('c', { v: 1 });
				const flush3 = dp.flush();

				secondBatch.resolve();
				thirdBatch.resolve();
				expect(await flush2).toEqual({ failed: [] });
				expect(await flush3).toEqual({ failed: [] });
				// 'a' was attempted in flush1 (failed) and flush2 retry (succeeded), never again in flush3.
				expect(aAttempts).toBe(2);
			}

			// (b) flush2's retry fallback fails 'a', then flush3's fallback saves 'a' and clears pending.
			{
				const adapter = mockAdapter();
				Object.assign(adapter, { orderedWrites: true });
				const firstBatch = deferred();
				const secondBatch = deferred();
				const thirdBatch = deferred();
				const batch = adapter.batch as ReturnType<typeof vi.fn>;
				batch
					.mockImplementationOnce(async () => {
						await firstBatch.promise;
						throw refuse;
					})
					.mockImplementationOnce(async (ops: unknown[]) => {
						await secondBatch.promise;
						return {
							results: ops.map(() => ({ status: 201 })),
							summary: { total: ops.length, success: ops.length, failed: 0 },
						};
					})
					.mockImplementationOnce(async () => {
						await thirdBatch.promise;
						throw refuse;
					});
				(adapter.get as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'a' });
				const update = adapter.update as ReturnType<typeof vi.fn>;
				let aAttempts = 0;
				update.mockImplementation(async (_table: string, id: string) => {
					if (id === 'a' && ++aAttempts <= 2) throw refuse;
					return {};
				});
				const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 5000);

				dp.schedule('a', { v: 1 });
				const flush1 = dp.flush();
				dp.schedule('b', { v: 1 });
				const flush2 = dp.flush();

				firstBatch.resolve();
				expect(await flush1).toEqual({ failed: ['a'] });

				dp.schedule('c', { v: 1 });
				const flush3 = dp.flush();

				secondBatch.resolve();
				thirdBatch.resolve();
				expect(await flush2).toEqual({ failed: ['a'] });
				expect(await flush3).toEqual({ failed: [] });
				// Pending is clear, so a subsequent flush makes no additional writes.
				const batchesBefore = batch.mock.calls.length;
				const updatesBefore = update.mock.calls.length;
				expect(await dp.flush()).toEqual({ failed: [] });
				expect(batch).toHaveBeenCalledTimes(batchesBefore);
				expect(update).toHaveBeenCalledTimes(updatesBefore);
			}
		} finally {
			warn.mockRestore();
		}
	});

	it('chains an empty flush or destroy after an ordered batch that bypassed a queued flush', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const adapter = mockAdapter();
			Object.assign(adapter, { orderedWrites: true });
			const refuse = new Error('HTTP 500: storage refused');
			const firstBatch = deferred();
			const secondBatch = deferred();
			const thirdBatch = deferred();
			const batch = adapter.batch as ReturnType<typeof vi.fn>;
			batch
				.mockImplementationOnce(async () => {
					await firstBatch.promise;
					return { results: [], summary: { total: 1, success: 0, failed: 1 } };
				})
				.mockImplementationOnce(async (ops: unknown[]) => {
					await secondBatch.promise;
					return {
						results: ops.map(() => ({ status: 201 })),
						summary: { total: ops.length, success: ops.length, failed: 0 },
					};
				})
				.mockImplementationOnce(async () => {
					await thirdBatch.promise;
					throw refuse;
				})
				.mockRejectedValue(refuse);
			const fallbackUpdate = deferred();
			(adapter.get as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'd' });
			(adapter.update as ReturnType<typeof vi.fn>).mockImplementation(
				async (_table: string, id: string) => {
					if (id === 'a') {
						await fallbackUpdate.promise;
						return {};
					}
					if (id === 'd') throw refuse;
					return {};
				}
			);
			const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 5000);

			dp.schedule('a', { v: 1 });
			const flush1 = dp.flush();
			dp.schedule('b', { v: 1 });
			const flush2 = dp.flush();

			firstBatch.resolve();
			for (let i = 0; i < 10; i++) await Promise.resolve();

			dp.schedule('c', { v: 1 });
			const flush3 = dp.flush();

			fallbackUpdate.resolve();
			expect(await flush1).toEqual({ failed: [] });

			// Ordered flush bypasses queued flush3; a following destroy() must chain onto flush4, not flush3.
			dp.schedule('d', { v: 1 });
			const flush4 = dp.flush();
			const destroyed = dp.destroy();
			expect(destroyed).not.toBe(flush3);

			secondBatch.resolve();
			thirdBatch.resolve();
			expect(await flush2).toEqual({ failed: [] });
			expect(await flush3).toEqual({ failed: [] });
			expect(await flush4).toEqual({ failed: ['d'] });
			expect(await destroyed).toEqual({ failed: ['d'] });
		} finally {
			warn.mockRestore();
		}
	});

	it('waits for a replacement ordered batch when a queued retry entry is superseded while awaiting another ID', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const adapter = mockAdapter();
			Object.assign(adapter, { orderedWrites: true });
			const refuse = new Error('HTTP 500: storage refused');
			const firstBatch = deferred();
			const secondBatch = deferred();
			const thirdBatch = deferred();
			const fourthBatch = deferred();
			const fifthBatch = deferred();
			const batch = adapter.batch as ReturnType<typeof vi.fn>;
			batch
				.mockImplementationOnce(async () => {
					await firstBatch.promise;
					throw refuse;
				})
				.mockImplementationOnce(async (ops: unknown[]) => {
					await secondBatch.promise;
					return {
						results: ops.map(() => ({ status: 201 })),
						summary: { total: ops.length, success: ops.length, failed: 0 },
					};
				})
				.mockImplementationOnce(async () => {
					await thirdBatch.promise;
					throw refuse;
				})
				.mockImplementationOnce(async (ops: unknown[]) => {
					await fourthBatch.promise;
					return {
						results: ops.map(() => ({ status: 201 })),
						summary: { total: ops.length, success: ops.length, failed: 0 },
					};
				})
				.mockImplementationOnce(async () => {
					await fifthBatch.promise;
					throw refuse;
				})
				.mockRejectedValue(refuse);
			(adapter.get as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'a' });
			(adapter.update as ReturnType<typeof vi.fn>).mockRejectedValue(refuse);
			const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 5000);

			// flush1 fails both 'a' and 'b'.
			dp.schedule('a', { v: 1 });
			dp.schedule('b', { v: 1 });
			const flush1 = dp.flush();
			dp.schedule('x', { v: 1 });
			const flush2 = dp.flush();

			firstBatch.resolve();
			expect(await flush1).toEqual({ failed: ['a', 'b'] });

			// flush3 takes both 'a' and 'b'; then flush4 supersedes only 'b' with a still-pending batch.
			const flush3 = dp.flush();
			dp.schedule('b', { v: 2 });
			const flush4 = dp.flush();
			let flush2Done = false;
			void flush2.then(() => {
				flush2Done = true;
			});

			// thirdBatch fails ('a' goes into toFallback), while fourthBatch keeps flush2 awaiting 'b'.
			thirdBatch.resolve();
			secondBatch.resolve();
			for (let i = 0; i < 10; i++) await Promise.resolve();

			// While flush2 is awaiting fourthBatch for 'b', flush5 supersedes 'a'.
			dp.schedule('a', { v: 2 });
			const flush5 = dp.flush();
			fourthBatch.resolve();
			for (let i = 0; i < 10; i++) await Promise.resolve();
			// flush2 must not resolve while flush5's replacement batch for 'a' is still in flight.
			expect(flush2Done).toBe(false);

			fifthBatch.resolve();
			expect(await flush2).toEqual({ failed: ['a'] });
			expect(await flush3).toEqual({ failed: ['a'] });
			expect(await flush4).toEqual({ failed: ['a'] });
			expect(await flush5).toEqual({ failed: ['a'] });
		} finally {
			warn.mockRestore();
		}
	});

	it('keeps a newer debounced schedule in pending when a retry flush succeeds for the previous failure', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const adapter = mockAdapter();
			const refuse = new Error('HTTP 500: storage refused');
			const secondBatch = deferred();
			const batch = adapter.batch as ReturnType<typeof vi.fn>;
			batch
				.mockRejectedValueOnce(refuse)
				.mockImplementationOnce(async (ops: unknown[]) => {
					await secondBatch.promise;
					return {
						results: ops.map(() => ({ status: 201 })),
						summary: { total: ops.length, success: ops.length, failed: 0 },
					};
				})
				.mockImplementationOnce(async (ops: unknown[]) => ({
					results: ops.map(() => ({ status: 201 })),
					summary: { total: ops.length, success: ops.length, failed: 0 },
				}));
			(adapter.get as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 'a' });
			(adapter.update as ReturnType<typeof vi.fn>).mockRejectedValueOnce(refuse);
			const dp = new DebouncedPersistence(adapter, 'settings', 'view-state', 5000);

			dp.schedule('a', { v: 1 });
			expect(await dp.flush()).toEqual({ failed: ['a'] });

			const retryFlush = dp.flush();
			for (let i = 0; i < 10; i++) await Promise.resolve();
			// New debounced state arrives while the retry batch for a: v1 is in flight.
			dp.schedule('a', { v: 2 });
			secondBatch.resolve();
			expect(await retryFlush).toEqual({ failed: [] });
			// Only the two batches ran so far; a: v2 stays debounced until explicitly flushed.
			expect(batch).toHaveBeenCalledTimes(2);
			expect(await dp.flush()).toEqual({ failed: [] });
			expect(batch).toHaveBeenCalledTimes(3);
			expect(batch).toHaveBeenLastCalledWith([
				expect.objectContaining({ body: expect.objectContaining({ id: 'a', value: { v: 2 } }) }),
			]);
		} finally {
			warn.mockRestore();
		}
	});
});
