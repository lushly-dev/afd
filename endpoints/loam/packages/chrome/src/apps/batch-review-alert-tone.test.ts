import type { BatchItemV1, BatchV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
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

async function startActingPart1() {
	const events: Array<{ name: string; detail: Record<string, unknown> }> = [];
	const ctrl = new BatchReviewController({
		emit: (name, detail) => events.push({ name, detail }),
		onChange: () => {},
		now: () => T0,
	});
	ctrl.setBatch(makeBatch(5));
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
	return { ctrl, part1Ids };
}

describe('F9a finding 25: live-alert notice tone', () => {
	it('finding 25: preserves notice tone on alertTone for unknown, lost, and warning outcomes', async () => {
		{
			const { ctrl, part1Ids } = await startActingPart1();
			ctrl.setOutcomes([
				{
					part: 1,
					copy: 1,
					ids: part1Ids,
					revision: 1,
					at: T0 + 1_000,
					kind: 'unknown',
					notice: { text: 'Outcome unknown', tone: 'info', at: T0 + 1_000 },
				},
			]);
			expect((ctrl as { alertTone?: string }).alertTone).toBe('info');
		}
		{
			const { ctrl, part1Ids } = await startActingPart1();
			ctrl.setOutcomes([
				{
					part: 1,
					copy: 1,
					ids: part1Ids,
					revision: 1,
					at: T0 + 1_000,
					kind: 'lost',
					notice: { text: 'Answer lost', tone: 'info', at: T0 + 1_000 },
				},
			]);
			expect((ctrl as { alertTone?: string }).alertTone).toBe('info');
		}
		{
			const { ctrl, part1Ids } = await startActingPart1();
			ctrl.setOutcomes([
				{
					part: 1,
					copy: 1,
					ids: part1Ids,
					revision: 1,
					at: T0 + 1_000,
					kind: 'refused',
					notice: { text: 'Set was made anew', tone: 'warning', at: T0 + 1_000 },
				},
			]);
			expect((ctrl as { alertTone?: string }).alertTone).toBe('warning');
		}
	});
});
