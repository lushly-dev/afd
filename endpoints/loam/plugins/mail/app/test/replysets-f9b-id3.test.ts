/**
 * F9b review regression (ID 3): `openSet` clears `#batch.outcomes` and `#batch.previews` even when
 * reopening the same set (so a freshly mounted `<loam-batch-review>` does not replay stale `asking`
 * or `unknown` outcomes), and `recordOutcome` deduplicates/replaces in place per `(copy, part)`
 * instead of growing unboundedly.
 */

import { describe, expect, it } from 'vitest';
import { ReplySetBatchState } from '../src/replyset-batch.js';
import { ReplySetsView } from '../src/replysets.js';
import { MADE, partPreview, replysetData, written } from './replyset-fixtures.js';
import { failed, ok, scripted } from './scripted.js';

describe('F9b ID 3: openSet clears batch state and recordOutcome deduplicates per (copy, part)', () => {
	it('clears stale outcomes and previews when reopening the same set', async () => {
		const three = replysetData(1, 4, written(3));
		const script = scripted({
			'mail-replyset-show': [ok(three), ok(three), ok(three)],
			'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1)))],
			'mail-replyset-part-send': [failed('CONFIRMATION_PENDING', 'asking')],
		});
		const view = new ReplySetsView(
			script.client,
			() => {},
			() => 1_765_000_000_000,
			() => {}
		);

		await view.openSet(1);
		await view.previewPart({ copy: MADE, revision: 4, part: 1, ids: [1] });
		await view.actPart({ copy: MADE, revision: 4, part: 1, ids: [1] });
		expect(view.batchPreviews).toHaveLength(1);
		expect(view.batchOutcomes).toHaveLength(1);
		expect(view.batchOutcomes[0]?.kind).toBe('asking');

		// Reopening the same set clears previews and outcomes so a remounted kit cannot replay them.
		await view.openSet(1);
		expect(view.batchPreviews).toEqual([]);
		expect(view.batchOutcomes).toEqual([]);
	});

	it('keeps at most one outcome per (copy, part) in ReplySetBatchState.recordOutcome', () => {
		const state = new ReplySetBatchState();
		state.recordOutcome({
			part: 1,
			copy: MADE,
			ids: [1],
			revision: 4,
			at: 1000,
			kind: 'asking',
		});
		state.recordOutcome({
			part: 1,
			copy: MADE,
			ids: [1],
			revision: 4,
			at: 2000,
			kind: 'done',
		});
		expect(state.outcomes).toHaveLength(1);
		expect(state.outcomes[0]?.kind).toBe('done');
		expect(state.outcomes[0]?.at).toBe(2000);
	});
});
