// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a reply typed on one copy, then another copy shown with that
 * reply being sent, and its kept draft discarded. One finding of the eighth review of #4453, in a file of its own so it
 * is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, viewOf } from './replyset-copies.js';
import { written } from './replyset-fixtures.js';
import { ok } from './scripted.js';

describe('V9: no discard reaches writing that waits from an earlier copy (#4453)', () => {
	it('review 78: the earlier copy’s reply stays', async () => {
		const { view, mail } = viewOf();
		await view.openSet(1);
		view.typeReply(1, 'Mine on A.');
		mail.now = ok(anew(1, 4, [{ reply: 1, text: 'Yes.', state: 'sending' }, ...written(2, 2)]));
		await view.recheck();
		expect(view.earlier).toBe(true);
		view.discardKept(1);
		expect(view.earlier).toBe(true);
	});
});
