/**
 * F9b review regression (ID 9): when `host.reread` fails after `runBatchAct` or `runBatchPreview`,
 * `#reread` calls `this.#changed()` so `view.staleAt` (`replysetStaleAt`) propagates to
 * `<loam-batch-review>` instead of leaving a multi-part send stuck in `running`.
 */

import { describe, expect, it } from 'vitest';
import { ReplySetsView } from '../src/replysets.js';
import { MADE, replysetData, written } from './replyset-fixtures.js';
import { failed, ok, scripted } from './scripted.js';

describe('F9b ID 9: failed reread notifies changed so staleAt propagates to loam-batch-review', () => {
	it('notifies changed with non-null staleAt when reread fails after actPart', async () => {
		const three = replysetData(1, 4, written(3));
		const clock = { now: 1_765_000_000_000 };
		const observedStale: Array<number | null> = [];
		const script = scripted({
			'mail-replyset-show': [ok(three), failed('STORE_FAILED', 'busy')],
			'mail-replyset-part-send': [ok({ replyset: 1, revision: 5, state: 'partial', sent: 1 })],
		});
		let view: ReplySetsView | null = null;
		view = new ReplySetsView(
			script.client,
			() => {
				if (view) observedStale.push(view.staleAt);
			},
			() => clock.now,
			() => {}
		);

		await view.openSet(1);
		observedStale.length = 0;

		clock.now += 5_000;
		await view.actPart({ copy: MADE, revision: 4, part: 1, ids: [1] });

		expect(view.staleAt).toBe(clock.now);
		expect(observedStale.at(-1)).toBe(clock.now);
	});
});
