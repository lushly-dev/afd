/**
 * F9b review regression (ID 10, dated-reads contract item 1 & AC 10): `ReplySetsView.batch` uses
 * `#shownData` with `shownAt` and `listed = true` only when `listNewer && listSent`; a newer
 * partial list read (`listNewer && !listSent`) does not misdate older show-read reply states with
 * the list read's timestamp.
 */

import { describe, expect, it } from 'vitest';
import { UNREAD_BODY } from '../src/replyset-notices.js';
import { ReplySetsView } from '../src/replysets.js';
import { row } from './replyset-copies.js';
import { MADE, replysetData, written } from './replyset-fixtures.js';
import { ok, scripted } from './scripted.js';

describe('F9b ID 10: view.batch handles listNewer partial vs sent reads per dated-reads contract', () => {
	it('keeps show-read revision, readAt and listed=false when a newer partial list read arrives, and uses shownData when list proves sent', async () => {
		const tShow = 1_765_000_000_000;
		const tListPartial = tShow + 60_000;
		const tShow2 = tListPartial + 5_000;
		const tListSent = tShow + 120_000;
		const three = replysetData(1, 4, written(3));
		const clock = { now: tShow };
		const script = scripted({
			'mail-replyset-show': [ok(three), ok(three), ok(three)],
			'mail-replyset-list': [
				ok({
					replysets: [row(MADE, { revision: 5, state: 'partial', sentReplies: 1 })],
					nextCursor: null,
				}),
				ok({
					replysets: [row(MADE, { revision: 6, state: 'sent', sentReplies: 3 })],
					nextCursor: null,
				}),
			],
		});
		const view = new ReplySetsView(
			script.client,
			() => {},
			() => clock.now,
			() => {}
		);

		await view.openSet(1);
		expect(view.batch?.revision).toBe(4);
		expect(view.batch?.readAt).toBe(tShow);

		// A newer partial list read arrives (rev 5, partial) while show read stays rev 4.
		clock.now = tListPartial;
		await view.openList();
		clock.now = tShow2;
		await view.openSet(1);

		// listNewer is true and listSent is false: batch must stay on the show read (rev 4, readAt tShow2, listed = false).
		expect(view.batch?.revision).toBe(4);
		expect(view.batch?.readAt).toBe(tShow2);
		expect(view.batch?.items[0]?.facts).toBeDefined();

		// A newer sent list read arrives (rev 6, state: 'sent') at tListSent.
		clock.now = tListSent;
		await view.openList();
		clock.now = tListSent + 5_000;
		await view.openSet(1);

		// listNewer && listSent is true: batch must use shownData (rev 6), shownAt (tListSent), all done, listed = true.
		expect(view.batch?.revision).toBe(6);
		expect(view.batch?.readAt).toBe(tListSent);
		expect(view.batch?.items.every((item) => item.state === 'done')).toBe(true);
		expect(view.batch?.items[0]?.fields.find((f) => f.key === 'text')?.text).toBe(UNREAD_BODY);
		expect(view.batch?.items[0]?.facts).toBeUndefined();
	});
});
