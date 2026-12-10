// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): the set previewed, the list read showing another copy, and the
 * set reopened with a read that fails. One finding of the third review of #4453, in a file of its own so it is proven
 * apart.
 */

import { describe, expect, it } from 'vitest';
import { DAY, row, viewOf } from './replyset-copies.js';
import { MADE } from './replyset-fixtures.js';
import { lastPreview, previewIds } from './replyset-kit.js';
import { failed, ok } from './scripted.js';

describe('V9: reopening on another copy lets the earlier copy’s preview go, read or not (#4453)', () => {
	it('review 32: no preview or outcome of the earlier copy is kept when the read fails', async () => {
		const { view, mail } = viewOf();
		await view.openSet(1);
		await previewIds(view, [1]);
		expect(lastPreview(view)).not.toBeNull();
		mail.list = ok({ replysets: [row(MADE + DAY)], nextCursor: null });
		await view.openList();
		mail.now = failed('STORE_FAILED', 'busy');
		await view.openSet(1);
		expect(view.set).toBeNull();
		expect(view.batch).toBeNull();
		expect(view.batchPreviews).toEqual([]);
		expect(view.batchOutcomes).toEqual([]);
	});
});
