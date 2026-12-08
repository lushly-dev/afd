// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a reply's Save of unknown outcome, then a Save of it refused
 * because another copy now holds the id, then the first copy read again. One finding of the seventh review of #4453, in
 * a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { DAY, viewOf } from './replyset-copies.js';
import { MADE } from './replyset-fixtures.js';
import { failed } from './scripted.js';

const UNKNOWN = /Whether this was saved is not known/;

describe('V9: another copy’s refusal says nothing of a lost Save (#4453)', () => {
	it('review 70: the lost Save’s outcome is still said once the first copy is read again', async () => {
		const { view } = viewOf({
			'mail-replyset-update': [
				failed('MOUNT_TIMEOUT', 'late'),
				failed('REPLYSET_CHANGED', 'not the set read', { details: { createdAt: MADE + DAY } }),
			],
		});
		await view.openSet(1);
		view.typeReply(1, 'Mine.');
		expect(await view.saveReply(1)).toBe(false);
		expect(view.notice?.text).toMatch(UNKNOWN);
		expect(await view.saveReply(1)).toBe(false);
		await view.recheck();
		expect(view.set?.createdAt).toBe(MADE);
		expect(view.replies.find((each) => each.reply === 1)?.text).toBe('Mine.');
		expect(view.notice?.text).toMatch(UNKNOWN);
	});
});
