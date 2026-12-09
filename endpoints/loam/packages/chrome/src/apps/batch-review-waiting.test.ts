import type { BatchItemV1, BatchV1 } from '@lushly-dev/loam-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

async function startActingPart1(count = 10) {
	let clock = T0;
	const events: Array<{ name: string; detail: Record<string, unknown> }> = [];
	const ctrl = new BatchReviewController({
		emit: (name, detail) => events.push({ name, detail }),
		onChange: () => {},
		now: () => clock,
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
	return {
		ctrl,
		part1Ids,
		setNow: (ms: number) => {
			clock = ms;
		},
	};
}

afterEach(() => {
	vi.useRealTimers();
});

describe('F9a finding 2: waiting exit on revision advance and expiry', () => {
	it('finding 2: waiting exits cleanly on revision advance without settlement and on timer expiry', async () => {
		{
			const { ctrl, part1Ids } = await startActingPart1(10);
			ctrl.setOutcomes([
				{
					part: 1,
					copy: 1,
					ids: part1Ids,
					revision: 1,
					at: T0 + 1_000,
					kind: 'waiting',
					notification: 'ntf_1',
					expiresAt: T0 + 600_000,
				},
			]);
			expect(ctrl.phase).toBe('waiting');
			ctrl.setBatch(makeBatch(10, { revision: 2, readAt: T0 + 5_000 }));
			expect(ctrl.phase).toBe('review');
			expect(ctrl.waiting).toBeNull();
			expect(ctrl.primaryDisabled).toBe(false);
			expect(ctrl.orderedChosenIds()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
		}

		{
			vi.useFakeTimers();
			const { ctrl, setNow, part1Ids } = await startActingPart1(10);
			ctrl.setOutcomes([
				{
					part: 1,
					copy: 1,
					ids: part1Ids,
					revision: 1,
					at: T0 + 1_000,
					kind: 'waiting',
					notification: 'ntf_2',
					expiresAt: T0 + 10_000,
				},
			]);
			setNow(T0 + 10_000);
			vi.advanceTimersByTime(10_000);
			expect(ctrl.phase).toBe('review');
			expect(ctrl.waiting).toBeNull();
			expect(ctrl.primaryDisabled).toBe(false);
			expect(ctrl.orderedChosenIds()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
		}
	});
});
