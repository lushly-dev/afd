// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a reply's Save of unknown outcome, the writing used on another
 * copy, then used back on the first. A request for a test from the eighth review of #4453, in a file of its own.
 */

import { describe, expect, it } from 'vitest';
import { anew, viewOf } from './replyset-copies.js';
import { replysetData, written } from './replyset-fixtures.js';
import { failed, ok } from './scripted.js';

const UNKNOWN = /Whether this was saved is not known/;

describe('V9: Use lets go the lost Saves of the drafts it moves (#4453)', () => {
	it('review 74: moved away and back, the draft’s lost Save is not said', async () => {
		const { view, mail } = viewOf({ 'mail-replyset-update': [failed('MOUNT_TIMEOUT', 'late')] });
		await view.openSet(1);
		view.typeReply(1, 'Mine.');
		expect(await view.saveReply(1)).toBe(false);
		expect(view.notice?.text).toMatch(UNKNOWN);
		mail.now = ok(anew(1, 4, written(3)));
		await view.recheck();
		view.useEarlier();
		mail.now = ok(replysetData(1, 4, written(3)));
		await view.recheck();
		view.useEarlier();
		expect(view.replies.find((each) => each.reply === 1)?.text).toBe('Mine.');
		expect(view.notice?.text ?? '').not.toMatch(UNKNOWN);
	});
});
