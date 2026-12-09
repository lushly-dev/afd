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

function makePreviewRaw(ids: readonly (number | string)[]) {
	return { replyset: { replies: ids.map((id) => ({ id })) } };
}

async function startActingPart1(count = 5) {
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
			raw: makePreviewRaw(part1Ids),
			items: [],
		},
	]);
	return { ctrl, events, part1Ids };
}

describe('F9a finding 8: stale preview reuse on busy Continue and too-large retry', () => {
	it('finding 8: busy Continue and too-large retry do not reuse stale previews on subsequent setBatch', async () => {
		{
			const { ctrl, events, part1Ids } = await startActingPart1(5);
			ctrl.setOutcomes([
				{ part: 1, copy: 1, ids: part1Ids, revision: 1, at: T0 + 1_000, kind: 'busy' },
			]);
			await ctrl.continuePlan();
			expect(events.filter((e) => e.name === 'batch-review-act')).toHaveLength(1);
			ctrl.setBatch(makeBatch(5, { revision: 1, readAt: T0 + 2_000 }));
			expect(events.filter((e) => e.name === 'batch-review-act')).toHaveLength(1);
			ctrl.setPreviews([
				{
					part: 1,
					ids: part1Ids,
					copy: 1,
					revision: 1,
					readAt: T0 + 3_000,
					raw: makePreviewRaw(part1Ids),
					items: [],
				},
			]);
			expect(events.filter((e) => e.name === 'batch-review-act')).toHaveLength(2);
		}

		{
			const { ctrl, events, part1Ids } = await startActingPart1(5);
			ctrl.setOutcomes([
				{ part: 1, copy: 1, ids: part1Ids, revision: 1, at: T0 + 1_000, kind: 'too-large' },
			]);
			expect(events.filter((e) => e.name === 'batch-review-act')).toHaveLength(1);
			ctrl.setBatch(makeBatch(5, { revision: 1, readAt: T0 + 2_000 }));
			expect(events.filter((e) => e.name === 'batch-review-act')).toHaveLength(1);
		}
	});
});
