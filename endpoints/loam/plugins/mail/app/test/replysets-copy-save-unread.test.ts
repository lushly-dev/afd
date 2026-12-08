// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a Save refused for another copy and not read again, then
 * Check again. One finding of the review of #4453's second commit, in a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, DAY, viewOf } from './replyset-copies.js';
import { MADE, written } from './replyset-fixtures.js';
import { failed, ok } from './scripted.js';

describe('V9: Check again after a Save refused for another copy (#4453)', () => {
	const refused = async () => {
		const made = viewOf({
			'mail-replyset-update': [
				failed('REPLYSET_CHANGED', 'not the set read', { details: { createdAt: MADE + DAY } }),
			],
		});
		await made.view.openSet(1);
		made.view.typeShared('Friday instead.');
		made.mail.now = failed('STORE_FAILED', 'busy');
		expect(await made.view.saveSet()).toBe(false);
		expect(made.view.notice?.text).toMatch(/another set now has this one's place/);
		return made;
	};

	it('review 20: once the other copy is read, Mail’s refusal goes, the writing waiting as from an earlier copy', async () => {
		const { view, mail } = await refused();
		mail.now = ok(anew(1, 4, written(3)));
		await view.recheck();
		expect(view.set?.createdAt).toBe(MADE + DAY);
		expect(view.earlier).toBe(true);
		expect(view.notice?.text ?? '').not.toMatch(/another set now has this one's place/);
	});

	it('review 20: while Mail still cannot be read, Mail’s refusal stays, never replaced by the failed read’s', async () => {
		const { view } = await refused();
		await view.recheck();
		expect(view.notice?.text).toMatch(/another set now has this one's place/);
	});
});
