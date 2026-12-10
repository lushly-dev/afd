// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): reopening a set whose read is another copy at the revision
 * that was previewed. One finding of the review of #4453's second commit, in a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, viewOf } from './replyset-copies.js';
import { MADE, written } from './replyset-fixtures.js';
import { lastPreview, previewIds } from './replyset-kit.js';
import { ok } from './scripted.js';

describe('V9: reopening onto another copy at the revision previewed (#4453)', () => {
	for (const [kind, text] of [
		['the same', 'Yes.'],
		['other', 'Theirs.'],
	] as const)
		it(`review 19: with ${kind} text, nothing previewed on the earlier copy stays, and no false word`, async () => {
			const { view, mail } = viewOf();
			await view.openSet(1);
			await previewIds(view, [1]);
			const preview = lastPreview(view);
			expect(preview && 'raw' in preview).toBe(true);
			await view.openList();
			mail.now = ok(anew(1, 4, [{ reply: 1, text, differs: true }, ...written(2, 2)]));
			await view.openSet(1);
			expect(view.set?.createdAt).not.toBe(MADE);
			expect(view.batch?.copy).not.toBe(MADE);
			expect(view.batchPreviews).toEqual([]);
			expect(view.batchOutcomes).toEqual([]);
			expect(view.notice).toBeNull();
			expect(view.batch?.revision).toBe(4);
		});
});
