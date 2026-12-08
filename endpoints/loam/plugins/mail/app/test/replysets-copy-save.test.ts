// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a Save refused for another copy.
 * One finding of the review of #4453's first commit, in a file of its own so its case is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, DAY, viewOf } from './replyset-copies.js';
import { MADE, written } from './replyset-fixtures.js';
import { failed, ok } from './scripted.js';

describe('V9: a Save refused for another copy (#4453)', () => {
	const replaced = () =>
		failed('REPLYSET_CHANGED', 'not the set read', { details: { createdAt: MADE + DAY } });

	it('review 9: read again, the writing waits as from an earlier copy, never told to Save again over the change', async () => {
		const { view, mail } = viewOf({ 'mail-replyset-update': [replaced()] });
		await view.openSet(1);
		view.typeShared('Friday instead.');
		mail.now = ok(anew(1, 4, written(3)));
		expect(await view.saveSet()).toBe(false);
		expect(view.earlier).toBe(true);
		await view.refresh();
		await view.openSet(1);
		expect(view.notice?.text ?? '').not.toMatch(/Save again/);
	});

	it('review 9: not read again, Mail’s refusal is said, never as a change to Save over', async () => {
		const { view, mail } = viewOf({ 'mail-replyset-update': [replaced()] });
		await view.openSet(1);
		view.typeShared('Friday instead.');
		mail.now = failed('STORE_FAILED', 'busy');
		expect(await view.saveSet()).toBe(false);
		expect(view.notice?.text).toMatch(/another set now has this one's place/);
		expect(view.notice?.text).not.toMatch(/Save again/);
	});
});
