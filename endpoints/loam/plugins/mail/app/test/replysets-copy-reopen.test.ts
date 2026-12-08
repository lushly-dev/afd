// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): reopening a set the list showed made anew.
 * One finding of the review of #4453's first commit, in a file of its own so its case is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { DAY, row, viewOf } from './replyset-copies.js';
import { MADE } from './replyset-fixtures.js';
import { failed, ok } from './scripted.js';

describe('V9: reopening a set the list showed made anew (#4453)', () => {
	it('review 11: the earlier copy is not kept on screen with the new copy’s facts while the set is read', async () => {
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
		expect(view.state).toBe('');
	});
});
