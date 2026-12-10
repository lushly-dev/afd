// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a preview refused for its revision alone, the read after it
 * showing another copy. One finding of the fourth review of #4453, in a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, DAY, viewOf } from './replyset-copies.js';
import { MADE } from './replyset-fixtures.js';
import { previewIds } from './replyset-kit.js';
import { failed, ok } from './scripted.js';

describe('V9: the note of a command on one copy is not said on another (#4453)', () => {
	it('review 41: the other copy’s state is said, not "check it and send again"', async () => {
		const { view, mail } = viewOf({
			'mail-replyset-part-preview': [failed('PREVIEW_CHANGED', 'moved')],
		});
		await view.openSet(1);
		const sent = [1, 2, 3].map((reply) => ({ reply, state: 'sent', text: 'Yes.' }));
		mail.now = ok(anew(1, 6, sent));
		await previewIds(view, [1]);
		expect(view.set?.createdAt).toBe(MADE + DAY);
		expect(view.outcome).not.toMatch(/check it and send again/);
		expect(view.outcome).toMatch(/^Every reply was sent/);
	});
});
