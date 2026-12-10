/**
 * Regression test for F8e finding ID 23: shows a "Loading…" message when `loading && !hasTasks`
 * instead of a blank body, and removes the duplicate `[hidden]` CSS rule.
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

describe('F8e ID 23: Loading… state when loading && !hasTasks and single [hidden] rule', () => {
	it('renders Loading… when loading && !hasTasks and has only one [hidden] CSS rule', () => {
		const tpl = tasksPanelDefinition.template as unknown as {
			strings: TemplateStringsArray;
			values: Array<(x: Partial<LoamTasksPanel>) => unknown>;
		};
		const joined = tpl.strings.join('{{}}');
		expect(joined).toContain('Loading…');
		const loadingIdx = tpl.strings.findIndex((s) => s.includes('Loading…')) - 1;
		expect(loadingIdx).toBeGreaterThanOrEqual(0);
		// Hidden binding for "Loading…" paragraph: hidden === false when loading && !hasTasks.
		expect(tpl.values[loadingIdx]?.({ loading: true, hasTasks: false })).toBe(false);
		expect(tpl.values[loadingIdx]?.({ loading: false, hasTasks: false })).toBe(true);
		expect(tpl.values[loadingIdx]?.({ loading: true, hasTasks: true })).toBe(true);

		const cssText = String(tasksPanelDefinition.styles[1]);
		expect(cssText.match(/\[hidden\]\s*\{/g)).toHaveLength(1);
	});
});
