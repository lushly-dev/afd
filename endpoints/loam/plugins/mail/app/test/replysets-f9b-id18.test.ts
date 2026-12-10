/**
 * F9b review pass-2 regression (ID 18): when a newer list read proves all replies sent
 * (`listNewer && listSent`), `ReplySetSending.shownData` memoizes its merged object so repeated
 * reads of `view.batch` return the exact same `BatchV1` reference instead of re-allocating.
 */

import { describe, expect, it } from 'vitest';
import { ReplySetsView } from '../src/replysets.js';
import { row } from './replyset-copies.js';
import { MADE, replysetData, written } from './replyset-fixtures.js';
import { ok, scripted } from './scripted.js';

describe('F9b ID 18: view.batch preserves memoization when listNewer && listSent', () => {
	it('returns the same BatchV1 reference across repeated reads', async () => {
		const initial = replysetData(1, 4, written(3));
		const clock = { now: 1_765_000_000_000 };
		const script = scripted({
			'mail-replyset-show': [ok(initial), ok(initial)],
			'mail-replyset-list': [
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
		clock.now += 60_000;
		await view.openList();
		clock.now += 5_000;
		await view.openSet(1);

		const first = view.batch;
		const second = view.batch;
		expect(first?.revision).toBe(6);
		expect(second).toBe(first);
	});
});
