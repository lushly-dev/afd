/**
 * Helpers for driving `ReplySetsView`'s real `<loam-batch-review>` kit path (`previewPart`,
 * `actPart`, `batch`, `batchPreviews`, `batchOutcomes`) in F7k and F9b tests.
 */

import type { BatchOutcomeV1, BatchPreviewV1 } from '@lushly-dev/loam-sdk';
import type { ReplySetsView } from '../src/replysets.js';

let nextPart = 1;

export interface PartOpts {
	copy?: number | string;
	revision?: number;
	part?: number;
}

/** Calls `view.previewPart` for `ids` at the set's current copy and revision. */
export function previewIds(
	view: ReplySetsView,
	ids: readonly number[],
	opts: PartOpts = {}
): Promise<void> {
	const batch = view.batch;
	return view.previewPart({
		copy: opts.copy ?? batch?.copy ?? view.set?.createdAt ?? 0,
		revision: opts.revision ?? batch?.revision ?? view.set?.revision ?? 0,
		part: opts.part ?? nextPart++,
		ids,
	});
}

/** Calls `view.actPart` for `ids` at the set's current copy and revision. */
export function actIds(
	view: ReplySetsView,
	ids: readonly number[],
	opts: PartOpts = {}
): Promise<void> {
	const batch = view.batch;
	return view.actPart({
		copy: opts.copy ?? batch?.copy ?? view.set?.createdAt ?? 0,
		revision: opts.revision ?? batch?.revision ?? view.set?.revision ?? 0,
		part: opts.part ?? nextPart++,
		ids,
	});
}

/** Latest `BatchOutcomeV1` recorded on `view`, or null. */
export function lastOutcome(view: ReplySetsView): BatchOutcomeV1 | null {
	return view.batchOutcomes.at(-1) ?? null;
}

/** Latest `BatchPreviewV1` recorded on `view`, or null. */
export function lastPreview(view: ReplySetsView): BatchPreviewV1 | null {
	return view.batchPreviews.at(-1) ?? null;
}

/** Text of the latest refused preview on `view`, or null. */
export function refusedPreviewText(view: ReplySetsView): string | null {
	const preview = lastPreview(view);
	return preview && 'refused' in preview ? preview.refused.text : null;
}

/** Text of the latest outcome notice on `view`, or null. */
export function outcomeNoticeText(view: ReplySetsView): string | null {
	return lastOutcome(view)?.notice?.text ?? null;
}

/** Choosable reply ids in `view.batch` in set order. */
export function choosableIds(view: ReplySetsView): number[] {
	return (view.batch?.items ?? []).filter((item) => item.choosable).map((item) => Number(item.id));
}
