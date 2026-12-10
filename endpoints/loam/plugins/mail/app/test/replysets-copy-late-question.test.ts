// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a read showing another copy lands while a part send on the
 * earlier copy waits, and Loam's question for that send is answered after it. One finding of the third review of #4453,
 * in a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, viewOf } from './replyset-copies.js';
import { written } from './replyset-fixtures.js';
import { holdingNext } from './replyset-holding.js';
import { actIds, previewIds } from './replyset-kit.js';
import { failed, ok } from './scripted.js';

describe('V9: a question asked on an earlier copy is not held on the copy read since (#4453)', () => {
	it('review 26: no waiting send, no Cancel and no update named on the other copy', async () => {
		const held = holdingNext();
		const { view, named } = viewOf(
			{
				'mail-replyset-part-send': [
					failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } }),
				],
				'mail-replyset-update': [ok(anew(1, 5, written(3)))],
			},
			{ wrap: held.wrap }
		);
		await view.openSet(1);
		await previewIds(view, [1]);
		held.hold('mail-replyset-show');
		const refreshing = view.refresh();
		held.hold('mail-replyset-part-send');
		const sending = actIds(view, [1]);
		await held.answer('mail-replyset-show', ok(anew(1, 4, written(3))));
		await refreshing;
		await held.answer(
			'mail-replyset-part-send',
			failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } })
		);
		await sending;
		await view.refresh();
		expect(view.set?.revision).toBe(4);
		expect(view.waiting).toBe(false);
		expect(view.canCancel).toBe(false);
		expect(view.saveNote).toBe('');
		await view.cancelSend();
		expect(named('mail-replyset-update')).toHaveLength(0);
	});
});
