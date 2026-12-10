// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a reply typed on one copy, then a send on another copy
 * cancelled, then the first copy changed by another writer and the reply saved. One finding of the eighth review of
 * #4453, in a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, viewOf } from './replyset-copies.js';
import { replysetData, written } from './replyset-fixtures.js';
import { actIds, previewIds } from './replyset-kit.js';
import { failed, ok } from './scripted.js';

describe('V9: a Cancel on another copy moves no draft of this one (#4453)', () => {
	it('review 76: the reply’s Save still names the revision it was typed on', async () => {
		const { view, mail, named } = viewOf({
			'mail-replyset-part-send': [
				failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } }),
			],
			'mail-replyset-update': [ok(anew(1, 5, written(3)))],
		});
		await view.openSet(1);
		view.typeReply(1, 'Mine on A.');
		mail.now = ok(anew(1, 4, written(3)));
		await view.recheck();
		await previewIds(view, [1]);
		await actIds(view, [1]);
		await view.cancelSend();
		mail.now = ok(replysetData(1, 5, [{ reply: 1, text: 'Other writer on A.' }, ...written(2, 2)]));
		await view.recheck();
		await view.saveReply(1);
		const saves = named('mail-replyset-update');
		expect(saves.at(-1)?.input.revision).toBe(4);
	});
});
