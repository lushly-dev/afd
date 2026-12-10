// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a part preview or part send Mail refuses as of another copy,
 * not read again, while a question asked on the earlier copy waits. One finding of the review of #4453's second commit,
 * in a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { DAY, viewOf } from './replyset-copies.js';
import { MADE, partPreview, written } from './replyset-fixtures.js';
import { actIds, previewIds } from './replyset-kit.js';
import { failed, ok } from './scripted.js';

const pending = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });
const replaced = failed('PREVIEW_CHANGED', 'not the set previewed', {
	details: { createdAt: MADE + DAY },
});
const previewed = ok(partPreview(1, 4, written(1)));

describe('V9: a send refused as of another copy lets the earlier copy’s question go (#4453)', () => {
	it('review 21: a part preview refused for another copy', async () => {
		const { view, mail } = viewOf({
			'mail-replyset-part-preview': [previewed, replaced],
			'mail-replyset-part-send': [pending],
		});
		await view.openSet(1);
		await previewIds(view, [1]);
		await actIds(view, [1]);
		expect(view.waiting).toBe(true);
		mail.now = failed('STORE_FAILED', 'busy');
		await previewIds(view, [1]);
		expect(view.waiting).toBe(false);
	});

	it('review 21: a part send refused for another copy', async () => {
		const { view, mail } = viewOf({
			'mail-replyset-part-preview': [previewed],
			'mail-replyset-part-send': [pending, replaced],
		});
		await view.openSet(1);
		await previewIds(view, [1]);
		await actIds(view, [1]);
		expect(view.waiting).toBe(true);
		await previewIds(view, [1]);
		mail.now = failed('STORE_FAILED', 'busy');
		await actIds(view, [1]);
		expect(view.waiting).toBe(false);
	});
});
