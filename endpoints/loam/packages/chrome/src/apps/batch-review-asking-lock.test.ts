import type { BatchItemV1, BatchV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { BatchReviewController } from './batch-review-state.js';

const T0 = Date.UTC(2026, 11, 9, 10, 42, 0);

function makeBatch(count: number, overrides: Partial<BatchV1> = {}): BatchV1 {
	const items: BatchItemV1[] = Array.from({ length: count }, (_, idx) => ({
		id: idx + 1,
		order: idx + 1,
		title: {
			key: 'to',
			label: 'To',
			text: `sender${idx + 1}@example.org`,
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
	}));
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
		...overrides,
	};
}

async function startActingPart1(count: number) {
	const events: Array<{ name: string; detail: Record<string, unknown> }> = [];
	const ctrl = new BatchReviewController({
		emit: (name, detail) => events.push({ name, detail }),
		onChange: () => {},
		now: () => T0,
	});
	ctrl.setBatch(makeBatch(count));
	await ctrl.start();
	const part1Ids = (events.at(-1)?.detail.ids as number[]) ?? [];
	ctrl.setPreviews([
		{
			part: 1,
			ids: part1Ids,
			copy: 1,
			revision: 1,
			readAt: T0,
			raw: { replyset: { replies: part1Ids.map((id) => ({ id })) } },
			items: [],
		},
	]);
	return { ctrl, events, part1Ids };
}

describe('F9a finding 5: primaryDisabled during asking and monotonic part numbers', () => {
	it('finding 5: disables primary press during asking pause and never reuses part numbers within a copy', async () => {
		{
			const { ctrl, events, part1Ids } = await startActingPart1(30);
			ctrl.setOutcomes([
				{ part: 1, copy: 1, ids: part1Ids, revision: 1, at: T0 + 1_000, kind: 'asking' },
			]);
			expect(ctrl.phase).toBe('paused');
			expect(ctrl.primaryDisabled).toBe(true);
			const countBefore = events.length;
			await ctrl.start();
			expect(events).toHaveLength(countBefore);
		}

		{
			const { ctrl, events, part1Ids } = await startActingPart1(5);
			ctrl.setOutcomes([
				{ part: 1, copy: 1, ids: part1Ids, revision: 1, at: T0 + 1_000, kind: 'declined' },
			]);
			ctrl.setBatch(makeBatch(5, { revision: 2, readAt: T0 + 2_000 }));
			expect(ctrl.primaryDisabled).toBe(false);
			await ctrl.start();
			expect(events.at(-1)?.name).toBe('batch-review-preview');
			expect(events.at(-1)?.detail.part).toBe(2);
		}
	});
});
