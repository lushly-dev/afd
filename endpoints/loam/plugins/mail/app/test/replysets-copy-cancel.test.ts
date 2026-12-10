// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a Cancel refused for another copy.
 * One finding of the review of #4453's first commit, in a file of its own so its case is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { DAY, viewOf } from './replyset-copies.js';
import { MADE } from './replyset-fixtures.js';
import { actIds, previewIds } from './replyset-kit.js';
import { failed } from './scripted.js';

describe('V9: a Cancel refused for another copy (#4453)', () => {
	it('review 8: a Cancel refused for another copy and not read again says confirming sends nothing, and its question goes', async () => {
		const { view, mail } = viewOf({
			'mail-replyset-update': [
				failed('REPLYSET_CHANGED', 'not the set read', { details: { createdAt: MADE + DAY } }),
			],
			'mail-replyset-part-send': [
				failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } }),
			],
		});
		await view.openSet(1);
		await previewIds(view, [1]);
		await actIds(view, [1]);
		expect(view.canCancel).toBe(true);
		mail.now = failed('STORE_FAILED', 'busy');
		await view.cancelSend();
		expect(view.notice?.text).toMatch(/confirming that question now sends nothing/);
		expect(view.waiting).toBe(false);
	});
});
