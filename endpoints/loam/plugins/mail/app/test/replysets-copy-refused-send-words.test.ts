// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): the words of a part send Mail refuses because another set
 * has the id. One finding of the fourth review of #4453, in a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, DAY, viewOf } from './replyset-copies.js';
import { MADE, written } from './replyset-fixtures.js';
import { actIds, outcomeNoticeText, previewIds } from './replyset-kit.js';
import { failed, ok } from './scripted.js';

describe('V9: a send refused for another copy says another set has the id (#4453)', () => {
	it('review 36: never only "This changed since you looked"', async () => {
		const { view, mail } = viewOf({
			'mail-replyset-part-send': [
				failed('PREVIEW_CHANGED', 'not the set previewed', { details: { createdAt: MADE + DAY } }),
			],
		});
		await view.openSet(1);
		await previewIds(view, [1]);
		mail.now = ok(anew(1, 4, written(3)));
		await actIds(view, [1]);
		expect(outcomeNoticeText(view)).toMatch(
			/^Mail refused at .*: another set now has this one's place, as after Mail's data was restored \(PREVIEW_CHANGED\)\. This send did not run$/
		);
	});

	it('review 36: a send refused for its revision alone is still said as changed', async () => {
		const { view } = viewOf({
			'mail-replyset-part-send': [failed('PREVIEW_CHANGED', 'moved')],
		});
		await view.openSet(1);
		await previewIds(view, [1]);
		await actIds(view, [1]);
		expect(outcomeNoticeText(view)).toMatch(/This changed since you looked/);
		expect(outcomeNoticeText(view)).not.toMatch(/another set/);
	});
});
