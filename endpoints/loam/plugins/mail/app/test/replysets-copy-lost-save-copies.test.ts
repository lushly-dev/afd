// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a reply's Save of unknown outcome on one copy, kept apart once
 * that copy showed the reply sent, then a Save of the same reply on another copy, then the first copy shown again. One
 * finding of the sixth review of #4453's third commit, in a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, viewOf } from './replyset-copies.js';
import { replysetData, written } from './replyset-fixtures.js';
import { failed, ok } from './scripted.js';

const UNKNOWN = /Whether this was saved is not known/;
const sentOne = () =>
	ok(replysetData(1, 5, [{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)]));

describe('V9: a lost Save’s outcome is kept by the copy it was typed on (#4453)', () => {
	it('review 64: a Save of the same reply on another copy leaves it said on the first', async () => {
		const { view, mail } = viewOf({
			'mail-replyset-update': [
				failed('MOUNT_TIMEOUT', 'late'),
				ok(anew(1, 5, [{ reply: 1, text: 'Theirs.' }, ...written(2, 2)])),
			],
		});
		await view.openSet(1);
		view.typeReply(1, 'Mine.');
		expect(await view.saveReply(1)).toBe(false);
		mail.now = sentOne();
		await view.recheck();
		expect(view.notice?.text).toMatch(UNKNOWN);
		mail.now = ok(anew(1, 4, written(3)));
		await view.recheck();
		expect(view.notice?.text ?? '').not.toMatch(UNKNOWN);
		view.typeReply(1, 'Theirs.');
		expect(await view.saveReply(1)).toBe(true);
		mail.now = sentOne();
		await view.recheck();
		expect(view.unsent.map((each) => each.text)).toContain('Mine.');
		expect(view.notice?.text).toMatch(UNKNOWN);
	});
});
