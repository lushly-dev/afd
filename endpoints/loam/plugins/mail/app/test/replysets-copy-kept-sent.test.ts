// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): writing kept apart because one copy showed its reply sent,
 * then another copy shown. One finding of the fourth review of #4453, in a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, viewOf } from './replyset-copies.js';
import { replysetData, written } from './replyset-fixtures.js';
import { ok } from './scripted.js';

describe('V9: writing kept apart on one copy is not said sent on another (#4453)', () => {
	it('review 35: on the other copy it is labelled as typed on an earlier copy, never as sent', async () => {
		const { view, mail } = viewOf();
		await view.openSet(1);
		view.typeReply(2, 'Mine two.');
		mail.now = ok(
			replysetData(1, 5, [
				...written(1),
				{ reply: 2, state: 'sent', text: 'Yes.' },
				...written(1, 3),
			])
		);
		await view.recheck();
		expect(view.unsent.map((row) => row.label)).toEqual([
			'Your text for reply 2 (Mail sent its saved version; compare in Sent)',
		]);
		mail.now = ok(anew(1, 4, written(3)));
		await view.recheck();
		const labels = view.unsent.map((row) => row.label);
		expect(labels).toHaveLength(1);
		expect(labels[0]).toMatch(/typed on an earlier copy/);
		expect(labels.join(' ')).not.toMatch(/Mail sent/);
		expect(view.unsentNote).not.toMatch(/Mail sent what this was typed for/);
		expect(view.unsent[0]?.text).toBe('Mine two.');
	});
});
