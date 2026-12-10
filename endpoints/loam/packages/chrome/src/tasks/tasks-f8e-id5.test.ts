/**
 * Regression test for F8e finding ID 5: dialog binds `aria-busy="true"` / `null` (never `?aria-busy`
 * which emits invalid `aria-busy=""`).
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

import { type LoamTasksPanel, tasksPanelDefinition } from './task-panel.js';

describe('F8e ID 5: dialog aria-busy binding', () => {
	it('emits aria-busy="true" when loading and null when idle (never ?aria-busy)', () => {
		const tpl = tasksPanelDefinition.template as unknown as {
			strings: TemplateStringsArray;
			values: Array<(x: Partial<LoamTasksPanel>) => unknown>;
		};
		const joined = tpl.strings.join('{{}}');
		expect(joined).not.toContain('?aria-busy');
		expect(joined).toContain('aria-busy="');
		const idx = tpl.strings.findIndex((s) => s.includes('aria-busy="'));
		expect(idx).toBeGreaterThanOrEqual(0);
		expect(tpl.values[idx]?.({ loading: true })).toBe('true');
		expect(tpl.values[idx]?.({ loading: false })).toBeNull();
	});
});
