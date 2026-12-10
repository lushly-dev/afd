// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a preview Mail refuses naming another copy says that another
 * set has the id, as a send's refusal does, not that the set changed. One finding of the fifth review of #4453, in a
 * file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, DAY, viewOf } from './replyset-copies.js';
import { MADE, written } from './replyset-fixtures.js';
import { outcomeNoticeText, previewIds } from './replyset-kit.js';
import { failed, ok } from './scripted.js';

describe('V9: a preview refused for another set under the id says so (#4453)', () => {
	it('review 56: its refusal names another set, not a change', async () => {
		const replaced = failed('PREVIEW_CHANGED', 'not this set', {
			details: { createdAt: MADE + DAY },
		});
		const { view, mail } = viewOf({ 'mail-replyset-part-preview': [replaced] });
		await view.openSet(1);
		mail.now = ok(anew(1, 4, written(3)));
		await previewIds(view, [1]);
		expect(view.set?.createdAt).toBe(MADE + DAY);
		expect(outcomeNoticeText(view)).toMatch(/Another set now has this one's place/);
		expect(outcomeNoticeText(view)).not.toMatch(/This changed since you looked/);
	});
});
