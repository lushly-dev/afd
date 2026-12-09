import type { BatchCeilingV1, BatchItemV1, BatchV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { BatchReviewController, type BatchReviewHost } from './batch-review-state.js';

const MAIL_CEILING: BatchCeilingV1 = {
	head: 11,
	perItem: 12,
	perDone: 1,
	entries: '/replyset/replies',
};

function makeBatch(
	count: number,
	revision: number,
	readAt: number,
	doneIds: ReadonlySet<number | string> = new Set()
): BatchV1 {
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
			state: doneIds.has(id) ? 'done' : 'ready',
			choosable: true,
			differs: false,
			compareTo: 'sharedText',
			fields: [
				{ key: 'sharedText', label: 'Reply text', text: 'Thanks.', lines: 'body', source: 'yours' },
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

describe('finding #31: newer same-copy batch during async digest check', () => {
	it('emits part 2 preview at the newest revision rather than the stale candidate revision', async () => {
		let clock = 10_000;
		const events: Array<{ name: string; detail: unknown }> = [];
		const host: BatchReviewHost = {
			emit(name, detail) {
				events.push({ name, detail });
			},
			onChange() {},
			now: () => clock,
		};
		const ctrl = new BatchReviewController(host);
		ctrl.setBatch(makeBatch(20, 1, 10_000));
		await ctrl.start();

		const p1 = events.find((e) => e.name === 'batch-review-preview')?.detail as {
			part: number;
			ids: (number | string)[];
		};
		ctrl.setPreviews([
			{
				part: p1.part,
				copy: 1,
				revision: 1,
				readAt: 10_050,
				ids: p1.ids,
				items: [],
				raw: { replyset: { id: 1, replies: p1.ids.map((id) => ({ id, text: 'Thanks.' })) } },
			},
		]);

		clock = 10_100;
		ctrl.setOutcomes([
			{ part: p1.part, copy: 1, revision: 1, ids: p1.ids, kind: 'done', at: 10_100 },
		]);

		const p1Set = new Set(p1.ids);
		ctrl.setBatch(makeBatch(20, 2, 10_200, p1Set));
		ctrl.setBatch(makeBatch(20, 3, 10_300, p1Set));

		await new Promise((r) => setTimeout(r, 20));

		const part2Previews = events
			.filter((e) => e.name === 'batch-review-preview')
			.map((e) => e.detail as { part: number; revision: number })
			.filter((p) => p.part > p1.part);
		expect(part2Previews.length).toBeGreaterThan(0);
		expect(part2Previews.every((p) => p.revision === 3)).toBe(true);
	});
});
