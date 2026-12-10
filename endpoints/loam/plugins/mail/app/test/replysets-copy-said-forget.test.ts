// @vitest-environment happy-dom
/**
 * V9 and the earlier attempt a send's refusal named on one set, then another set opened and its own send's outcome not
 * known (#4453): what was said of the first set never retires what is said of the second. One finding of the sixth
 * review of #4453's third commit, in a file of its own so it is proven apart.
 */

import { describe, expect, it } from 'vitest';
import { viewOf } from './replyset-copies.js';
import { type ReplyShape, replysetData } from './replyset-fixtures.js';
import { actIds, lastOutcome, outcomeNoticeText, previewIds } from './replyset-kit.js';
import { failed, ok } from './scripted.js';

/** Each set as it stands before its send: two written replies, unsent. */
const unsent: ReplyShape[] = [
	{ reply: 1, text: 'Yes.' },
	{ reply: 2, text: 'Yes.' },
];
/** Each set after its send: set 1's earlier attempt 7 unknown; set 2's own send unknown, reply 2 sent on attempt 8. */
const after: Record<number, ReplyShape[]> = {
	1: [
		{ reply: 1, text: 'Yes.' },
		{ reply: 2, text: 'Yes.', state: 'unknown', outbound: 7 },
	],
	2: [
		{ reply: 1, text: 'Yes.', state: 'unknown', outbound: 9 },
		{ reply: 2, text: 'Yes.', state: 'sent', outbound: 8 },
	],
};

/** Reads of either set at `revision`: unsent at 4, after the send at 5. */
const at = (revision: number) => (input: Record<string, unknown>) => {
	const id = input.replyset as number;
	return ok(replysetData(id, revision, revision > 4 ? (after[id] ?? []) : unsent));
};

describe('V9: what was said of one set goes when another opens (#4453)', () => {
	it('review 62: the earlier attempt named on set 1 does not retire set 2’s unknown send', async () => {
		const { view, mail } = viewOf({
			'mail-replyset-part-send': [
				failed('SEND_OUTCOME_UNKNOWN', 'an earlier send ended unknown', {
					details: { outbound: 7 },
				}),
				failed('SEND_OUTCOME_UNKNOWN', 'this send ended unknown', { details: { reply: 1 } }),
			],
		});
		mail.now = at(4);
		await view.openSet(1);
		await previewIds(view, [1]);
		mail.now = at(5);
		await actIds(view, [1]);
		expect(outcomeNoticeText(view)).toMatch(/settle reply 2 on the Inbox page/);
		mail.now = at(4);
		await view.openSet(2);
		await previewIds(view, [1]);
		mail.now = at(5);
		await actIds(view, [1]);
		expect(view.set?.id).toBe(2);
		expect(lastOutcome(view)?.kind).toBe('unknown');
	});
});
