// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a preview refused for another copy and not read again, then a
 * preview of the copy shown past what Loam shows whole, then the other copy read. One finding of the fourth review of
 * #4453, in a file of its own so it is proven apart.
 */

import { measurePreview, PREVIEW_LIMITS_V1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { anew, DAY, viewOf } from './replyset-copies.js';
import { MADE, partPreview, replysetData, written } from './replyset-fixtures.js';
import { lastPreview, previewIds, refusedPreviewText } from './replyset-kit.js';
import { failed, ok } from './scripted.js';

describe('V9: a preview’s refusal is of the copy it was read on (#4453)', () => {
	it('review 44: shown the other copy, the earlier copy’s previews go', async () => {
		const longText = 'x'.repeat(70_000);
		const { view, mail } = viewOf({
			'mail-replyset-part-preview': [
				failed('PREVIEW_CHANGED', 'not this set', { details: { createdAt: MADE + DAY } }),
				ok(partPreview(1, 4, [{ reply: 1, text: longText }])),
			],
		});
		mail.now = ok(replysetData(1, 4, [{ reply: 1, text: longText }, ...written(2, 2)]));
		await view.openSet(1);
		mail.now = failed('STORE_FAILED', 'busy');
		await previewIds(view, [1]);
		expect(view.set?.createdAt).toBe(MADE);
		expect(refusedPreviewText(view)).toMatch(/PREVIEW_CHANGED/);
		await previewIds(view, [1]);
		const oversized = lastPreview(view);
		expect(oversized && 'raw' in oversized && measurePreview(oversized.raw).bytes).toBeGreaterThan(
			PREVIEW_LIMITS_V1.maxBytes
		);
		mail.now = ok(anew(1, 4, written(3)));
		await view.recheck();
		expect(view.set?.createdAt).toBe(MADE + DAY);
		expect(view.batchPreviews).toEqual([]);
	});
});
