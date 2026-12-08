// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a copy that shows a reply sent while earlier writing waits.
 * One finding of the review of #4453's first commit, in a file of its own so its case is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, viewOf } from './replyset-copies.js';
import { written } from './replyset-fixtures.js';
import { ok } from './scripted.js';

describe('V9: a copy that shows a reply sent, while writing from an earlier copy waits (#4453)', () => {
	it('review 10: the writing stays with the earlier writing until the person chooses, then moves apart', async () => {
		const { view, mail } = viewOf();
		await view.openSet(1);
		view.typeReply(1, 'Mine one.');
		mail.now = ok(
			anew(1, 4, [{ reply: 1, state: 'sent', text: 'Theirs.' }, ...written(2, 2)], {
				state: 'partial',
			})
		);
		await view.refresh();
		expect(view.earlier).toBe(true);
		expect(view.unsent.map((each) => each.label).join(' ')).toMatch(/typed on an earlier copy/);
		expect(view.unsentNote).not.toMatch(/Mail sent/);
		view.useEarlier();
		expect(view.earlier).toBe(false);
		expect(view.unsent.map((each) => each.text)).toEqual(['Mine one.']);
	});
});
