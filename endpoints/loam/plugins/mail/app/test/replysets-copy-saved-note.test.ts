// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a Save that succeeds on one copy, read again at once and shown
 * another. One finding of the third review of #4453, in a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, viewOf } from './replyset-copies.js';
import { replysetData, written } from './replyset-fixtures.js';
import { ok } from './scripted.js';

describe('V9: what a Save said of one copy is not said of another (#4453)', () => {
	it('review 27: "Saved" goes once the read after it shows another copy, which shows its own state', async () => {
		const { view, mail } = viewOf({
			'mail-replyset-update': [
				ok(replysetData(1, 5, written(3), { sharedText: 'Friday instead.' })),
			],
		});
		await view.openSet(1);
		view.typeShared('Friday instead.');
		mail.now = ok(
			anew(
				1,
				5,
				written(3, 1).map((reply) => ({ ...reply, state: 'sent' }))
			)
		);
		expect(await view.saveSet()).toBe(true);
		expect(view.set?.state).toBe('sent');
		expect(view.outcome).not.toMatch(/Saved/);
		expect(view.outcome).toMatch(/^Every reply was sent/);
	});
});
