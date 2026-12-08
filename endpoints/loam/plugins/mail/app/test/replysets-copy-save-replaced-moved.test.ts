// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a Save refused for another copy, Mail not read again, after a
 * read moved the copy shown to a newer revision while it was in flight. One finding of the fourth review of #4453, in a
 * file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { DAY, viewOf } from './replyset-copies.js';
import { MADE, replysetData, written } from './replyset-fixtures.js';
import { holdingNext } from './replyset-holding.js';
import { failed, ok } from './scripted.js';

describe('V9: a Save refused for another copy is said after the copy shown moved (#4453)', () => {
	it('review 43: Mail’s refusal is said, until a read settles it', async () => {
		const held = holdingNext();
		const { view, mail } = viewOf({}, { wrap: held.wrap });
		await view.openSet(1);
		view.typeShared('Friday instead.');
		held.hold('mail-replyset-show');
		const early = view.refresh();
		held.hold('mail-replyset-update');
		const saving = view.saveSet();
		await held.answer('mail-replyset-show', ok(replysetData(1, 5, written(3))));
		await early;
		expect(view.set?.revision).toBe(5);
		mail.now = failed('STORE_FAILED', 'busy');
		await held.answer(
			'mail-replyset-update',
			failed('REPLYSET_CHANGED', 'not the set read', { details: { createdAt: MADE + DAY } })
		);
		expect(await saving).toBe(false);
		expect(view.notice?.text).toMatch(/another set now has this one's place/);
		await view.recheck();
		expect(view.notice?.text).toMatch(/another set now has this one's place/);
	});
});
