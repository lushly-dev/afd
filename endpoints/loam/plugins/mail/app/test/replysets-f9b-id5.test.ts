/**
 * F9b review regression (ID 5): `batchBlocked` reports a block reason while `acting` is true, and
 * `runBatchAct` / `runBatchPreview` return early while `acting` is true so they cannot run
 * concurrently with an in-flight Save or clobber its action token.
 */

import { describe, expect, it } from 'vitest';
import { ReplySetsView } from '../src/replysets.js';
import { MADE, partPreview, replysetData, written } from './replyset-fixtures.js';
import { deferred, ok, settle } from './scripted.js';

describe('F9b ID 5: guard runBatchAct and runBatchPreview while acting', () => {
	it('blocks batch actions and ignores concurrent actPart/previewPart while a Save is in flight', async () => {
		const three = replysetData(1, 4, written(3));
		const saved = replysetData(1, 5, [{ reply: 1, text: 'Edited.' }, ...written(2, 2)]);
		const script = deferred();
		const view = new ReplySetsView(
			script.client,
			() => {},
			() => 1_765_000_000_000,
			() => {}
		);

		const opening = view.openSet(1);
		await settle();
		script.waiting('mail-replyset-show')[0]?.answer(ok(three));
		await opening;

		view.typeReply(1, 'Edited.');
		const saving = view.saveReply(1);
		await settle();

		expect(view.acting).toBe(true);
		expect(view.batchBlocked).not.toBeNull();

		// Calling previewPart or actPart while Save is running returns early without calling Mail.
		await view.previewPart({ copy: MADE, revision: 4, part: 1, ids: [2] });
		await view.actPart({ copy: MADE, revision: 4, part: 1, ids: [2] });
		expect(script.waiting('mail-replyset-part-preview')).toHaveLength(0);
		expect(script.waiting('mail-replyset-part-send')).toHaveLength(0);
		expect(view.batchPreviews).toEqual([]);
		expect(view.batchOutcomes).toEqual([]);
		expect(view.acting).toBe(true);

		// Finish the in-flight Save cleanly; its action token was not clobbered.
		script.waiting('mail-replyset-update')[0]?.answer(ok(saved));
		await settle();
		script.waiting('mail-replyset-show')[0]?.answer(ok(saved));
		await saving;

		expect(view.acting).toBe(false);
		expect(view.batchBlocked).toBeNull();

		// Once Save finishes, previewPart runs normally.
		const previewing = view.previewPart({ copy: MADE, revision: 5, part: 1, ids: [2] });
		await settle();
		expect(script.waiting('mail-replyset-part-preview')).toHaveLength(1);
		script.waiting('mail-replyset-part-preview')[0]?.answer(ok(partPreview(1, 5, written(1, 2))));
		await previewing;
		expect(view.batchPreviews).toHaveLength(1);
	});
});
