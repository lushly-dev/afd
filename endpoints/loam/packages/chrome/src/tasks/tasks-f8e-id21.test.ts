/**
 * Regression test for F8e finding ID 21: `shell.tasksOpen` is only set after `panel.open` succeeds,
 * `#autoReadIds` clears on `handleClose()`, and rejected `kernel.call` promises in `readTask`,
 * `cancelTask`, and `runTaskState` are caught cleanly.
 */
import type { KernelEvent, LoamKernel } from '@lushly-dev/loam-kernel';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@lushly-dev/fast-element', () => ({
	css: () => '',
	html: () => ({}),
	observable: () => {},
	when: () => ({}),
	ref: () => ({}),
	FASTElement: class {
		static define() {}
	},
	Updates: { next: () => Promise.resolve() },
}));
vi.stubGlobal('customElements', { get: () => undefined });

import { LoamTasksPanel, toggleTasksPanel } from './task-panel.js';
import {
	getTasksController,
	type TaskRecordV1,
	type TasksController,
	type TasksWatcherShell,
	watchTasks,
} from './task-watcher.js';

describe('F8e ID 21: tasksOpen gating, #autoReadIds reset, and rejected kernel.call catching', () => {
	it('clears #autoReadIds on close, keeps tasksOpen false when dialog cannot open, and catches rejected kernel calls', async () => {
		const t1: TaskRecordV1 = {
			id: 'tsk_aaaaaaaaaaaaaaaaaaaaaaaaaa',
			instance: 'mail',
			command: 'mail-sync',
			state: 'completed',
			startedBy: 'person',
			createdAt: 100,
			lastReadAt: 100,
			expiresAt: 86_500_000,
			cancelRequested: false,
		};

		// 1. Clearing #autoReadIds on close retries readTask on reopen.
		const readTask = vi.fn(async () => {});
		const ctrl: TasksController = {
			snapshot: () => ({ tasks: [t1], results: new Map(), loading: false, error: null }),
			subscribe: () => () => {},
			refresh: async () => {},
			readTask,
			cancelTask: async () => ({ ok: true, message: '' }),
			runTaskState: async () => ({ ok: true, text: '' }),
			appTitle: () => 'Mail',
			commandTitle: (c) => c,
			taskStateOf: () => undefined,
		};
		const panel = new LoamTasksPanel();
		const dialog = {
			open: false,
			showModal() {
				this.open = true;
			},
			close() {
				this.open = false;
				panel.handleClose();
			},
		};
		panel.dialog = dialog as unknown as HTMLDialogElement;
		await panel.open(ctrl);
		expect(readTask).toHaveBeenCalledTimes(1);
		panel.close(false);
		await panel.open(ctrl);
		expect(readTask).toHaveBeenCalledTimes(2);
		panel.close(false);

		// 2. toggleTasksPanel keeps shell.tasksOpen false when dialog.showModal is unavailable.
		const broken = new LoamTasksPanel();
		const fakeShell = {
			kernel: {
				call: vi.fn(async () => ({ success: true, data: { tasks: [] } })),
				listCommands: vi.fn(() => []),
				subscribe: vi.fn(() => () => {}),
			},
			shadowRoot: { querySelector: () => broken },
			ownerDocument: {
				visibilityState: 'visible',
				addEventListener: () => {},
				removeEventListener: () => {},
			},
			tasksOpen: false,
			runningTasks: 0,
		};
		await toggleTasksPanel(fakeShell as never, true);
		expect(fakeShell.tasksOpen).toBe(false);

		// 3. Rejected promises in readTask / cancelTask / runTaskState are caught cleanly.
		let rejectCalls = false;
		const kernel = {
			call: vi.fn(async (name: string) => {
				if (rejectCalls) throw new Error('boom');
				if (name === 'task-list') return { success: true, data: { tasks: [t1] } };
				return { success: true, data: {} };
			}),
			listCommands: vi.fn(() => [{ name: 'mail-status', title: 'Mail status' }]),
			subscribe: vi.fn((_l: (e: KernelEvent) => void) => () => {}),
		} as unknown as LoamKernel;
		const wShell: TasksWatcherShell = { kernel, runningTasks: 0 };
		const stop = watchTasks(wShell, kernel, {
			isVisible: () => true,
			setTimer: () => 1,
			clearTimer: () => {},
		});
		for (let i = 0; i < 6; i++) await Promise.resolve();
		const watcherCtrl = getTasksController(wShell);
		if (!watcherCtrl) throw new Error('expected controller');
		rejectCalls = true;
		await expect(watcherCtrl.readTask(t1.id)).resolves.toBeUndefined();
		await expect(watcherCtrl.cancelTask(t1.id)).resolves.toEqual({
			ok: false,
			message: 'Could not cancel task.',
		});
		await expect(watcherCtrl.runTaskState('mail-status')).resolves.toEqual({
			ok: false,
			text: 'Could not read Mail status.',
		});
		stop();
	});
});
