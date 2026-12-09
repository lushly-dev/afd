import type { BatchItemV1, BatchV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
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

describe('F9a finding 21: preserve user-reselected failed items across periodic reads', () => {
	it('finding 21: periodic same-copy reads keep user-reselected failed items chosen', () => {
		const ctrl = new BatchReviewController({ emit: () => {}, onChange: () => {}, now: () => T0 });
		ctrl.setBatch(makeBatch(3));
		ctrl.setBatch(
			makeBatch(3, {
				revision: 2,
				readAt: T0 + 1_000,
				itemOverrides: { 2: { state: 'failed', choosable: true } },
			})
		);
		expect(ctrl.chosen.has(2)).toBe(false);

		ctrl.chosen.add(2);
		expect(ctrl.orderedChosenIds()).toEqual([1, 2, 3]);

		ctrl.setBatch(
			makeBatch(3, {
				revision: 2,
				readAt: T0 + 3_000,
				itemOverrides: { 2: { state: 'failed', choosable: true } },
			})
		);
		expect(ctrl.chosen.has(2)).toBe(true);
		expect(ctrl.orderedChosenIds()).toEqual([1, 2, 3]);
	});
});
