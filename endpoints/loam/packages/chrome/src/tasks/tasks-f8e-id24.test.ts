// @vitest-environment happy-dom
/**
 * Regression test for F8e finding ID 24: when `shell.ensureTasksWatcher` is present
 * and skips starting a watcher (e.g. shell disconnected or switched kernels during await),
 * `toggleTasksPanel` returns early without starting an untracked watcher.
 */
import type { LoamKernel } from '@lushly-dev/loam-kernel';
import { describe, expect, it, vi } from 'vitest';
import type { LoamShell } from '../elements/shell.js';
import { toggleTasksPanel } from './task-panel.js';
import { getTasksController } from './task-watcher.js';

describe('F8e ID 24: toggleTasksPanel does not leak watcher on detached shell', () => {
	it('returns early when ensureTasksWatcher is defined and leaves no controller', async () => {
		const host = document.createElement('div');
		host.attachShadow({ mode: 'open' });
		const kernel = {
			call: vi.fn(async () => ({ success: true, data: { tasks: [] } })),
			listCommands: vi.fn(() => []),
			subscribe: vi.fn(() => () => {}),
		} as unknown as LoamKernel;

		const shell = Object.assign(host, {
			kernel,
			runningTasks: 0,
			tasksOpen: false,
			ensureTasksWatcher: vi.fn(async () => {
				// Simulate disconnected shell: intentionally does not call watchTasks.
			}),
		}) as unknown as LoamShell;

		await toggleTasksPanel(shell, true);

		expect(shell.ensureTasksWatcher).toHaveBeenCalledTimes(1);
		expect(getTasksController(shell)).toBeUndefined();
		expect(kernel.subscribe).not.toHaveBeenCalled();
	});
});
