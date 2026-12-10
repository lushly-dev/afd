/**
 * Regression test for F8e finding ID 14: removes duplicate `[hidden]` & redundant `max-inline-size: 92vw`,
 * skips inbox notification on user-initiated Cancel, and formats `agent:<id>` cleanly.
 */
import type { KernelEvent, LoamKernel } from '@lushly-dev/loam-kernel';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@lushly-dev/fast-element', () => ({
	css: (strings: TemplateStringsArray, ...values: unknown[]) =>
		strings.reduce((acc, s, i) => acc + s + String(values[i] ?? ''), ''),
	html: () => ({}),
	observable: () => {},
	when: () => ({}),
	ref: () => ({}),
	FASTElement: class {
		static define() {}
	},
	Updates: { next: () => Promise.resolve() },
}));

import { tasksPanelDefinition } from './task-panel.js';
import {
	formatStartedBy,
	getTasksController,
	type TaskRecordV1,
	type TasksWatcherShell,
	watchTasks,
} from './task-watcher.js';

describe('F8e ID 14: CSS cleanup, skip own cancel inbox notice, and agent:<id> formatting', () => {
	it('omits duplicate [hidden] and redundant max-inline-size: 92vw, skips user-cancel notification, and formats agent ids', async () => {
		const cssText = String(tasksPanelDefinition.styles[1]);
		expect(cssText.match(/\[hidden\]\s*\{/g)).toHaveLength(1);
		expect(cssText).not.toContain('max-inline-size: 92vw');

		expect(formatStartedBy('agent:agt_0123456789abcdef', (i) => i)).toBe(
			'Started by Agent (agt_0123…)'
		);
		expect(formatStartedBy('agent:agt_123', (i) => i)).toBe('Started by Agent (agt_123)');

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
		const calls: string[] = [];
		const kernel = {
			call: vi.fn(async (name: string) => {
				calls.push(name);
				if (name === 'task-list') return { success: true, data: { tasks: [t1] } };
				if (name === 'task-cancel') {
					return {
						success: true,
						data: { task: { ...t1, state: 'cancelled', cancelRequested: true } },
					};
				}
				return { success: true, data: {} };
			}),
			listCommands: vi.fn(() => []),
			subscribe: vi.fn((_l: (e: KernelEvent) => void) => () => {}),
		} as unknown as LoamKernel;

		const shell: TasksWatcherShell = { kernel, runningTasks: 0 };
		const stop = watchTasks(shell, kernel, {
			isVisible: () => true,
			setTimer: () => 1,
			clearTimer: () => {},
		});
		for (let i = 0; i < 6; i++) await Promise.resolve();
		const ctrl = getTasksController(shell);
		if (!ctrl) throw new Error('expected controller');

		const res = await ctrl.cancelTask(t1.id);
		expect(res.ok).toBe(true);
		expect(calls.filter((c) => c === 'notification-push')).toHaveLength(0);
		stop();
	});
});
