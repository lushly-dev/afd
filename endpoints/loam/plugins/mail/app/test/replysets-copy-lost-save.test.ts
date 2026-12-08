// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a Save of unknown outcome on one copy, then the list and the
 * set read again showing another. One finding of the third review of #4453, in a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, DAY, row, viewOf } from './replyset-copies.js';
import { MADE, written } from './replyset-fixtures.js';
import { failed, ok } from './scripted.js';

describe('V9: a lost Save on an earlier copy is not said over its writing (#4453)', () => {
	it('review 30: once another copy is shown, the earlier writing waits without the lost Save’s notice', async () => {
		const { view, mail } = viewOf({ 'mail-replyset-update': [failed('MOUNT_TIMEOUT', 'late')] });
		await view.openSet(1);
		view.typeShared('Friday instead.');
		expect(await view.saveSet()).toBe(false);
		expect(view.notice?.text).toMatch(/Whether this was saved is not known/);
		mail.list = ok({ replysets: [row(MADE + DAY)], nextCursor: null });
		await view.openList();
		mail.now = ok(anew(1, 4, written(3)));
		await view.openSet(1);
		expect(view.earlier).toBe(true);
		expect(view.notice?.text ?? '').not.toMatch(/Whether this was saved is not known/);
	});
});
