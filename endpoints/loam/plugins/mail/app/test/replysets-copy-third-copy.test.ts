// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a read of a second copy lands while a send or a preview of the
 * first is in flight, and Mail then refuses that command naming a third. The refusal is said, and the third copy read.
 * One finding of the fifth review of #4453, in a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, DAY, viewOf } from './replyset-copies.js';
import { MADE, replysetData, written } from './replyset-fixtures.js';
import { holdingNext } from './replyset-holding.js';
import { actIds, lastOutcome, outcomeNoticeText, previewIds } from './replyset-kit.js';
import { failed, ok } from './scripted.js';

const THIRD = MADE + 2 * DAY;
const third = () => {
	const made = replysetData(1, 4, written(3));
	made.replyset.createdAt = THIRD;
	return made;
};
const refused = () =>
	failed('PREVIEW_CHANGED', 'not the set previewed', { details: { createdAt: THIRD } });

describe('V9: a refusal naming a third copy, the second shown since, is said (#4453)', () => {
	it('review 54: a send’s refusal is said, and the third copy read', async () => {
		const held = holdingNext();
		const { view, mail } = viewOf({ 'mail-replyset-part-send': [refused()] }, { wrap: held.wrap });
		await view.openSet(1);
		await previewIds(view, [1]);
		held.hold('mail-replyset-show');
		const early = view.refresh();
		held.hold('mail-replyset-part-send');
		const sending = actIds(view, [1]);
		await held.answer('mail-replyset-show', ok(anew(1, 4, written(3))));
		await early;
		expect(view.set?.createdAt).toBe(MADE + DAY);
		mail.now = ok(third());
		await held.answer('mail-replyset-part-send', refused());
		await sending;
		expect(view.set?.createdAt).toBe(THIRD);
		expect(outcomeNoticeText(view)).toMatch(/another set now has this one's place/);
	});

	it('review 54: a preview’s refusal is said, and the third copy read', async () => {
		const held = holdingNext();
		const { view, mail } = viewOf(
			{ 'mail-replyset-part-preview': [refused()] },
			{ wrap: held.wrap }
		);
		await view.openSet(1);
		held.hold('mail-replyset-show');
		const early = view.refresh();
		held.hold('mail-replyset-part-preview');
		const reviewing = previewIds(view, [1]);
		await held.answer('mail-replyset-show', ok(anew(1, 4, written(3))));
		await early;
		expect(view.set?.createdAt).toBe(MADE + DAY);
		mail.now = ok(third());
		await held.answer('mail-replyset-part-preview', refused());
		await reviewing;
		expect(view.set?.createdAt).toBe(THIRD);
		expect(lastOutcome(view)?.kind).toBe('refused');
		expect(outcomeNoticeText(view)).toMatch(/PREVIEW_CHANGED/);
	});
});
