/**
 * Regression test for F8e finding ID 10: `accessEpoch` guards in-flight `readTask`/`cancelTask`
 * across `accessChanged`, transient `task-list` failure preserves rows & pollers, and `readTask`
 * surfaces non-NOT_FOUND/UNREADABLE lane errors.
 */
import type { KernelEvent, LoamKernel } from '@lushly-dev/loam-kernel';
import { describe, expect, it, vi } from 'vitest';
import {
	getTasksController,
	type TaskRecordV1,
	type TasksWatcherShell,
	watchTasks,
} from './task-watcher.js';

describe('F8e ID 10: accessEpoch, transient list preservation, and readTask errors', () => {
	it('preserves rows on transient list failure, surfaces readTask lane errors, and drops stale reads/cancels after accessChanged', async () => {
		const listeners = new Set<(event: KernelEvent) => void>();
		const timers = new Map<number, () => void>();
		let nextId = 1;
		const t1: TaskRecordV1 = {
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

		let failList = false;
		let readMode: 'defer' | 'timeout' = 'defer';
		let resolveRead!: (v: unknown) => void;
		let resolveCancel!: (v: unknown) => void;
		let postSwitchList = false;

		const kernel = {
			call: vi.fn(async (name: string) => {
				if (name === 'task-list') {
					if (postSwitchList) return { success: true, data: { tasks: [] } };
					if (failList) {
						return {
							success: false,
							error: { code: 'MOUNT_TIMEOUT', message: 'Timed out', suggestion: 'Try again' },
						};
					}
					return { success: true, data: { tasks: [t1] } };
				}
				if (name === 'task-get') {
					if (readMode === 'timeout') {
						return {
							success: false,
							error: {
								code: 'MOUNT_UNREACHABLE',
								message: 'Mail mount offline',
								suggestion: 'Check connection',
							},
						};
					}
					return new Promise((r) => {
						resolveRead = r;
					});
				}
				if (name === 'task-cancel') {
					return new Promise((r) => {
						resolveCancel = r;
					});
				}
				return { success: true, data: {} };
			}),
			listCommands: vi.fn(() => []),
			subscribe: vi.fn((l: (event: KernelEvent) => void) => {
				listeners.add(l);
				return () => listeners.delete(l);
			}),
		} as unknown as LoamKernel;

		const shell: TasksWatcherShell = { kernel, runningTasks: 0 };
		const stop = watchTasks(shell, kernel, {
			isVisible: () => true,
			setTimer: (fn) => {
				const id = nextId++;
				timers.set(id, fn);
				return id;
			},
			clearTimer: (h) => {
				timers.delete(h as number);
			},
		});
		for (let i = 0; i < 6; i++) await Promise.resolve();
		const ctrl = getTasksController(shell);
		if (!ctrl) throw new Error('expected controller');

		// 1. Transient list failure preserves existing rows & pollers and sets error.
		failList = true;
		await ctrl.refresh();
		expect(ctrl.snapshot().tasks).toHaveLength(1);
		expect(shell.runningTasks).toBe(1);
		expect(timers.size).toBe(1);
		expect(ctrl.snapshot().error).toContain('Timed out');

		// 2. readTask lane error surfaces in snapshot.error.
		readMode = 'timeout';
		await ctrl.readTask(t1.id);
		expect(ctrl.snapshot().error).toContain('Mail mount offline');

		// 3. accessChanged invalidates in-flight readTask & cancelTask.
		readMode = 'defer';
		failList = false;
		const inflightRead = ctrl.readTask(t1.id);
		const inflightCancel = ctrl.cancelTask(t1.id);

		postSwitchList = true;
		for (const l of listeners) {
			l({
				command: 'auth-sign-out',
				interface: 'palette',
				success: true,
				mutation: true,
				actorChanged: true,
			});
		}
		for (let i = 0; i < 6; i++) await Promise.resolve();
		expect(ctrl.snapshot().tasks).toEqual([]);

		resolveRead({
			success: true,
			data: {
				task: { ...t1, state: 'completed' },
				result: { success: true, data: { secret: 'person-a' } },
			},
		});
		resolveCancel({
			success: true,
			data: { task: { ...t1, state: 'cancelled', cancelRequested: true } },
		});
		await inflightRead;
		expect((await inflightCancel).ok).toBe(false);
		expect(ctrl.snapshot().tasks).toEqual([]);
		expect(ctrl.snapshot().results.size).toBe(0);
		stop();
	});
});
