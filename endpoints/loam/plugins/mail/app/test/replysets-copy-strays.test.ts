// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): writing kept apart from two copies.
 * One finding of the review of #4453's first commit, in a file of its own so its case is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, question, viewOf } from './replyset-copies.js';
import { replysetData, written } from './replyset-fixtures.js';
import { ok } from './scripted.js';

describe('V9: writing kept apart from two copies (#4453)', () => {
	it('review 5: writing without a place on the copy, beside writing for a reply it shows sent, is never said sent as a group', async () => {
		const { view, mail } = viewOf();
		mail.now = ok(replysetData(1, 4, written(3), { questions: [question] }));
		await view.openSet(1);
		view.typeAnswer(9, 'Thursday.');
		view.typeReply(1, 'Mine one.');
		mail.now = ok(
			anew(1, 4, [{ reply: 1, state: 'sent', text: 'Theirs.' }, ...written(2, 2)], {
				state: 'partial',
			})
		);
		await view.refresh();
		view.useEarlier();
		expect(view.unsent.map((each) => each.text)).toEqual(
			expect.arrayContaining(['Thursday.', 'Mine one.'])
		);
		expect(view.unsentNote).not.toMatch(/Mail sent/);
	});
});
