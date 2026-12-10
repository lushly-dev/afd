/**
 * F9b review regression (ID 2, finding 79): in `runBatchAct`, when a part send is refused for an
 * earlier attempt of unknown outcome (`SEND_OUTCOME_UNKNOWN` with `details.outbound`), the outcome
 * notice is recomputed after `reread` so it names that earlier attempt's reply once Mail's read
 * shows it.
 */

import { describe, expect, it } from 'vitest';
import { ReplySetsView } from '../src/replysets.js';
import { undated } from './replyset-dates.js';
import { MADE, replysetData, written } from './replyset-fixtures.js';
import { failed, ok, scripted } from './scripted.js';

describe('F9b ID 2: actPart re-names an earlier unknown attempt after reread (finding 79)', () => {
	it('updates the outcome notice to name the earlier attempt reply once reread shows it', async () => {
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
		const view = new ReplySetsView(
			script.client,
			() => {},
			() => clock.now,
			() => {}
		);
		await view.openSet(1);

		await view.actPart({ copy: MADE, revision: 4, part: 1, ids: [1] });

		expect(view.batchOutcomes).toHaveLength(1);
		const outcome = view.batchOutcomes[0];
		expect(outcome?.kind).toBe('unknown');
		expect(outcome?.at).toBe(clock.now);
		expect(undated(outcome?.notice?.text)).toContain(
			'whether an earlier send of reply 2 (attempt 7) went is not known. Check your sent mail for it, then settle reply 2 on the Inbox page'
		);
		expect(undated(outcome?.notice?.text)).not.toMatch(/reply 1/);
	});
});
