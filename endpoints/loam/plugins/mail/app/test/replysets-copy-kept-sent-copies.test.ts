// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): writing kept apart for a reply one copy showed sent, then
 * writing for the same reply number kept apart on another copy. Each copy's stays. One finding of the fifth review of
 * #4453, in a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, viewOf } from './replyset-copies.js';
import { replysetData, written } from './replyset-fixtures.js';
import { ok } from './scripted.js';

describe('V9: writing kept apart is kept by copy and reply (#4453)', () => {
	it('review 46: writing kept on another copy for the same reply number never replaces the first', async () => {
		const { view, mail } = viewOf();
		await view.openSet(1);
		view.typeReply(2, 'Mine two.');
		const sentTwo = [...written(1), { reply: 2, state: 'sent', text: 'Yes.' }, ...written(1, 3)];
		mail.now = ok(replysetData(1, 5, sentTwo));
		await view.recheck();
		mail.now = ok(anew(1, 4, written(3)));
		await view.recheck();
		expect(view.earlier).toBe(false);
		view.typeReply(2, 'Theirs two.');
		mail.now = ok(anew(1, 5, sentTwo));
		await view.recheck();
		expect(view.unsent).toEqual([
			{ label: 'Your text for reply 2, typed on an earlier copy of this set', text: 'Mine two.' },
			{
				label: 'Your text for reply 2 (Mail sent its saved version; compare in Sent)',
				text: 'Theirs two.',
			},
		]);
	});
});
