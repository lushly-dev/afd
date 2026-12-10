// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a read of another copy lands while a preview is in flight, and
 * Mail refuses the preview naming that copy. Its "changed" note is of the copy asked on alone. One finding of the fifth
 * review of #4453, in a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, DAY, viewOf } from './replyset-copies.js';
import { MADE, written } from './replyset-fixtures.js';
import { holdingNext } from './replyset-holding.js';
import { previewIds } from './replyset-kit.js';
import { failed, ok } from './scripted.js';

const sent = () =>
	anew(
		1,
		4,
		written(3).map((reply) => ({ ...reply, state: 'sent' }))
	);

describe('V9: a preview refused for the copy shown since says no change over it (#4453)', () => {
	it('review 51: the other copy’s own state is said, not "This changed since you looked"', async () => {
		const replaced = failed('PREVIEW_CHANGED', 'not this set', {
			details: { createdAt: MADE + DAY },
		});
		const held = holdingNext();
		const { view, mail } = viewOf(
			{ 'mail-replyset-part-preview': [replaced] },
			{ wrap: held.wrap }
		);
		await view.openSet(1);
		held.hold('mail-replyset-show');
		const early = view.refresh();
		held.hold('mail-replyset-part-preview');
		const reviewing = previewIds(view, [1]);
		mail.now = ok(sent());
		await held.answer('mail-replyset-show', ok(sent()));
		await early;
		expect(view.set?.createdAt).toBe(MADE + DAY);
		await held.answer('mail-replyset-part-preview', replaced);
		await reviewing;
		expect(view.outcome).not.toMatch(/This changed since you looked/);
		expect(view.outcome).toMatch(/Every reply was sent/);
	});
});
