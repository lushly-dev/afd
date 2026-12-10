// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a preview answered for a revision of the copy shown after a
 * read moved that copy to a newer revision is moot, refused or not (findings 315 and 320). One finding of the fifth
 * review of #4453, in a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { viewOf } from './replyset-copies.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { holdingNext } from './replyset-holding.js';
import { previewIds } from './replyset-kit.js';
import { failed, ok } from './scripted.js';

/** Set 1 open, a read of revision 5 landed while the preview of revision 4 is held. */
async function movedWhileHeld() {
	const held = holdingNext();
	const { view, mail } = viewOf({}, { wrap: held.wrap });
	await view.openSet(1);
	held.hold('mail-replyset-show');
	const early = view.refresh();
	held.hold('mail-replyset-part-preview');
	const reviewing = previewIds(view, [1]);
	mail.now = ok(replysetData(1, 5, written(3)));
	await held.answer('mail-replyset-show', ok(replysetData(1, 5, written(3))));
	await early;
	expect(view.set?.revision).toBe(5);
	return { held, view, mail, reviewing };
}

describe('V9: a preview of an older revision of the copy shown is moot (#4453)', () => {
	it('review 45: its refusal leaves no preview or note on the newer revision', async () => {
		const { held, view, reviewing } = await movedWhileHeld();
		await held.answer('mail-replyset-part-preview', failed('PREVIEW_CHANGED', 'moved'));
		await reviewing;
		expect(view.batchPreviews).toEqual([]);
		expect(view.outcome).not.toMatch(/This changed since you looked/);
	});

	it('review 45: its preview is not shown on the newer revision, though the read again fails', async () => {
		const { held, view, mail, reviewing } = await movedWhileHeld();
		mail.now = failed('STORE_FAILED', 'busy');
		await held.answer('mail-replyset-part-preview', ok(partPreview(1, 4, written(1))));
		await reviewing;
		expect(view.batchPreviews).toEqual([]);
		expect(view.batch?.revision).toBe(5);
	});
});
