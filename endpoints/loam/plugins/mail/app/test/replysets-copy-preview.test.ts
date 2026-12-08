// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a preview of one copy and another at its revision.
 * One finding of the review of #4453's first commit, in a file of its own so its case is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, DAY, viewOf } from './replyset-copies.js';
import { MADE, written } from './replyset-fixtures.js';
import { ok } from './scripted.js';

describe('V9: a preview of one copy, and another at its revision (#4453)', () => {
	it('review 12: what was chosen and previewed on the earlier copy goes, with no false word on Mail’s answer', async () => {
		const { view, mail } = viewOf();
		await view.openSet(1);
		view.choose(1, true);
		await view.review();
		expect(view.canSend).toBe(true);
		mail.now = ok(anew(1, 4, written(3)));
		await view.refresh();
		expect(view.set?.createdAt).toBe(MADE + DAY);
		expect(view.canSend).toBe(false);
		expect(view.preview).toBeNull();
		expect(view.chosen).toEqual([]);
		expect(view.ceiling).toBeNull();
	});
});
