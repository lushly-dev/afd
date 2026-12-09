import type { BatchItemV1, BatchV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it, vi } from 'vitest';
import { BatchReviewController } from './batch-review-state.js';

const T0 = Date.UTC(2026, 11, 9, 10, 42, 0);

function makeBatch(
	count: number,
	overrides: Partial<BatchV1> & { itemOverrides?: Record<number, Partial<BatchItemV1>> } = {}
): BatchV1 {
	const { itemOverrides, ...rest } = overrides;
	const items: BatchItemV1[] = Array.from({ length: count }, (_, idx) => {
		const id = idx + 1;
		return {
			id,
			order: id,
			title: {
				key: 'to',
				label: 'To',
				text: `sender${id}@example.org`,
				lines: 'one',
				source: 'from mail',
			},
			state: 'ready',
			choosable: true,
			differs: false,
			compareTo: 'sharedText',
			fields: [
				{ key: 'sharedText', label: 'Reply text', text: 'Thanks.', lines: 'body', source: 'yours' },
			],
			writer: 'You',
			...itemOverrides?.[id],
		};
	});
	return {
		batch: 'rs_1',
		copy: 1,
		revision: 1,
		readAt: T0,
		verbs: { act: 'Send', done: 'Sent', item: 'reply', items: 'replies' },
		irreversible: true,
		shared: [
			{
				key: 'sharedText',
				label: 'Your shared text',
				text: 'Thanks.',
				lines: 'body',
				source: 'yours',
			},
		],
		items,
		ceiling: { head: 11, perItem: 12, perDone: 1, entries: '/replyset/replies' },
		...rest,
	};
}

describe('F9a finding 9: stale pause recovery continues plan', () => {
	it('finding 9: stale pause recovers through #checkBetweenParts and continues to part 2 on settled read', async () => {
		let clock = T0;
		const events: Array<{ name: string; detail: Record<string, unknown> }> = [];
		const ctrl = new BatchReviewController({
			emit: (name, detail) => events.push({ name, detail }),
			onChange: () => {},
			now: () => clock,
		});
		ctrl.setBatch(makeBatch(20));
		await ctrl.start();
		const p1 = events.at(-1)?.detail.ids as number[];
		clock = T0 + 1_000;
		ctrl.setPreviews([
			{
				part: 1,
				ids: p1,
				copy: 1,
				revision: 1,
				readAt: T0,
				raw: { replyset: { replies: p1.map((id) => ({ id })) } },
				items: [],
			},
		]);
		ctrl.setOutcomes([{ part: 1, copy: 1, ids: p1, revision: 1, at: T0 + 2_000, kind: 'done' }]);
		ctrl.setStaleAt(T0 + 3_000);
		expect(ctrl.phase).toBe('paused');
		expect(ctrl.pauseReason).toBe('stale');

		const settled: Record<number, Partial<BatchItemV1>> = {};
		for (const id of p1) settled[id] = { state: 'done', choosable: false };
		ctrl.setBatch(makeBatch(20, { revision: 2, readAt: T0 + 4_000, itemOverrides: settled }));
		await vi.waitFor(() => {
			expect(ctrl.phase).toBe('running');
			expect(events.at(-1)).toEqual({
				name: 'batch-review-preview',
				detail: { copy: 1, revision: 2, part: 2, ids: [16, 17, 18, 19, 20] },
			});
		});
		expect(ctrl.pauseReason).toBeNull();
	});
});
