/**
 * F9b review pass-2 regression (ID 17): when `previewPart` receives `SEND_OUTCOME_UNKNOWN` for an
 * earlier attempt and the follow-up `reread` shows that attempt already settled, no intermediate
 * `kind: 'refused'` preview is emitted before `reread` completes—only the final `kind: 'changed'`
 * preview reaches `<loam-batch-review>`.
 */

import { describe, expect, it } from 'vitest';
import { ReplySetsView } from '../src/replysets.js';
import { MADE, replysetData, written } from './replyset-fixtures.js';
import { failed, ok, scripted } from './scripted.js';

describe('F9b ID 17: previewPart defers SEND_OUTCOME_UNKNOWN preview until reread settles it', () => {
	it('emits only kind: changed when reread shows the earlier attempt already settled', async () => {
		const initial = replysetData(1, 4, written(3));
		const settled = replysetData(1, 5, [
			{ reply: 1, text: 'Yes.' },
			{ reply: 2, state: 'sent', outbound: 7, text: 'Yes.' },
			{ reply: 3, text: 'Yes.' },
		]);
		const script = scripted({
			'mail-replyset-show': [ok(initial), ok(settled)],
			'mail-replyset-part-preview': [
				failed('SEND_OUTCOME_UNKNOWN', 'a previous send ended with an unknown outcome', {
					details: { outbound: 7 },
				}),
			],
		});
		const seenKinds: string[] = [];
		const view = new ReplySetsView(
			script.client,
			() => {
				for (const preview of view.batchPreviews) {
					if ('refused' in preview && preview.kind) seenKinds.push(preview.kind);
				}
			},
			() => 1_765_000_000_000,
			() => {}
		);
		await view.openSet(1);

		await view.previewPart({ copy: MADE, revision: 4, part: 1, ids: [1] });

		expect(seenKinds).not.toContain('refused');
		expect(seenKinds).toContain('changed');
	});
});
