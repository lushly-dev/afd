import type { BatchItemV1, BatchV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it, vi } from 'vitest';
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
			{ key: 'from', label: 'From', text: 'me@example.com', lines: 'one', source: 'from mail' },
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

async function startActingPart1(count = 20) {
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

describe('F9a finding 4: continuePlan and blocked/stale/busy pauses', () => {
	it('finding 4: blocked pauses only between parts, checks digest on clear, and Continue is restricted to busy with digest check', async () => {
		// (a) blocked while previewing -> shared text edited (rev 2) -> blocked cleared -> changed, no act
		{
			const events: Array<{ name: string; detail: Record<string, unknown> }> = [];
			const ctrl = new BatchReviewController({
				emit: (name, detail) => events.push({ name, detail }),
				onChange: () => {},
				now: () => T0,
			});
			ctrl.setBatch(makeBatch(5));
			await ctrl.start();
			ctrl.setBlocked('Save or discard your changes first');
			ctrl.setBatch(
				makeBatch(5, {
					revision: 2,
					readAt: T0 + 2_000,
					shared: [
						{
							key: 'from',
							label: 'From',
							text: 'me@example.com',
							lines: 'one',
							source: 'from mail',
						},
						{
							key: 'sharedText',
							label: 'Your shared text',
							text: 'Edited shared text!',
							lines: 'body',
							source: 'yours',
						},
					],
				})
			);
			ctrl.setBlocked(null);
			await vi.waitFor(() => {
				expect(ctrl.phase).toBe('changed');
			});
			expect(ctrl.statusText).toContain('Review it again');
			expect(events.filter((e) => e.name === 'batch-review-act')).toHaveLength(0);
		}

		// (b) blocked set and cleared while part 1 is acting in slot -> does not pause or start part 2
		{
			const { ctrl, events } = await startActingPart1(20);
			const previewsBefore = events.filter((e) => e.name === 'batch-review-preview').length;
			ctrl.setBlocked('Editing another reply');
			expect(ctrl.phase).toBe('running');
			ctrl.setBlocked(null);
			await ctrl.continuePlan();
			expect(events.filter((e) => e.name === 'batch-review-preview')).toHaveLength(previewsBefore);
		}

		// (c) stale pause -> continuePlan is a no-op
		{
			const { ctrl, events, part1Ids } = await startActingPart1(20);
			ctrl.setOutcomes([
				{ part: 1, copy: 1, ids: part1Ids, revision: 1, at: T0 + 2_000, kind: 'done' },
			]);
			ctrl.setStaleAt(T0 + 3_000);
			expect(ctrl.phase).toBe('paused');
			expect(ctrl.pauseReason).toBe('stale');
			const previewsBefore = events.filter((e) => e.name === 'batch-review-preview').length;
			await ctrl.continuePlan();
			expect(events.filter((e) => e.name === 'batch-review-preview')).toHaveLength(previewsBefore);
		}

		// (d) busy + shared edit -> continuePlan verifies digest and transitions to changed
		{
			const { ctrl, events, part1Ids } = await startActingPart1(5);
			ctrl.setOutcomes([
				{ part: 1, copy: 1, ids: part1Ids, revision: 1, at: T0 + 1_000, kind: 'busy' },
			]);
			ctrl.setBatch(
				makeBatch(5, {
					revision: 2,
					readAt: T0 + 2_000,
					shared: [
						{
							key: 'from',
							label: 'From',
							text: 'changed@example.com',
							lines: 'one',
							source: 'from mail',
						},
					],
				})
			);
			const previewsBefore = events.filter((e) => e.name === 'batch-review-preview').length;
			await ctrl.continuePlan();
			expect(ctrl.phase).toBe('changed');
			expect(events.filter((e) => e.name === 'batch-review-preview')).toHaveLength(previewsBefore);
		}

		// (e) busy + revision 2 (unchanged content) -> continuePlan updates flight.revision and completes
		{
			const { ctrl, events, part1Ids } = await startActingPart1(5);
			ctrl.setOutcomes([
				{ part: 1, copy: 1, ids: part1Ids, revision: 1, at: T0 + 1_000, kind: 'busy' },
			]);
			ctrl.setBatch(makeBatch(5, { revision: 2, readAt: T0 + 2_000 }));
			await ctrl.continuePlan();
			expect(events.at(-1)).toEqual({
				name: 'batch-review-preview',
				detail: { copy: 1, revision: 2, part: 1, ids: part1Ids },
			});
			ctrl.setPreviews([
				{
					part: 1,
					ids: part1Ids,
					copy: 1,
					revision: 2,
					readAt: T0 + 3_000,
					raw: makePreviewRaw(part1Ids),
					items: [],
				},
			]);
			expect(events.at(-1)).toEqual({
				name: 'batch-review-act',
				detail: { copy: 1, revision: 2, part: 1, ids: part1Ids },
			});
		}
	});
});
