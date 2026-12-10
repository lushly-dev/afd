// @vitest-environment happy-dom
/**
 * V9 and a part send refused for an earlier attempt of unknown outcome, answered after a read of the same copy already
 * showed that attempt settled, with its read again failing (#4453): the refusal's words are judged against the newest
 * read. One finding of the sixth review of #4453's third commit, in a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { viewOf } from './replyset-copies.js';
import { replysetData } from './replyset-fixtures.js';
import { holdingNext } from './replyset-holding.js';
import { actIds, outcomeNoticeText, previewIds } from './replyset-kit.js';
import { failed, ok } from './scripted.js';

const earlier = failed('SEND_OUTCOME_UNKNOWN', 'an earlier send ended unknown', {
	details: { outbound: 7 },
});
const settled = replysetData(1, 5, [
	{ reply: 1, text: 'Yes.' },
	{ reply: 2, text: 'Yes.', state: 'sent', outbound: 7 },
	{ reply: 3, text: 'Yes.' },
]);

describe('V9: an earlier attempt a newer read shows settled is not said unsettled (#4453)', () => {
	it('review 65: the send’s refusal lands after that read', async () => {
		const held = holdingNext();
		const { view, mail } = viewOf({}, { wrap: held.wrap });
		await view.openSet(1);
		await previewIds(view, [1]);
		held.hold('mail-replyset-show');
		const refreshing = view.refresh();
		held.hold('mail-replyset-part-send');
		const sending = actIds(view, [1]);
		await held.answer('mail-replyset-show', ok(settled));
		await refreshing;
		mail.now = failed('STORE_FAILED', 'busy');
		await held.answer('mail-replyset-part-send', earlier);
		await sending;
		expect(view.set?.revision).toBe(5);
		expect(outcomeNoticeText(view) ?? '').not.toMatch(/settle reply 2 on the Inbox page/);
	});
});
