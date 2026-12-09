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

describe('F9a finding 6: revision advance during previewing and mismatched preview revision', () => {
	it('finding 6: revision advance during previewing or mismatched-revision preview does not wedge in running', async () => {
		{
			const ctrl = new BatchReviewController({ emit: () => {}, onChange: () => {}, now: () => T0 });
			ctrl.setBatch(makeBatch(5));
			await ctrl.start();
			ctrl.setBatch(
				makeBatch(5, {
					revision: 2,
					readAt: T0 + 1_000,
					itemOverrides: {
						1: {
							fields: [
								{
									key: 'sharedText',
									label: 'Reply text',
									text: 'Modified during preview',
									lines: 'body',
									source: 'yours',
								},
							],
						},
					},
				})
			);
			await vi.waitFor(() => {
				expect(ctrl.phase).toBe('changed');
			});
			expect(ctrl.primaryDisabled).toBe(false);
		}

		{
			const events: Array<{ name: string; detail: Record<string, unknown> }> = [];
			const ctrl = new BatchReviewController({
				emit: (name, detail) => events.push({ name, detail }),
				onChange: () => {},
				now: () => T0,
			});
			ctrl.setBatch(makeBatch(5));
			await ctrl.start();
			ctrl.setBatch(makeBatch(5, { revision: 2, readAt: T0 + 1_000 }));
			await vi.waitFor(() => {
				expect(events.at(-1)).toEqual({
					name: 'batch-review-preview',
					detail: { copy: 1, revision: 2, part: 1, ids: [1, 2, 3, 4, 5] },
				});
			});
			expect(ctrl.phase).toBe('running');
		}

		{
			const ctrl = new BatchReviewController({ emit: () => {}, onChange: () => {}, now: () => T0 });
			ctrl.setBatch(makeBatch(5));
			await ctrl.start();
			ctrl.setPreviews([
				{
					part: 1,
					ids: [1, 2, 3, 4, 5],
					copy: 1,
					revision: 2,
					readAt: T0 + 1_000,
					raw: { replyset: { replies: [1, 2, 3, 4, 5].map((id) => ({ id })) } },
					items: [],
				},
			]);
			expect(ctrl.phase).toBe('changed');
		}
	});
});
