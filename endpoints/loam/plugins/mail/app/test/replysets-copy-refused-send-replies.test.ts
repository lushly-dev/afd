// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a part send Mail refuses because another set has the id, the
 * replies it named being other replies on that set. One finding of the fourth review of #4453, in a file of its own so
 * it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, DAY, viewOf } from './replyset-copies.js';
import { MADE, written } from './replyset-fixtures.js';
import { actIds, lastOutcome, outcomeNoticeText, previewIds } from './replyset-kit.js';
import { failed, ok } from './scripted.js';

const replaced = () =>
	failed('PREVIEW_CHANGED', 'not the set previewed', { details: { createdAt: MADE + DAY } });

describe('V9: a send refused for another copy is never settled by that copy’s replies (#4453)', () => {
	const refusedOn = async (first: { reply: number; state: string; text: string }) => {
		const made = viewOf({ 'mail-replyset-part-send': [replaced()] });
		await made.view.openSet(1);
		await previewIds(made.view, [1]);
		made.mail.now = ok(anew(1, 4, [first, ...written(2, 2)]));
		await actIds(made.view, [1]);
		return made;
	};

	it('review 34: the other copy showing a reply of that number sent leaves the refusal said', async () => {
		const { view } = await refusedOn({ reply: 1, state: 'sent', text: 'Yes.' });
		expect(view.set?.createdAt).toBe(MADE + DAY);
		expect(outcomeNoticeText(view)).toMatch(/This send did not run/);
	});

	it('review 34: the other copy sending a reply of that number neither holds nor later lets the refusal go', async () => {
		const { view, mail } = await refusedOn({ reply: 1, state: 'sending', text: 'Yes.' });
		const said = lastOutcome(view);
		expect(said?.notice?.text).toMatch(/This send did not run/);
		mail.now = ok(anew(1, 5, [{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)]));
		await view.recheck();
		expect(lastOutcome(view)).toBe(said);
	});
});
