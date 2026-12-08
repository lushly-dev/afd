// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): writing kept apart on one copy, then the same words saved for
 * the same reply number on another. A Save lets go the writing kept from its own copy alone. One finding of the fifth
 * review of #4453, in a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, viewOf } from './replyset-copies.js';
import { replysetData, written } from './replyset-fixtures.js';
import { ok } from './scripted.js';

const saved = () => anew(1, 5, [{ reply: 1, text: 'Sounds good.' }, ...written(2, 2)]);

describe('V9: a Save on one copy keeps writing kept apart on another (#4453)', () => {
	it('review 53: the same words saved on the other copy leave the first copy’s kept writing', async () => {
		const { view, mail } = viewOf({ 'mail-replyset-update': [ok(saved())] });
		await view.openSet(1);
		view.typeReply(1, 'Sounds good.');
		mail.now = ok(
			replysetData(1, 5, [{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)])
		);
		await view.recheck();
		mail.now = ok(anew(1, 4, written(3)));
		await view.recheck();
		view.typeReply(1, 'Sounds good.');
		mail.now = ok(saved());
		expect(await view.saveReply(1)).toBe(true);
		expect(view.unsent).toEqual([
			{
				label: 'Your text for reply 1, typed on an earlier copy of this set',
				text: 'Sounds good.',
			},
		]);
	});
});
