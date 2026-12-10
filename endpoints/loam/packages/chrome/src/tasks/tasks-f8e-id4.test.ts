/**
 * Regression test for F8e finding ID 4: Refresh button uses `aria-disabled` (never `?disabled`)
 * and `handleRefresh()` guards `this.loading` so keyboard focus is never dropped on refresh.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@lushly-dev/fast-element', () => ({
	css: (strings: TemplateStringsArray, ...values: unknown[]) =>
		strings.reduce((acc, s, i) => acc + s + String(values[i] ?? ''), ''),
	html: (strings: TemplateStringsArray, ...values: unknown[]) => ({ strings, values }),
	observable: () => {},
	when: (cond: unknown, tpl: unknown) => ({ cond, tpl }),
	ref: (name: string) => ({ ref: name }),
	FASTElement: class {
		static define() {}
	},
	Updates: { next: () => Promise.resolve() },
}));

import { LoamTasksPanel, tasksPanelDefinition } from './task-panel.js';
import type { TasksController } from './task-watcher.js';

describe('F8e ID 4: Refresh button aria-disabled and handleRefresh loading guard', () => {
	it('binds aria-disabled instead of ?disabled and ignores handleRefresh while loading', () => {
		const tpl = tasksPanelDefinition.template as unknown as {
			strings: TemplateStringsArray;
			values: Array<(x: Partial<LoamTasksPanel>) => unknown>;
		};
		const joined = tpl.strings.join('{{}}');
		expect(joined).not.toContain('?disabled=');
		expect(joined).toContain('aria-disabled="');
		const idx = tpl.strings.findIndex((s) => s.includes('aria-disabled="'));
		expect(idx).toBeGreaterThanOrEqual(0);
		expect(tpl.values[idx]?.({ loading: true })).toBe('true');
		expect(tpl.values[idx]?.({ loading: false })).toBeNull();

		const refresh = vi.fn(async () => {});
		const panel = new LoamTasksPanel();
		panel.controller = { refresh } as unknown as TasksController;
		panel.loading = true;
		panel.handleRefresh();
		expect(refresh).not.toHaveBeenCalled();

		panel.loading = false;
		panel.handleRefresh();
		expect(refresh).toHaveBeenCalledTimes(1);
	});
});
