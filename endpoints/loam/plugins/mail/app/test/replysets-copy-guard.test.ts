// @vitest-environment happy-dom
/**
 * V9's unsaved-writing guard (#4338) and a set made anew under an id it has seen (#4453): what an open of another set
 * would let go counts writing that waits from an earlier copy, and writing used on a copy that has no place for it.
 */

import { describe, expect, it } from 'vitest';
import { anew, question, viewOf } from './replyset-copies.js';
import { replysetData, written } from './replyset-fixtures.js';
import { ok } from './scripted.js';

describe('V9: the guard counts writing by copy (#4338, #4453)', () => {
	it('writing from an earlier copy counts, even as the copy shown has the same words', async () => {
		const { view, mail } = viewOf();
		await view.openSet(1);
		view.typeReply(2, 'Thursday.');
		mail.now = ok(anew(1, 4, [...written(1), { reply: 2, text: 'Thursday.' }, ...written(1, 3)]));
		await view.refresh();
		expect(view.earlier).toBe(true);
		expect(view.writing).toBe(1);
		expect(view.apart).toBe(false);
	});

	it('writing used on a copy without a place for it counts as kept apart until discarded', async () => {
		const { view, mail } = viewOf();
		mail.now = ok(replysetData(1, 4, written(3), { questions: [question] }));
		await view.openSet(1);
		view.typeAnswer(9, 'Thursday.');
		mail.now = ok(anew(1, 4, written(3)));
		await view.refresh();
		view.useEarlier();
		expect(view.unsent[0]?.label).toMatch(/this set has no such question/);
		expect(view.writing).toBe(1);
		expect(view.apart).toBe(true);
		view.discardUnsent();
		expect(view.writing).toBeNull();
	});
});
