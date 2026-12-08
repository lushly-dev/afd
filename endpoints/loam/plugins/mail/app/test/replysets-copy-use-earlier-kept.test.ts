// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a reply's Save of unknown outcome kept apart once its copy
 * showed the reply sent, then another reply typed on another copy and used on the first. One finding of the seventh
 * review of #4453, in a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, viewOf } from './replyset-copies.js';
import { replysetData, written } from './replyset-fixtures.js';
import { failed, ok } from './scripted.js';

const UNKNOWN = /Whether this was saved is not known/;
const sentOne = () =>
	ok(replysetData(1, 5, [{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)]));

describe('V9: using other writing on a copy keeps a kept draft’s lost Save (#4453)', () => {
	it('review 71: the kept writing’s outcome is still said after Use', async () => {
		const { view, mail } = viewOf({ 'mail-replyset-update': [failed('MOUNT_TIMEOUT', 'late')] });
		await view.openSet(1);
		view.typeReply(1, 'Mine.');
		expect(await view.saveReply(1)).toBe(false);
		mail.now = sentOne();
		await view.recheck();
		expect(view.notice?.text).toMatch(UNKNOWN);
		mail.now = ok(anew(1, 4, written(3)));
		await view.recheck();
		view.typeReply(2, 'Theirs two.');
		mail.now = sentOne();
		await view.recheck();
		view.useEarlier();
		expect(view.unsent.map((each) => each.text)).toContain('Mine.');
		expect(view.notice?.text).toMatch(UNKNOWN);
	});
});
