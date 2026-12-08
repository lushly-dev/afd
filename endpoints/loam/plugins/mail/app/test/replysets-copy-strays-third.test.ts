// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): writing used on a second copy that has no place for it, then
 * a third copy that has. It is said to have no place only on the copy it was used on. One finding of the fifth review
 * of #4453, in a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, DAY, question, viewOf } from './replyset-copies.js';
import { MADE, replysetData, written } from './replyset-fixtures.js';
import { ok } from './scripted.js';

describe('V9: writing without a place on one copy is not said so on another (#4453)', () => {
	it('review 55: on a third copy with that question, it is not said to have none', async () => {
		const { view, mail } = viewOf();
		mail.now = ok(replysetData(1, 4, written(3), { questions: [question] }));
		await view.openSet(1);
		view.typeAnswer(9, 'Thursday.');
		mail.now = ok(anew(1, 4, written(3)));
		await view.refresh();
		view.useEarlier();
		expect(view.unsent[0]?.label).toMatch(/this set has no such question/);
		const third = replysetData(1, 4, written(3), { questions: [question] });
		third.replyset.createdAt = MADE + 2 * DAY;
		mail.now = ok(third);
		await view.refresh();
		expect(view.unsent).toEqual([
			{ label: 'Your answer to question 9, typed on an earlier copy', text: 'Thursday.' },
		]);
	});
});
