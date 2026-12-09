import type { BatchCeilingV1, BatchItemV1, BatchOutcomeV1, BatchV1 } from '@lushly-dev/loam-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BatchReviewController, type BatchReviewHost } from './batch-review-state.js';

const MAIL_CEILING: BatchCeilingV1 = {
	head: 11,
	perItem: 12,
	perDone: 1,
	entries: '/replyset/replies',
};

function makeBatch(count: number): BatchV1 {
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
				{ key: 'sharedText', label: 'Reply text', text: 'Thanks.', lines: 'body', source: 'yours' },
			],
			writer: 'You',
		};
	});
	return {
		batch: 'rs_1',
		copy: 1,
		revision: 1,
		readAt: 10_000,
		verbs: { act: 'Send', done: 'Sent', item: 'reply', items: 'replies' },
		irreversible: true,
		shared: [
			{ key: 'sharedText', label: 'Shared', text: 'Thanks.', lines: 'body', source: 'yours' },
		],
		items,
		ceiling: MAIL_CEILING,
	};
}

afterEach(() => {
	vi.useRealTimers();
});

describe('finding #30: replaced waiting clears waiting state and timer', () => {
	it('does not clobber a newly started plan when a replaced waiting timer elapses', async () => {
		vi.useFakeTimers();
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
		ctrl.setBatch(makeBatch(2));
		await ctrl.start();

		const prev = events.find((e) => e.name === 'batch-review-preview')?.detail as {
			part: number;
			ids: (number | string)[];
		};
		ctrl.setPreviews([
			{
				part: prev.part,
				copy: 1,
				revision: 1,
				readAt: 10_050,
				ids: prev.ids,
				items: [],
				raw: { replyset: { id: 1, replies: prev.ids.map((id) => ({ id, text: 'Thanks.' })) } },
			},
		]);

		const waitingOutcome: BatchOutcomeV1 = {
			part: prev.part,
			copy: 1,
			revision: 1,
			ids: prev.ids,
			kind: 'waiting',
			at: 10_100,
			notification: 'notif-1',
			expiresAt: 15_000,
		};
		ctrl.setOutcomes([waitingOutcome]);
		expect(ctrl.phase).toBe('waiting');
		expect(ctrl.waiting).not.toBeNull();

		ctrl.setOutcomes([
			waitingOutcome,
			{ part: prev.part, copy: 1, revision: 1, ids: prev.ids, kind: 'lost', at: 10_200 },
		]);
		expect(ctrl.waiting).toBeNull();
		expect(ctrl.phase).toBe('review');

		await ctrl.start();
		expect(ctrl.phase).toBe('running');

		clock = 20_000;
		vi.advanceTimersByTime(10_000);
		expect(ctrl.phase).toBe('running');
		expect(ctrl.statusText).not.toContain('expired');
	});
});
