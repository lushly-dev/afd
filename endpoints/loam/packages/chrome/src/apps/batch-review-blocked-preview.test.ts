import type { BatchItemV1, BatchV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it, vi } from 'vitest';
import { BatchReviewController } from './batch-review-state.js';

const T0 = Date.UTC(2026, 11, 9, 10, 42, 0);

function makeBatch(count: number): BatchV1 {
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
	};
}

describe('F9a finding 3: blocked pauses preview before act', () => {
	it('finding 3: setPreviews does not fire act while paused for blocked and resumes once blocked clears', async () => {
		const events: Array<{ name: string; detail: Record<string, unknown> }> = [];
		const ctrl = new BatchReviewController({
			emit: (name, detail) => events.push({ name, detail }),
			onChange: () => {},
			now: () => T0,
		});
		ctrl.setBatch(makeBatch(5));
		await ctrl.start();
		const ids = events.at(-1)?.detail.ids as number[];
		ctrl.setBlocked('Save or discard your changes first');
		expect(ctrl.phase).toBe('paused');
		expect(ctrl.pauseReason).toBe('blocked');

		ctrl.setPreviews([
			{
				part: 1,
				ids,
				copy: 1,
				revision: 1,
				readAt: T0,
				raw: { replyset: { replies: ids.map((id) => ({ id })) } },
				items: [],
			},
		]);
		expect(events.filter((e) => e.name === 'batch-review-act')).toHaveLength(0);

		ctrl.setBlocked(null);
		await vi.waitFor(() => {
			expect(ctrl.phase).toBe('running');
			expect(events.filter((e) => e.name === 'batch-review-act')).toHaveLength(1);
		});
	});
});
