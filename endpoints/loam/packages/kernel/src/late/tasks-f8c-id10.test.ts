/**
 * @fileoverview Regression test for Mail F8c finding ID 10: `createTaskPoller` never polls faster
 * than the instance's `pollIntervalMs` when `pollIntervalMs > 30 s` (cap applies only to backoff).
 */

import { describe, expect, it, vi } from 'vitest';
import { createTaskPoller } from './task-poller.js';

describe('F8c ID 10: task-poller respects pollIntervalMs above 30 s', () => {
	it('keeps delay >= pollIntervalMs when pollIntervalMs exceeds TASK_POLL_CEILING_MS', async () => {
		vi.useFakeTimers();
		try {
			let reads = 0;
			const poller = createTaskPoller({
				pollIntervalMs: 45_000,
				async read() {
					reads += 1;
					return {
						state: 'working',
						statusMessage: reads === 1 ? 'phase 1' : 'phase 1',
						pollIntervalMs: 45_000,
					};
				},
			});

			poller.start();
			expect(poller.currentDelayMs()).toBe(45_000);

			// First read (state change from undefined -> 'phase 1'): must NOT clamp down to 30_000.
			await vi.advanceTimersByTimeAsync(45_000);
			expect(reads).toBe(1);
			expect(poller.currentDelayMs()).toBe(45_000);

			// Second read (unchanged -> backoff): must still stay >= 45_000 (not 30_000).
			await vi.advanceTimersByTimeAsync(45_000);
			expect(reads).toBe(2);
			expect(poller.currentDelayMs()).toBe(45_000);

			poller.stop();
		} finally {
			vi.useRealTimers();
		}
	});
});
