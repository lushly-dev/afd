// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): writing kept apart on one copy for a reply, and a draft for
 * the same reply number on the copy shown that the list shows sent. Each row is labelled by its own copy. One request
 * for a test of the fifth review of #4453, in a file of its own.
 */

import { describe, expect, it } from 'vitest';
import { anew, DAY, row, viewOf } from './replyset-copies.js';
import { MADE, replysetData, written } from './replyset-fixtures.js';
import { failed, ok } from './scripted.js';

describe('V9: kept writing and a shown draft for one reply number are labelled apart (#4453)', () => {
	it('review 48: the earlier copy’s is said as such, the shown copy’s as sent', async () => {
		const { view, mail } = viewOf();
		await view.openSet(1);
		view.typeReply(2, 'Mine two.');
		const sentTwo = [...written(1), { reply: 2, state: 'sent', text: 'Yes.' }, ...written(1, 3)];
		mail.now = ok(replysetData(1, 5, sentTwo));
		await view.recheck();
		mail.now = ok(anew(1, 4, written(3)));
		await view.recheck();
		view.typeReply(2, 'Theirs two.');
		const sentRow = row(MADE + DAY, { revision: 5, state: 'sent', sentReplies: 3 });
		mail.list = ok({ replysets: [sentRow], nextCursor: null });
		await view.openList();
		mail.now = failed('STORE_FAILED', 'busy');
		await view.openSet(1);
		expect(view.set?.createdAt).toBe(MADE + DAY);
		expect(view.unsent).toEqual([
			{ label: 'Your text for reply 2, typed on an earlier copy of this set', text: 'Mine two.' },
			{
				label: 'Your text for reply 2 (Mail sent its saved version; compare in Sent)',
				text: 'Theirs two.',
			},
		]);
	});
});
