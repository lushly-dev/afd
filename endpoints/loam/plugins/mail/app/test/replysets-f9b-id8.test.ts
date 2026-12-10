/**
 * F9b review regression (ID 8, spec §4.7 & AC 6): a `PREVIEW_CHANGED` refusal naming another copy
 * (`details.createdAt` !== `createdAt`) maps to `kind: 'refused'` (not `'changed'`) so
 * `<loam-batch-review>` displays the replaced-copy notice once on the new copy; in `runBatchPreview`,
 * it also records a `refused` preview under `detail.copy` (stopping the current flight if reread
 * fails) and a `refused` outcome under `copy: made` carrying `REPLACED_PREVIEW`.
 */

import { describe, expect, it } from 'vitest';
import { REPLACED_PREVIEW, REPLACED_WHY } from '../src/replyset-outcome.js';
import { ReplySetsView } from '../src/replysets.js';
import { anew, DAY } from './replyset-copies.js';
import { MADE, replysetData, written } from './replyset-fixtures.js';
import { failed, ok, scripted } from './scripted.js';

describe('F9b ID 8: replaced-copy refusals map to refused and surface REPLACED_WHY / REPLACED_PREVIEW', () => {
	it('actPart maps a replaced-copy PREVIEW_CHANGED refusal to kind: refused on the new copy', async () => {
		const initial = replysetData(1, 4, written(3));
		const nextCopy = anew(1, 1, written(3));
		const replacedErr = failed('PREVIEW_CHANGED', 'not the set previewed', {
			details: { createdAt: MADE + DAY },
		});
		const script = scripted({
			'mail-replyset-show': [ok(initial), ok(nextCopy)],
			'mail-replyset-part-send': [replacedErr],
		});
		const view = new ReplySetsView(
			script.client,
			() => {},
			() => 1_765_000_000_000,
			() => {}
		);
		await view.openSet(1);

		await view.actPart({ copy: MADE, revision: 4, part: 1, ids: [1] });

		expect(view.batchOutcomes).toHaveLength(1);
		const outcome = view.batchOutcomes[0];
		expect(outcome?.kind).toBe('refused');
		expect(outcome?.copy).toBe(MADE + DAY);
		expect(outcome?.notice?.text).toContain(REPLACED_WHY);
	});

	it('previewPart records a refused preview on detail.copy and a refused outcome on the new copy', async () => {
		const initial = replysetData(1, 4, written(3));
		const replacedErr = failed('PREVIEW_CHANGED', 'not the set previewed', {
			details: { createdAt: MADE + DAY },
		});
		const script = scripted({
			'mail-replyset-show': [ok(initial), failed('STORE_FAILED', 'busy')],
			'mail-replyset-part-preview': [replacedErr],
		});
		const view = new ReplySetsView(
			script.client,
			() => {},
			() => 1_765_000_000_000,
			() => {}
		);
		await view.openSet(1);

		await view.previewPart({ copy: MADE, revision: 4, part: 1, ids: [1] });

		expect(view.batchPreviews).toHaveLength(1);
		const preview = view.batchPreviews[0];
		expect(preview?.copy).toBe(MADE);
		expect(preview && 'refused' in preview && preview.kind).toBe('refused');
		expect(preview && 'refused' in preview && preview.refused.text).toContain(REPLACED_PREVIEW);

		expect(view.batchOutcomes).toHaveLength(1);
		const outcome = view.batchOutcomes[0];
		expect(outcome?.kind).toBe('refused');
		expect(outcome?.copy).toBe(MADE + DAY);
		expect(outcome?.notice?.text).toContain(REPLACED_PREVIEW);
	});
});
