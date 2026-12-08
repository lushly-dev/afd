// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): reopening a set the list showed sent as another copy, when
 * the set's own read fails. One finding of the review of #4453's second commit, in a file of its own so it is proven
 * apart.
 */

import { describe, expect, it } from 'vitest';
import { DAY, row, viewOf } from './replyset-copies.js';
import { MADE } from './replyset-fixtures.js';
import { failed, ok } from './scripted.js';

describe('V9: writing from an earlier copy, when only the list read the copy now held (#4453)', () => {
	it('review 18: it waits as from an earlier copy, never said sent from the other copy’s row', async () => {
		const { view, mail } = viewOf();
		await view.openSet(1);
		view.typeReply(1, 'Mine one.');
		mail.list = ok({
			replysets: [row(MADE + DAY, { state: 'sent', sentReplies: 3 })],
			nextCursor: null,
		});
		await view.openList();
		mail.now = failed('STORE_FAILED', 'busy');
		await view.openSet(1);
		expect(view.set).toBeNull();
		expect(view.earlier).toBe(true);
		expect(view.unsent).toEqual([
			{ label: 'Your text for reply 1, typed on an earlier copy', text: 'Mine one.' },
		]);
		expect(view.unsentNote).not.toMatch(/Mail sent/);
	});
});
