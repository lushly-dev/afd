// @vitest-environment happy-dom
/**
 * V9 and a part send's question answered after a read of the same copy moved the set past the revision it was asked at
 * (#4453): the question can send nothing, so it is never held. One finding of the sixth review of #4453's third commit,
 * in a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { row, viewOf } from './replyset-copies.js';
import { MADE, replysetData, written } from './replyset-fixtures.js';
import { holdingNext } from './replyset-holding.js';
import { actIds, previewIds } from './replyset-kit.js';
import { failed, ok } from './scripted.js';

const pending = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });

describe('V9: a question asked at a revision a newer read has passed is not held (#4453)', () => {
	it('review 63: in the editor, its read again failing', async () => {
		const held = holdingNext();
		const { view, mail } = viewOf({}, { wrap: held.wrap });
		await view.openSet(1);
		await previewIds(view, [1]);
		held.hold('mail-replyset-show');
		const refreshing = view.refresh();
		held.hold('mail-replyset-part-send');
		const sending = actIds(view, [1]);
		await held.answer('mail-replyset-show', ok(replysetData(1, 5, written(3))));
		await refreshing;
		mail.now = failed('STORE_FAILED', 'busy');
		await held.answer('mail-replyset-part-send', pending);
		await sending;
		expect(view.set?.revision).toBe(5);
		expect(view.waiting).toBe(false);
		expect(view.saveNote).toBe('');
	});

	it('review 63: on the list, read at the newer revision', async () => {
		const held = holdingNext();
		const { view, mail } = viewOf({}, { wrap: held.wrap });
		await view.openSet(1);
		await previewIds(view, [1]);
		held.hold('mail-replyset-part-send');
		const sending = actIds(view, [1]);
		mail.list = ok({ replysets: [row(MADE, { revision: 5 })], nextCursor: null });
		await view.openList();
		await held.answer('mail-replyset-part-send', pending);
		await sending;
		expect(view.rows[0]?.note ?? '').toBe('');
	});
});
