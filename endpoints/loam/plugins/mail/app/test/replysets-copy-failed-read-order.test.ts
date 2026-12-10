// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a read begun before a command Mail refused naming another
 * copy fails after that refusal. One finding of the fourth review of #4453, in a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, DAY, viewOf } from './replyset-copies.js';
import { MADE, written } from './replyset-fixtures.js';
import { holdingNext } from './replyset-holding.js';
import { actIds, lastOutcome, previewIds } from './replyset-kit.js';
import { failed, ok, settle } from './scripted.js';

const replaced = () =>
	failed('PREVIEW_CHANGED', 'not the set previewed', { details: { createdAt: MADE + DAY } });

describe('V9: a read older than a refusal naming another copy says nothing when it fails (#4453)', () => {
	it('review 42: after a send’s refusal, no "Couldn’t refresh" from the older read', async () => {
		const held = holdingNext();
		const { view } = viewOf({ 'mail-replyset-part-send': [replaced()] }, { wrap: held.wrap });
		await view.openSet(1);
		await previewIds(view, [1]);
		held.hold('mail-replyset-show');
		const early = view.refresh(); // Begun before the send.
		held.hold('mail-replyset-show'); // The send's read again.
		const sending = actIds(view, [1]);
		await settle();
		const said = lastOutcome(view);
		expect(said?.notice?.text).toMatch(/This send did not run/);
		await held.answer('mail-replyset-show', failed('STORE_FAILED', 'busy'));
		await early;
		expect(view.outcome).not.toMatch(/Couldn’t refresh/);
		expect(lastOutcome(view)).toBe(said);
		await held.answer('mail-replyset-show', ok(anew(1, 4, written(3))));
		await sending;
	});

	it('review 42: after a preview’s refusal, the older read’s failure replaces nothing', async () => {
		const held = holdingNext();
		const { view } = viewOf({ 'mail-replyset-part-preview': [replaced()] }, { wrap: held.wrap });
		await view.openSet(1);
		held.hold('mail-replyset-show');
		const early = view.refresh();
		held.hold('mail-replyset-show');
		const reviewing = previewIds(view, [1]);
		await settle();
		await held.answer('mail-replyset-show', failed('STORE_FAILED', 'busy'));
		await early;
		expect(view.notice?.code ?? '').not.toBe('STORE_FAILED');
		expect(view.outcome).not.toMatch(/Couldn’t refresh/);
		await held.answer('mail-replyset-show', ok(anew(1, 4, written(3))));
		await reviewing;
		expect(lastOutcome(view)?.kind).toBe('refused');
		expect(lastOutcome(view)?.notice?.text).toMatch(/PREVIEW_CHANGED/);
	});
});
