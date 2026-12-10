// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a part send Mail refuses because another set now has the id,
 * read again at once and shown that other copy. One finding of the third review of #4453, in a file of its own so it is
 * proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, DAY, viewOf } from './replyset-copies.js';
import { MADE, written } from './replyset-fixtures.js';
import { actIds, lastOutcome, lastPreview, outcomeNoticeText, previewIds } from './replyset-kit.js';
import { failed, ok } from './scripted.js';

describe('V9: a send refused for another copy says why on that copy (#4453)', () => {
	it('review 23: the refusal stays said once the copy it names is read, never "Nothing sent yet" alone', async () => {
		const { view, mail, named } = viewOf({
			'mail-replyset-part-send': [
				failed('PREVIEW_CHANGED', 'not the set previewed', { details: { createdAt: MADE + DAY } }),
			],
		});
		await view.openSet(1);
		await previewIds(view, [1]);
		const preview = lastPreview(view);
		expect(preview && 'raw' in preview).toBe(true);
		mail.now = ok(anew(1, 4, written(3)));
		await actIds(view, [1]);
		expect(named('mail-replyset-part-send')).toHaveLength(1);
		expect(view.set?.createdAt).toBe(MADE + DAY);
		expect(outcomeNoticeText(view)).toMatch(
			/Mail refused at .*PREVIEW_CHANGED.*This send did not run/
		);
		expect(lastOutcome(view)?.copy).toBe(MADE + DAY);
		expect(view.waiting).toBe(false);
	});
});
