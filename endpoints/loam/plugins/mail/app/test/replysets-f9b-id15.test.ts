/**
 * F9b review pass-2 regression (ID 15, finding 79): in `runBatchAct`, when a part send is refused
 * for an earlier attempt of unknown outcome (`SEND_OUTCOME_UNKNOWN` with `details.outbound`), the
 * outcome is deferred until after `reread` so `<loam-batch-review>` does not cache a pre-reread
 * generic alert under the same `(copy, part, at, kind)` dedup key and drop the reply-named update.
 */

import { describe, expect, it } from 'vitest';
import { ReplySetsView } from '../src/replysets.js';
import { MADE, replysetData, written } from './replyset-fixtures.js';
import { failed, ok, scripted } from './scripted.js';

describe('F9b ID 15: actPart defers earlier-attempt unknown outcome until reread completes', () => {
	it('never delivers a pre-reread unnamed unknown outcome before reread resolves', async () => {
		const initial = replysetData(1, 4, written(3));
		const after = replysetData(
			1,
			5,
			[
				{ reply: 1, text: 'Yes.' },
				{ reply: 2, state: 'unknown', outbound: 7, text: 'Yes.' },
				{ reply: 3, text: 'Yes.' },
			],
			{ state: 'unknown' }
		);
		const clock = { now: 1_765_000_000_000 };
		const script = scripted({
			'mail-replyset-show': [ok(initial), ok(after)],
			'mail-replyset-part-send': [
				failed('SEND_OUTCOME_UNKNOWN', 'a previous send ended with an unknown outcome', {
					details: { outbound: 7 },
				}),
			],
		});
		const seenNotices: string[] = [];
		const view = new ReplySetsView(
			script.client,
			() => {
				for (const outcome of view.batchOutcomes) {
					if (outcome.notice?.text) seenNotices.push(outcome.notice.text);
				}
			},
			() => clock.now,
			() => {}
		);
		await view.openSet(1);

		await view.actPart({ copy: MADE, revision: 4, part: 1, ids: [1] });

		expect(seenNotices.length).toBeGreaterThan(0);
		for (const text of seenNotices) {
			expect(text).toContain('reply 2 (attempt 7)');
		}
	});
});
