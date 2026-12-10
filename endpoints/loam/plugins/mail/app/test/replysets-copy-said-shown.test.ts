// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a preview refused as of another copy, then a read
 * showing the copy already on screen again. One finding of the sixth review of #4453's third commit, in a file of its
 * own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { DAY, viewOf } from './replyset-copies.js';
import { MADE } from './replyset-fixtures.js';
import { previewIds } from './replyset-kit.js';
import { failed } from './scripted.js';

const REPLACED = /Another set now has this one's place/;
const replaced = failed('PREVIEW_CHANGED', 'not the set previewed', {
	details: { createdAt: MADE + DAY },
});

describe('V9: what was said of another copy goes once the copy shown is read again (#4453)', () => {
	it('review 61: a preview’s refusal naming another copy', async () => {
		const { view } = viewOf({ 'mail-replyset-part-preview': [replaced] });
		await view.openSet(1);
		await previewIds(view, [1]);
		expect(view.set?.createdAt).toBe(MADE);
		expect(view.batchOutcomes).toEqual([]);
		expect(view.notice?.text ?? '').not.toMatch(REPLACED);
	});
});
