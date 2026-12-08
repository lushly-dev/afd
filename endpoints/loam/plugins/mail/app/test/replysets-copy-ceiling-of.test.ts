// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a preview refused for another copy and not read again, then a
 * preview of the copy shown past what Loam shows whole, then the other copy read. One finding of the fourth review of
 * #4453, in a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, DAY, viewOf } from './replyset-copies.js';
import { MADE, partPreview, written } from './replyset-fixtures.js';
import { failed, ok } from './scripted.js';

describe('V9: a preview’s ceiling is of the copy it was read on (#4453)', () => {
	it('review 44: shown the other copy, the earlier copy’s ceiling goes', async () => {
		const { view, mail } = viewOf({
			'mail-replyset-part-preview': [
				failed('PREVIEW_CHANGED', 'not this set', { details: { createdAt: MADE + DAY } }),
				ok(partPreview(1, 4, [{ reply: 1, text: 'x'.repeat(70_000) }])),
			],
		});
		await view.openSet(1);
		view.choose(1, true);
		mail.now = failed('STORE_FAILED', 'busy');
		await view.review();
		expect(view.set?.createdAt).toBe(MADE);
		expect(view.ceiling?.code).toBe('PREVIEW_CHANGED');
		await view.review();
		expect(view.ceiling?.text).toMatch(/too long for Loam to show whole/);
		mail.now = ok(anew(1, 4, written(3)));
		await view.recheck();
		expect(view.set?.createdAt).toBe(MADE + DAY);
		expect(view.ceiling).toBeNull();
	});
});
