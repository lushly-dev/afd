// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): writing kept apart on one copy once it showed the reply sent,
 * then other writing for the same reply typed on a later copy and used on the first. One finding of the eighth review of
 * #4453, in a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, viewOf } from './replyset-copies.js';
import { replysetData, written } from './replyset-fixtures.js';
import { ok } from './scripted.js';

const sentOne = () =>
	ok(replysetData(1, 5, [{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)]));

describe('V9: writing used on a copy is kept beside what that copy already kept (#4453)', () => {
	it('review 73: both texts for the reply stay until used or discarded', async () => {
		const { view, mail } = viewOf();
		await view.openSet(1);
		view.typeReply(1, 'Mine.');
		mail.now = sentOne();
		await view.recheck();
		mail.now = ok(anew(1, 4, written(3)));
		await view.recheck();
		view.typeReply(1, 'Theirs.');
		mail.now = sentOne();
		await view.recheck();
		view.useEarlier();
		const texts = view.unsent.map((each) => each.text);
		expect(texts).toContain('Mine.');
		expect(texts).toContain('Theirs.');
	});
});
