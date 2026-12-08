// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453): a reply's Save of unknown outcome, its draft kept apart once
 * one copy showed that reply sent, then another copy shown. One finding of the fourth review of #4453, in a file of
 * its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { anew, viewOf } from './replyset-copies.js';
import { replysetData, written } from './replyset-fixtures.js';
import { failed, ok } from './scripted.js';

const UNKNOWN = /Whether this was saved is not known/;
const sentOne = () =>
	ok(replysetData(1, 5, [{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)]));

describe('V9: a lost Save on one copy is never said on another (#4453)', () => {
	const lost = async () => {
		const made = viewOf({ 'mail-replyset-update': [failed('MOUNT_TIMEOUT', 'late')] });
		await made.view.openSet(1);
		made.view.typeReply(1, 'Mine.');
		expect(await made.view.saveReply(1)).toBe(false);
		expect(made.view.notice?.text).toMatch(UNKNOWN);
		return made;
	};

	it('review 40: kept apart on the first copy, it is not said once the other is shown', async () => {
		const { view, mail } = await lost();
		mail.now = sentOne();
		await view.recheck();
		mail.now = ok(anew(1, 4, written(3)));
		await view.recheck();
		expect(view.earlier).toBe(false);
		expect(view.notice?.text ?? '').not.toMatch(UNKNOWN);
	});

	it('review 40: nor once the earlier writing beside it is discarded', async () => {
		const { view, mail } = await lost();
		view.typeShared('Friday instead.');
		mail.now = sentOne();
		await view.recheck();
		mail.now = ok(anew(1, 4, written(3)));
		await view.recheck();
		expect(view.earlier).toBe(true);
		view.discardUnsent();
		expect(view.earlier).toBe(false);
		expect(view.notice?.text ?? '').not.toMatch(UNKNOWN);
	});
});
