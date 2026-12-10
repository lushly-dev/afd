/**
 * Regression test for F8e finding ID 6: `watchTasks(shell, kernel)` is idempotent per `(shell, kernel)`
 * so opening the tasks panel before stage B never starts duplicate watchers or leaks disposers.
 */
import type { KernelEvent, LoamKernel } from '@lushly-dev/loam-kernel';
import { describe, expect, it, vi } from 'vitest';
import {
	getTasksController,
	type TaskRecordV1,
	type TasksWatcherShell,
	watchTasks,
} from './task-watcher.js';

describe('F8e ID 6: idempotent watchTasks per shell', () => {
	it('reuses a single watcher, subscription, and initial task-list across repeated watchTasks calls', async () => {
		const calls: string[] = [];
		const task: TaskRecordV1 = {
			id: 'tsk_aaaaaaaaaaaaaaaaaaaaaaaaaa',
			instance: 'mail',
			command: 'mail-sync',
			state: 'working',
			startedBy: 'person',
			createdAt: 1_000_000,
			lastReadAt: 1_000_000,
			expiresAt: 1_086_400_000,
			pollIntervalMs: 2_000,
			cancelRequested: false,
		};
		const kernel = {
			call: vi.fn(async (name: string) => {
				calls.push(name);
				if (name === 'task-list') return { success: true, data: { tasks: [task] } };
				return { success: true, data: {} };
			}),
			listCommands: vi.fn(() => []),
			subscribe: vi.fn((_listener: (event: KernelEvent) => void) => () => {}),
		} as unknown as LoamKernel;

		const shell: TasksWatcherShell = { kernel, runningTasks: 0 };
		const setTimer = () => 1;
		const clearTimer = () => {};
		const stop1 = watchTasks(shell, kernel, { isVisible: () => true, setTimer, clearTimer });
		const ctrl1 = getTasksController(shell);
		const stop2 = watchTasks(shell, kernel, { isVisible: () => true, setTimer, clearTimer });
		const ctrl2 = getTasksController(shell);
		for (let i = 0; i < 6; i++) await Promise.resolve();

		expect(ctrl1).toBe(ctrl2);
		expect(kernel.subscribe).toHaveBeenCalledTimes(1);
		expect(calls.filter((n) => n === 'task-list')).toHaveLength(1);

		stop1();
		expect(getTasksController(shell)).toBe(ctrl1);
		stop2();
		expect(getTasksController(shell)).toBeUndefined();
	});
});
