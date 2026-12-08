// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a Save refused for another copy and not read again, while a
 * read begun before the Save is still in flight. One finding of the third review of #4453, in a file of its own so it is
 * proven apart.
 */

import { describe, expect, it } from 'vitest';
import { DAY, viewOf } from './replyset-copies.js';
import { MADE, replysetData, written } from './replyset-fixtures.js';
import { holdingNext } from './replyset-holding.js';
import { failed, ok } from './scripted.js';

describe('V9: a read begun before a Save never settles its refusal for another copy (#4453)', () => {
	it('review 29: Mail’s refusal stays once the earlier read of the first copy lands', async () => {
		const held = holdingNext();
		const { view, mail } = viewOf(
			{
				'mail-replyset-update': [
					failed('REPLYSET_CHANGED', 'not the set read', { details: { createdAt: MADE + DAY } }),
				],
			},
			{ wrap: held.wrap }
		);
		await view.openSet(1);
		view.typeShared('Friday instead.');
		mail.now = ok(replysetData(1, 5, written(3)));
		await view.refresh();
		expect(view.set?.revision).toBe(5);
		held.hold('mail-replyset-show');
		const refreshing = view.refresh();
		mail.now = failed('STORE_FAILED', 'busy');
		expect(await view.saveSet()).toBe(false);
		expect(view.notice?.text).toMatch(/another set now has this one's place/);
		await held.answer('mail-replyset-show', ok(replysetData(1, 5, written(3))));
		await refreshing;
		expect(view.notice?.text).toMatch(/another set now has this one's place/);
	});
});
