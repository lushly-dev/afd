import type { BatchCeilingV1, BatchItemV1, BatchPreviewV1, BatchV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { BatchReviewController, type BatchReviewHost } from './batch-review-state.js';

const MAIL_CEILING: BatchCeilingV1 = {
	head: 11,
	perItem: 12,
	perDone: 1,
	entries: '/replyset/replies',
};

function makeBatch(count: number, revision: number, readAt: number): BatchV1 {
	const items: BatchItemV1[] = Array.from({ length: count }, (_, idx) => {
		const id = idx + 1;
		return {
			id,
			order: id,
			title: {
				key: 'to',
				label: 'To',
				text: `s${id}@example.org`,
				lines: 'one',
				source: 'from mail',
			},
			state: 'ready',
			choosable: true,
			differs: false,
			compareTo: 'sharedText',
			fields: [
				{
					key: 'sharedText',
					label: 'Reply text',
					text: 'Thanks.',
					lines: 'body',
					source: 'yours',
				},
			],
			writer: 'You',
		};
	});
	return {
		batch: 'rs_1',
		copy: 1,
		revision,
		readAt,
		verbs: { act: 'Send', done: 'Sent', item: 'reply', items: 'replies' },
		irreversible: true,
		shared: [
			{ key: 'sharedText', label: 'Shared', text: 'Thanks.', lines: 'body', source: 'yours' },
		],
		items,
		ceiling: MAIL_CEILING,
	};
}

describe('finding #32: late lower-revision preview skipped in favor of current revision', () => {
	it('accepts the current-revision preview even when a stale lower-revision preview appears after it', async () => {
		const events: Array<{ name: string; detail: unknown }> = [];
		const host: BatchReviewHost = {
			emit(name, detail) {
				events.push({ name, detail });
			},
			onChange() {},
			now: () => 10_000,
		};
		const ctrl = new BatchReviewController(host);
		ctrl.setBatch(makeBatch(2, 1, 10_000));
		await ctrl.start();

		const first = events.find((e) => e.name === 'batch-review-preview')?.detail as {
			part: number;
			ids: (number | string)[];
		};
		const raw = { replyset: { id: 1, replies: first.ids.map((id) => ({ id, text: 'Thanks.' })) } };
		ctrl.setPreviews([
			{ part: first.part, copy: 1, revision: 1, readAt: 10_050, ids: first.ids, items: [], raw },
		]);
		ctrl.setOutcomes([
			{ part: first.part, copy: 1, revision: 1, ids: first.ids, kind: 'busy', at: 10_100 },
		]);

		ctrl.setBatch(makeBatch(2, 2, 10_200));
		await ctrl.continuePlan();

		const current: BatchPreviewV1 = {
			part: first.part,
			copy: 1,
			revision: 2,
			readAt: 10_250,
			ids: first.ids,
			items: [],
			raw,
		};
		const lateStale: BatchPreviewV1 = {
			part: first.part,
			copy: 1,
			revision: 1,
			readAt: 10_260,
			ids: first.ids,
			items: [],
			raw,
		};
		ctrl.setPreviews([current, lateStale]);

		const acts = events.filter((e) => e.name === 'batch-review-act');
		expect(acts).toHaveLength(2);
		expect((acts[1]?.detail as { revision?: number } | undefined)?.revision).toBe(2);
	});
});
