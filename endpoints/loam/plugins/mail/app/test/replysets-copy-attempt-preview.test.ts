// @vitest-environment happy-dom
/**
 * V9 and a part preview refused for an earlier attempt of unknown outcome, answered after a read of the same copy and
 * revision already showed that attempt settled (#4453): the refusal's preview is judged against the newest read. One
 * request for a test from the seventh review of #4453, in a file of its own.
 */

import { describe, expect, it } from 'vitest';
import { viewOf } from './replyset-copies.js';
import { replysetData } from './replyset-fixtures.js';
import { holdingNext } from './replyset-holding.js';
import { lastPreview, previewIds, refusedPreviewText } from './replyset-kit.js';
import { failed, ok } from './scripted.js';

const earlier = failed('SEND_OUTCOME_UNKNOWN', 'an earlier send ended unknown', {
	details: { outbound: 7 },
});
const settled = replysetData(1, 4, [
	{ reply: 1, text: 'Yes.' },
	{ reply: 2, text: 'Yes.', state: 'sent', outbound: 7 },
	{ reply: 3, text: 'Yes.' },
]);

describe('V9: a preview’s refusal for an attempt a newer read shows settled (#4453)', () => {
	it('review 69: no settle refusal is left for the settled attempt', async () => {
		const held = holdingNext();
		const { view, mail } = viewOf({}, { wrap: held.wrap });
		await view.openSet(1);
		held.hold('mail-replyset-show');
		const refreshing = view.refresh();
		held.hold('mail-replyset-part-preview');
		const reviewing = previewIds(view, [1]);
		await held.answer('mail-replyset-show', ok(settled));
		await refreshing;
		mail.now = failed('STORE_FAILED', 'busy');
		await held.answer('mail-replyset-part-preview', earlier);
		await reviewing;
		const preview = lastPreview(view);
		expect(preview && 'refused' in preview && preview.kind).toBe('changed');
		expect(refusedPreviewText(view) ?? '').not.toMatch(/settle reply 2 on the Inbox page/);
	});
});
