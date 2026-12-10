/**
 * F9b review pass-2 regression (ID 16): when `actPart` receives a replaced-copy `PREVIEW_CHANGED`
 * refusal (`details.createdAt !== createdAt`) and the follow-up `reread` fails, `view.batchOutcomes`
 * includes a `refused` outcome under `detail.copy` (in addition to `copy: made`) so
 * `<loam-batch-review>` stops its running flight instead of hanging with `primaryDisabled: true`.
 */

import { describe, expect, it } from 'vitest';
import { REPLACED_WHY } from '../src/replyset-outcome.js';
import { ReplySetsView } from '../src/replysets.js';
import { DAY } from './replyset-copies.js';
import { MADE, replysetData, written } from './replyset-fixtures.js';
import { failed, ok, scripted } from './scripted.js';

describe('F9b ID 16: actPart replaced-copy refusal stops current copy flight if reread fails', () => {
	it('records a refused outcome on detail.copy as well as on the replacement copy', async () => {
		const initial = replysetData(1, 4, written(3));
		const replacedErr = failed('PREVIEW_CHANGED', 'not the set previewed', {
			details: { createdAt: MADE + DAY },
		});
		const script = scripted({
			'mail-replyset-show': [ok(initial), failed('STORE_FAILED', 'busy')],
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

		const onOldCopy = view.batchOutcomes.find((o) => o.copy === MADE);
		const onNewCopy = view.batchOutcomes.find((o) => o.copy === MADE + DAY);
		expect(onOldCopy?.kind).toBe('refused');
		expect(onOldCopy?.notice?.text).toContain(REPLACED_WHY);
		expect(onNewCopy?.kind).toBe('refused');
		expect(onNewCopy?.notice?.text).toContain(REPLACED_WHY);
	});
});
