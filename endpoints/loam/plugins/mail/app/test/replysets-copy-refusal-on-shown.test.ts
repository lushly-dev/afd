// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a read of the other copy lands while a send or a preview is
 * in flight, and Mail then refuses that command naming the copy now shown. One finding of the fourth review of #4453,
 * in a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, DAY, viewOf } from './replyset-copies.js';
import { MADE, written } from './replyset-fixtures.js';
import { holdingNext } from './replyset-holding.js';
import { failed, ok } from './scripted.js';

const replaced = () =>
	failed('PREVIEW_CHANGED', 'not the set previewed', { details: { createdAt: MADE + DAY } });

describe('V9: a refusal naming the copy now shown is said on it (#4453)', () => {
	it('review 39: a send’s refusal is said once the other copy is already shown', async () => {
		const held = holdingNext();
		const { view, mail } = viewOf({ 'mail-replyset-part-send': [replaced()] }, { wrap: held.wrap });
		await view.openSet(1);
		view.choose(1, true);
		await view.review();
		held.hold('mail-replyset-show');
		const early = view.refresh();
		held.hold('mail-replyset-part-send');
		const sending = view.send();
		await held.answer('mail-replyset-show', ok(anew(1, 4, written(3))));
		await early;
		expect(view.set?.createdAt).toBe(MADE + DAY);
		mail.now = ok(anew(1, 4, written(3)));
		await held.answer('mail-replyset-part-send', replaced());
		await sending;
		expect(view.notice?.text).toMatch(/This send did not run/);
	});

	it('review 39: a preview’s refusal is said once the other copy is already shown', async () => {
		const held = holdingNext();
		const { view, mail } = viewOf(
			{ 'mail-replyset-part-preview': [replaced()] },
			{ wrap: held.wrap }
		);
		await view.openSet(1);
		view.choose(1, true);
		held.hold('mail-replyset-show');
		const early = view.refresh();
		held.hold('mail-replyset-part-preview');
		const reviewing = view.review();
		await held.answer('mail-replyset-show', ok(anew(1, 4, written(3))));
		await early;
		expect(view.set?.createdAt).toBe(MADE + DAY);
		mail.now = ok(anew(1, 4, written(3)));
		await held.answer('mail-replyset-part-preview', replaced());
		await reviewing;
		expect(view.ceiling?.code).toBe('PREVIEW_CHANGED');
		expect(view.canSend).toBe(false);
	});
});
