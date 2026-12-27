/** Defining `loam-status-action`: once, and again where it failed. */
import { afterEach, describe, expect, it, vi } from 'vitest';

const define = vi.hoisted(() => vi.fn<() => Promise<void>>());

vi.mock('@lushly-dev/fast-element', () => ({
	attr: () => () => {},
	css: () => '',
	html: () => ({}),
	FASTElement: Object.assign(class {}, { define }),
}));

import { defineStatusAction } from './status-action.js';

describe('defineStatusAction', () => {
	afterEach(() => vi.unstubAllGlobals());

	it('tries again after a definition that failed, and defines it once', async () => {
		let defined = false;
		vi.stubGlobal('customElements', { get: () => (defined ? {} : undefined) });
		define.mockRejectedValueOnce(new Error('refused')).mockImplementation(async () => {
			defined = true;
		});
		await expect(Promise.all([defineStatusAction(), defineStatusAction()])).rejects.toThrow(
			'refused'
		);
		expect(define).toHaveBeenCalledTimes(1);
		await Promise.all([defineStatusAction(), defineStatusAction()]);
		await defineStatusAction();
		expect(define).toHaveBeenCalledTimes(2);
	});
});
