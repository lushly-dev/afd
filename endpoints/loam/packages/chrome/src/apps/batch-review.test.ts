/**
 * F9a unit tests for `loam-batch-review` (Mail step F9, section 12).
 * Covers planning, sizing, ceiling edges, all 11 outcome rows of 4.5, approval digest,
 * between-parts timing, Stop after this send, copy rule, read ordering, reload waiting,
 * no unprompted events, and `ceiling: null`.
 */

import {
	type BatchCeilingV1,
	type BatchItemV1,
	type BatchOutcomeV1,
	type BatchV1,
	measurePreview,
	PREVIEW_LIMITS_V1,
} from '@lushly-dev/loam-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	approvalDigestMatches,
	computeApprovalDigest,
	computeWordDiff,
	DIFF_MAX_BYTES,
	estimatePartCount,
	planPartSize,
	sizePartFromPreview,
} from './batch-review-plan.js';
import { BatchReviewController } from './batch-review-state.js';

const MAIL_CEILING: BatchCeilingV1 = {
	head: 11,
	perItem: 12,
	perDone: 1,
	entries: '/replyset/replies',
};

const T0 = Date.UTC(2026, 11, 9, 10, 42, 0);

function makeItem(id: number, overrides: Partial<BatchItemV1> = {}): BatchItemV1 {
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
			{
				key: 'subject',
				label: 'Subject',
				text: `Re: Item ${id}`,
				lines: 'one',
				source: 'from mail',
			},
			{
				key: 'sharedText',
				label: 'Reply text',
				text: 'Thanks, confirmed.',
				lines: 'body',
				source: 'yours',
			},
		],
		writer: 'You',
		...overrides,
	};
}

function makeBatch(
	count: number,
	overrides: Partial<BatchV1> & { itemOverrides?: Record<number, Partial<BatchItemV1>> } = {}
): BatchV1 {
	const { itemOverrides, ...rest } = overrides;
	const items = Array.from({ length: count }, (_, idx) => {
		const id = idx + 1;
		return makeItem(id, itemOverrides?.[id]);
	});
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
				text: 'Thanks, confirmed.',
				lines: 'body',
				source: 'yours',
			},
		],
		items,
		ceiling: MAIL_CEILING,
		...rest,
	};
}

/** Build a Mail-shaped part preview with exact value count: 11 + 12*replies + 1*sent. */
function mailPreviewRaw(
	ids: readonly (number | string)[],
	{
		sent = 0,
		textOf = (_id: number | string) => 'Thanks.',
	}: { sent?: number; textOf?: (id: number | string) => string } = {}
) {
	return {
		replyset: {
			id: 1,
			revision: 1,
			state: sent > 0 ? 'partial' : 'open',
			from: 'me@example.com',
			content: {
				trust: 'content',
				sharedText: 'Thanks.',
				alreadySent: Array.from({ length: sent }, (_, i) => `s${i + 1}@example.org`),
			},
			replies: ids.map((id) => ({
				reply: id,
				differs: false,
				replyToDiffers: false,
				author: 'you',
				authorName: 'You',
				content: {
					trust: 'content',
					to: `sender${id}@example.org`,
					toName: `Sender ${id}`,
					subject: `Re: ${id}`,
					text: textOf(id),
				},
			})),
		},
	};
}

function makeController(startNow = T0) {
	let clock = startNow;
	const events: Array<{ name: string; detail: Record<string, unknown> }> = [];
	const ctrl = new BatchReviewController({
		emit: (name, detail) => events.push({ name, detail }),
		onChange: () => {},
		now: () => clock,
	});
	return {
		ctrl,
		events,
		setNow: (ms: number) => {
			clock = ms;
		},
	};
}

afterEach(() => {
	vi.useRealTimers();
});

describe('F9a planning and ceiling sizing (section 4.3)', () => {
	it('plans 15, 14, 13 and 12 at 0, 15, 29 and 42 done, clamped to [1, remaining]', () => {
		expect(planPartSize(MAIL_CEILING, 0, 40)).toBe(15);
		expect(planPartSize(MAIL_CEILING, 15, 25)).toBe(14);
		expect(planPartSize(MAIL_CEILING, 29, 11)).toBe(11);
		expect(planPartSize(MAIL_CEILING, 29, 20)).toBe(13);
		expect(planPartSize(MAIL_CEILING, 42, 20)).toBe(12);
		// Clamped to at least 1 even when doneCount is huge
		expect(planPartSize(MAIL_CEILING, 250, 5)).toBe(1);
		// Clamped to remaining when remaining < hint
		expect(planPartSize(MAIL_CEILING, 0, 3)).toBe(3);
		// 40 replies take 3 parts (15, 14, 11)
		expect(estimatePartCount(MAIL_CEILING, 0, 40)).toBe(3);
	});

	it('respects exact edges: 200 values fits and 201 does not; 65,536 bytes fits and 65,537 does not', () => {
		// 15 replies + 9 sent = 11 + 180 + 9 = 200 values -> fits
		const at200 = mailPreviewRaw(
			Array.from({ length: 15 }, (_, i) => i + 1),
			{ sent: 9 }
		);
		expect(measurePreview(at200).values).toBe(200);
		expect(sizePartFromPreview(at200, MAIL_CEILING)).toEqual({ kind: 'fits' });

		// 15 replies + 10 sent = 201 values -> shrinks to 14
		const at201 = mailPreviewRaw(
			Array.from({ length: 15 }, (_, i) => i + 1),
			{ sent: 10 }
		);
		expect(measurePreview(at201).values).toBe(201);
		expect(sizePartFromPreview(at201, MAIL_CEILING)).toEqual({ kind: 'shrink', count: 14 });

		// Exact 65,536 bytes -> fits
		const bare = mailPreviewRaw([1, 2], { textOf: (id) => (id === 1 ? '' : 'Hi.') });
		const bareBytes = measurePreview(bare).bytes;
		const exact64k = mailPreviewRaw([1, 2], {
			textOf: (id) => (id === 1 ? 'x'.repeat(PREVIEW_LIMITS_V1.maxBytes - bareBytes) : 'Hi.'),
		});
		expect(measurePreview(exact64k).bytes).toBe(65_536);
		expect(sizePartFromPreview(exact64k, MAIL_CEILING)).toEqual({ kind: 'fits' });

		// 65,537 bytes -> shrinks to 1
		const over64k = mailPreviewRaw([1, 2], {
			textOf: (id) => (id === 1 ? 'x'.repeat(PREVIEW_LIMITS_V1.maxBytes - bareBytes + 1) : 'Hi.'),
		});
		expect(measurePreview(over64k).bytes).toBe(65_537);
		expect(sizePartFromPreview(over64k, MAIL_CEILING)).toEqual({ kind: 'shrink', count: 1 });
	});

	it('sizes a part from its preview when past bytes, when rest changes size, caps at 3 previews, and rejects 1 item too large alone', async () => {
		// 1) Past byte ceiling: shrinks from 3 to 2 and fires act
		{
			const { ctrl, events } = makeController();
			ctrl.setBatch(makeBatch(3));
			await ctrl.start();
			expect(events.at(-1)).toEqual({
				name: 'batch-review-preview',
				detail: { copy: 1, revision: 1, part: 1, ids: [1, 2, 3] },
			});
			const big = mailPreviewRaw([1, 2, 3], { textOf: () => 'a'.repeat(25_000) });
			ctrl.setPreviews([
				{ part: 1, ids: [1, 2, 3], copy: 1, revision: 1, readAt: T0, raw: big, items: [] },
			]);
			// Should request shorter preview of [1, 2]
			expect(events.at(-1)).toEqual({
				name: 'batch-review-preview',
				detail: { copy: 1, revision: 1, part: 1, ids: [1, 2] },
			});
			const smaller = mailPreviewRaw([1, 2], { textOf: () => 'a'.repeat(25_000) });
			ctrl.setPreviews([
				{ part: 1, ids: [1, 2], copy: 1, revision: 1, readAt: T0, raw: smaller, items: [] },
			]);
			expect(events.at(-1)).toEqual({
				name: 'batch-review-act',
				detail: { copy: 1, revision: 1, part: 1, ids: [1, 2] },
			});
		}

		// 2) Preview whose rest changes size -> re-sizes, caps at 3 previews and stops invalid
		{
			const { ctrl, events } = makeController();
			ctrl.setBatch(makeBatch(5));
			await ctrl.start();
			// Attempt 1: 5 items -> shrinks to 4
			ctrl.setPreviews([
				{
					part: 1,
					ids: [1, 2, 3, 4, 5],
					copy: 1,
					revision: 1,
					readAt: T0,
					raw: mailPreviewRaw([1, 2, 3, 4, 5], { textOf: () => 'b'.repeat(14_000) }),
					items: [],
				},
			]);
			expect(events.at(-1)?.detail.ids).toEqual([1, 2, 3, 4]);
			// Attempt 2: rest grew so 4 still doesn't fit -> shrinks to 3
			ctrl.setPreviews([
				{
					part: 1,
					ids: [1, 2, 3, 4],
					copy: 1,
					revision: 1,
					readAt: T0,
					raw: {
						...mailPreviewRaw([1, 2, 3, 4], { textOf: () => 'b'.repeat(14_000) }),
						extraRest: 'z'.repeat(15_000),
					},
					items: [],
				},
			]);
			expect(events.at(-1)?.detail.ids).toEqual([1, 2, 3]);
			// Attempt 3: still doesn't fit -> stops invalid (at most 3 previews!)
			ctrl.setPreviews([
				{
					part: 1,
					ids: [1, 2, 3],
					copy: 1,
					revision: 1,
					readAt: T0,
					raw: {
						...mailPreviewRaw([1, 2, 3], { textOf: () => 'b'.repeat(14_000) }),
						extraRest: 'z'.repeat(30_000),
					},
					items: [],
				},
			]);
			expect(ctrl.phase).toBe('invalid');
			expect(events.filter((e) => e.name === 'batch-review-preview')).toHaveLength(3);
			expect(events.filter((e) => e.name === 'batch-review-act')).toHaveLength(0);
		}

		// 3) Single item too large alone -> invalid with "Shorten it or your shared text" and leaves plan
		{
			const { ctrl, events } = makeController();
			ctrl.setBatch(makeBatch(2));
			await ctrl.start();
			ctrl.setPreviews([
				{
					part: 1,
					ids: [1, 2],
					copy: 1,
					revision: 1,
					readAt: T0,
					raw: mailPreviewRaw([1, 2], { textOf: (id) => (id === 1 ? 'x'.repeat(70_000) : 'ok') }),
					items: [],
				},
			]);
			expect(ctrl.phase).toBe('invalid');
			expect(ctrl.alertText).toContain('Shorten it or your shared text');
			expect(ctrl.orderedChosenIds()).toEqual([2]);
			expect(events.filter((e) => e.name === 'batch-review-act')).toHaveLength(0);
		}
	});

	it('ceiling: null sends all chosen items as one part without previewing', async () => {
		const { ctrl, events } = makeController();
		ctrl.setBatch(makeBatch(12, { ceiling: null, irreversible: false }));
		await ctrl.start();
		expect(events).toEqual([
			{
				name: 'batch-review-act',
				detail: {
					copy: 1,
					revision: 1,
					part: 1,
					ids: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
				},
			},
		]);
	});
});

describe('F9a outcomes table (section 4.5)', () => {
	async function startPart1(count = 20) {
		const h = makeController();
		h.ctrl.setBatch(makeBatch(count));
		await h.ctrl.start();
		const ids = (h.events.at(-1)?.detail.ids as number[]) ?? [];
		h.ctrl.setPreviews([
			{ part: 1, ids, copy: 1, revision: 1, readAt: T0, raw: mailPreviewRaw(ids), items: [] },
		]);
		expect(h.events.at(-1)?.name).toBe('batch-review-act');
		return { ...h, part1Ids: ids };
	}

	it('declined (slot): disables press for 60s, re-enables after window or earlier on revision advance', async () => {
		vi.useFakeTimers();
		const { ctrl, setNow, part1Ids } = await startPart1(20);
		const declinedAt = T0 + 2_000;
		setNow(declinedAt);
		ctrl.setOutcomes([
			{
				part: 1,
				copy: 1,
				ids: part1Ids,
				revision: 1,
				at: declinedAt,
				kind: 'declined',
				notice: {
					text: 'Loam reported at 10:42 that this send was declined. Nothing was sent',
					tone: 'info',
					at: declinedAt,
				},
			},
		]);
		expect(ctrl.phase).toBe('declined');
		expect(ctrl.primaryDisabled).toBe(true);
		expect(ctrl.statusText).toContain('declined');

		// 30s later: still disabled
		setNow(declinedAt + 30_000);
		expect(ctrl.primaryDisabled).toBe(true);

		// 60s later: timer fires and re-enables
		setNow(declinedAt + 60_000);
		vi.advanceTimersByTime(60_000);
		expect(ctrl.primaryDisabled).toBe(false);
		expect(ctrl.phase).toBe('review');

		// Test early end by read past revision
		const h2 = await startPart1(20);
		h2.setNow(declinedAt);
		h2.ctrl.setOutcomes([
			{
				part: 1,
				copy: 1,
				ids: h2.part1Ids,
				revision: 1,
				at: declinedAt,
				kind: 'declined',
			},
		]);
		expect(h2.ctrl.primaryDisabled).toBe(true);
		h2.ctrl.setBatch(makeBatch(20, { revision: 2, readAt: declinedAt + 5_000 }));
		expect(h2.ctrl.primaryDisabled).toBe(false);
	});

	it('declined (inbox): disables press until waiting question expiresAt', async () => {
		vi.useFakeTimers();
		const { ctrl, setNow, part1Ids } = await startPart1(20);
		const expiresAt = T0 + 600_000;
		ctrl.setOutcomes([
			{
				part: 1,
				copy: 1,
				ids: part1Ids,
				revision: 1,
				at: T0 + 1_000,
				kind: 'waiting',
				notification: 'ntf_1',
				expiresAt,
			},
		]);
		expect(ctrl.phase).toBe('waiting');
		setNow(T0 + 5_000);
		ctrl.setOutcomes([
			{
				part: 1,
				copy: 1,
				ids: part1Ids,
				revision: 1,
				at: T0 + 5_000,
				kind: 'declined',
			},
		]);
		expect(ctrl.phase).toBe('declined');
		// Past 60s slot window, still disabled until expiresAt!
		setNow(T0 + 120_000);
		expect(ctrl.primaryDisabled).toBe(true);
		setNow(expiresAt);
		vi.advanceTimersByTime(600_000);
		expect(ctrl.primaryDisabled).toBe(false);
	});

	it('waiting answered in inbox: revision advance with settled items ends in partly-done', async () => {
		const { ctrl, part1Ids } = await startPart1(20);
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
		const overrides: Record<number, Partial<BatchItemV1>> = {};
		for (const id of part1Ids) overrides[id] = { state: 'done', choosable: false };
		ctrl.setBatch(makeBatch(20, { revision: 2, readAt: T0 + 10_000, itemOverrides: overrides }));
		expect(ctrl.phase).toBe('partly-done');
		expect(ctrl.waiting).toBeNull();
	});

	it('partial: shows dated notice with no counts, stops, failed item leaves plan while unreached stay chosen', async () => {
		const { ctrl, part1Ids } = await startPart1(20);
		ctrl.setOutcomes([
			{
				part: 1,
				copy: 1,
				ids: part1Ids,
				revision: 1,
				at: T0 + 2_000,
				kind: 'partial',
				notice: {
					text: 'Mail reported at 10:42 that this send stopped at a reply it could not send',
					tone: 'danger',
					at: T0 + 2_000,
				},
			},
		]);
		expect(ctrl.phase).toBe('partly-done');
		expect(ctrl.alertText).toBe(
			'Mail reported at 10:42 that this send stopped at a reply it could not send'
		);
		const overrides: Record<number, Partial<BatchItemV1>> = {
			1: { state: 'done', choosable: false },
			2: { state: 'failed', choosable: true },
		};
		ctrl.setBatch(makeBatch(20, { revision: 2, readAt: T0 + 3_000, itemOverrides: overrides }));
		expect(ctrl.chosen.has(1)).toBe(false);
		expect(ctrl.chosen.has(2)).toBe(false); // failed item leaves plan until chosen again
		expect(ctrl.chosen.has(3)).toBe(true); // unreached items stay chosen
	});

	it('unknown with blocked, asking, busy with Continue, too-large retry once, changed, lost, refused', async () => {
		// unknown + blocked
		{
			const { ctrl, part1Ids } = await startPart1(5);
			ctrl.setOutcomes([
				{
					part: 1,
					copy: 1,
					ids: part1Ids,
					revision: 1,
					at: T0 + 1_000,
					kind: 'unknown',
					notice: { text: 'Outcome unknown at 10:42', tone: 'info', at: T0 + 1_000 },
				},
			]);
			ctrl.setBlocked('Settle the reply whose outcome is unknown first');
			expect(ctrl.alertText).toBe('Outcome unknown at 10:42');
			expect(ctrl.primaryDisabled).toBe(true);
		}

		// asking
		{
			const { ctrl, part1Ids } = await startPart1(5);
			ctrl.setOutcomes([
				{ part: 1, copy: 1, ids: part1Ids, revision: 1, at: T0 + 1_000, kind: 'asking' },
			]);
			expect(ctrl.phase).toBe('paused');
			expect(ctrl.statusText).toBe('Answer it in Loam');
		}

		// busy + Continue
		{
			const { ctrl, events, part1Ids } = await startPart1(5);
			ctrl.setOutcomes([
				{
					part: 1,
					copy: 1,
					ids: part1Ids,
					revision: 1,
					at: T0 + 1_000,
					kind: 'busy',
					notice: {
						text: "Loam couldn't ask you at 10:42: another prompt is open. Nothing was sent",
						tone: 'info',
						at: T0 + 1_000,
					},
				},
			]);
			expect(ctrl.phase).toBe('paused');
			expect(ctrl.pauseReason).toBe('busy');
			const before = events.length;
			await ctrl.continuePlan();
			expect(events.length).toBe(before + 1);
			expect(events.at(-1)?.name).toBe('batch-review-preview');
		}

		// too-large retries once, second time stops invalid
		{
			const { ctrl, events, part1Ids } = await startPart1(5);
			const previewsBefore = events.filter((e) => e.name === 'batch-review-preview').length;
			ctrl.setOutcomes([
				{ part: 1, copy: 1, ids: part1Ids, revision: 1, at: T0 + 1_000, kind: 'too-large' },
			]);
			expect(events.filter((e) => e.name === 'batch-review-preview').length).toBe(
				previewsBefore + 1
			);
			// Supply a preview that fits, fire act again, then second too-large stops invalid
			ctrl.setPreviews([
				{
					part: 1,
					ids: part1Ids,
					copy: 1,
					revision: 1,
					readAt: T0 + 1_500,
					raw: mailPreviewRaw(part1Ids),
					items: [],
				},
			]);
			ctrl.setOutcomes([
				{ part: 1, copy: 1, ids: part1Ids, revision: 1, at: T0 + 2_000, kind: 'too-large' },
			]);
			expect(ctrl.phase).toBe('invalid');
		}

		// changed, lost, refused
		for (const kind of ['changed', 'lost', 'refused'] as const) {
			const { ctrl, part1Ids } = await startPart1(5);
			ctrl.setOutcomes([
				{
					part: 1,
					copy: 1,
					ids: part1Ids,
					revision: 1,
					at: T0 + 1_000,
					kind,
					notice: { text: `Notice for ${kind}`, tone: 'danger', at: T0 + 1_000 },
				},
			]);
			if (kind === 'changed') {
				expect(ctrl.phase).toBe('changed');
				expect(ctrl.statusText).toBe('This changed since you looked');
			} else {
				expect(ctrl.alertText).toBe(`Notice for ${kind}`);
			}
		}
	});
});

describe('F9a approval digest, between parts, Stop after, copy rule, reload and invariants', () => {
	it('approval digest pauses on change in shared or unfired item fields, not on own-send revision', async () => {
		const b1 = makeBatch(20);
		const digest = await computeApprovalDigest(b1, new Set(b1.items.map((i) => i.id)));
		const fired = new Set<number | string>(Array.from({ length: 15 }, (_, i) => i + 1));

		// Own-send revision (items 1..15 done, revision 2) matches!
		const ownSend: Record<number, Partial<BatchItemV1>> = {};
		for (let i = 1; i <= 15; i += 1) ownSend[i] = { state: 'done', choosable: false };
		expect(
			await approvalDigestMatches(
				makeBatch(20, { revision: 2, itemOverrides: ownSend }),
				digest,
				fired
			)
		).toBe(true);

		// Change in shared pauses
		expect(
			await approvalDigestMatches(
				makeBatch(20, {
					revision: 2,
					shared: [
						{
							key: 'from',
							label: 'From',
							text: 'other@example.com',
							lines: 'one',
							source: 'from mail',
						},
					],
					itemOverrides: ownSend,
				}),
				digest,
				fired
			)
		).toBe(false);

		// Change in unfired item's order, title, fields, before, or writer pauses
		for (const patch of [
			{ order: 99 },
			{
				title: {
					key: 'to',
					label: 'To',
					text: 'changed@example.org',
					lines: 'one' as const,
					source: 'from mail',
				},
			},
			{
				fields: [
					{
						key: 'sharedText',
						label: 'Reply text',
						text: 'Edited!',
						lines: 'body' as const,
						source: 'yours',
					},
				],
			},
			{
				before: [{ key: 'h', label: 'H', text: 'old', lines: 'one' as const, source: 'from deck' }],
			},
			{ writer: 'Someone else' },
		]) {
			expect(
				await approvalDigestMatches(
					makeBatch(20, { revision: 2, itemOverrides: { ...ownSend, 16: patch } }),
					digest,
					fired
				)
			).toBe(false);
		}
	});

	it('between parts: handles batch before done, ignores mid-send unsettled read, pauses on staleAt, stops on ready read after outcome.at, never fires an id twice', async () => {
		// 1) Batch arrives BEFORE done -> advances to part 2 once done arrives
		{
			const { ctrl, events, setNow } = makeController(T0);
			ctrl.setBatch(makeBatch(20));
			await ctrl.start();
			const p1 = events.at(-1)?.detail.ids as number[];
			setNow(T0 + 1_000);
			ctrl.setPreviews([
				{ part: 1, ids: p1, copy: 1, revision: 1, readAt: T0, raw: mailPreviewRaw(p1), items: [] },
			]);
			// Batch begun before firedAt is ignored for planning
			const settled: Record<number, Partial<BatchItemV1>> = {};
			for (const id of p1) settled[id] = { state: 'done', choosable: false };
			ctrl.setBatch(makeBatch(20, { revision: 2, readAt: T0 + 500, itemOverrides: settled }));
			// Settled batch begun at or after firedAt arrives BEFORE done
			ctrl.setBatch(makeBatch(20, { revision: 3, readAt: T0 + 1_500, itemOverrides: settled }));
			ctrl.setOutcomes([{ part: 1, copy: 1, ids: p1, revision: 1, at: T0 + 2_000, kind: 'done' }]);
			// Wait for the async digest check to emit part 2 rather than a fixed delay, which a busy
			// host can outlast (#4899, as #4822).
			await vi.waitFor(() => expect(events.at(-1)?.name).toBe('batch-review-preview'), {
				timeout: 5_000,
			});
			const p2Event = events.at(-1);
			expect(p2Event?.name).toBe('batch-review-preview');
			expect(p2Event?.detail.part).toBe(2);
			expect(p2Event?.detail.ids).toEqual([16, 17, 18, 19, 20]);
		}

		// 2) Read begun between firedAt and outcome.at showing part unsettled is ignored
		{
			const { ctrl, events, setNow } = makeController(T0);
			ctrl.setBatch(makeBatch(20));
			await ctrl.start();
			const p1 = events.at(-1)?.detail.ids as number[];
			setNow(T0 + 1_000);
			ctrl.setPreviews([
				{ part: 1, ids: p1, copy: 1, revision: 1, readAt: T0, raw: mailPreviewRaw(p1), items: [] },
			]);
			ctrl.setOutcomes([{ part: 1, copy: 1, ids: p1, revision: 1, at: T0 + 5_000, kind: 'done' }]);
			// Unsettled read begun at T0 + 2_000 (< outcome.at 5_000) -> ignored!
			ctrl.setBatch(makeBatch(20, { revision: 1, readAt: T0 + 2_000 }));
			expect(ctrl.phase).toBe('running');

			// Unsettled read begun at T0 + 6_000 (>= outcome.at) showing ready -> stops, never fires part again
			ctrl.setBatch(makeBatch(20, { revision: 1, readAt: T0 + 6_000 }));
			expect(ctrl.phase).toBe('partly-done');
			expect(ctrl.statusText).toContain('unsent');
			expect(events.filter((e) => e.name === 'batch-review-act')).toHaveLength(1);
		}

		// 3) Failed read (staleAt >= outcome.at) pauses
		{
			const { ctrl, events, setNow } = makeController(T0);
			ctrl.setBatch(makeBatch(20));
			await ctrl.start();
			const p1 = events.at(-1)?.detail.ids as number[];
			setNow(T0 + 1_000);
			ctrl.setPreviews([
				{ part: 1, ids: p1, copy: 1, revision: 1, readAt: T0, raw: mailPreviewRaw(p1), items: [] },
			]);
			ctrl.setOutcomes([{ part: 1, copy: 1, ids: p1, revision: 1, at: T0 + 2_000, kind: 'done' }]);
			ctrl.setStaleAt(T0 + 3_000);
			expect(ctrl.phase).toBe('paused');
			expect(ctrl.pauseReason).toBe('stale');
		}
	});

	it('Stop after this send ends the plan in partly-done after the in-flight part finishes', async () => {
		const { ctrl, events, setNow } = makeController(T0);
		ctrl.setBatch(makeBatch(20));
		await ctrl.start();
		const p1 = events.at(-1)?.detail.ids as number[];
		setNow(T0 + 1_000);
		ctrl.setPreviews([
			{ part: 1, ids: p1, copy: 1, revision: 1, readAt: T0, raw: mailPreviewRaw(p1), items: [] },
		]);
		ctrl.stopAfter();
		const settled: Record<number, Partial<BatchItemV1>> = {};
		for (const id of p1) settled[id] = { state: 'done', choosable: false };
		ctrl.setOutcomes([{ part: 1, copy: 1, ids: p1, revision: 1, at: T0 + 2_000, kind: 'done' }]);
		ctrl.setBatch(makeBatch(20, { revision: 2, readAt: T0 + 2_500, itemOverrides: settled }));
		await new Promise((r) => setTimeout(r, 10));
		expect(ctrl.phase).toBe('partly-done');
		expect(events.filter((e) => e.name === 'batch-review-preview')).toHaveLength(1);
	});

	it('copy change drops state and surfaces an outcome recorded with the new copy once', () => {
		const { ctrl } = makeController();
		ctrl.setBatch(makeBatch(5, { copy: 1, revision: 3 }));
		const newCopyOutcome: BatchOutcomeV1 = {
			part: 1,
			copy: 2,
			ids: [1, 2, 3, 4, 5],
			revision: 1,
			at: T0 + 1_000,
			kind: 'refused',
			notice: { text: 'Set was made anew', tone: 'warning', at: T0 + 1_000 },
		};
		ctrl.setOutcomes([newCopyOutcome]);
		expect(ctrl.alertText).toBe(''); // not yet on copy 2
		ctrl.setBatch(makeBatch(5, { copy: 2, revision: 1 }));
		expect(ctrl.alertText).toBe('Set was made anew');
	});

	it('ignores an older batch by revision and by readAt at the same revision', () => {
		const { ctrl } = makeController();
		ctrl.setBatch(makeBatch(5, { revision: 3, readAt: T0 + 5_000 }));
		expect(ctrl.setBatch(makeBatch(5, { revision: 2, readAt: T0 + 9_000 }))).toBe(false);
		expect(ctrl.setBatch(makeBatch(5, { revision: 3, readAt: T0 + 4_000 }))).toBe(false);
		expect(ctrl.setBatch(makeBatch(5, { revision: 3, readAt: T0 + 5_000 }))).toBe(false);
		expect(ctrl.setBatch(makeBatch(5, { revision: 3, readAt: T0 + 6_000 }))).toBe(true);
	});

	it('reloaded review planning the same part answered CONFIRMATION_PENDING shows waiting', async () => {
		const { ctrl, events } = makeController();
		ctrl.setBatch(makeBatch(20, { revision: 2 }));
		await ctrl.start();
		const p1 = events.at(-1)?.detail.ids as number[];
		ctrl.setPreviews([
			{ part: 1, ids: p1, copy: 1, revision: 2, readAt: T0, raw: mailPreviewRaw(p1), items: [] },
		]);
		ctrl.setOutcomes([
			{
				part: 1,
				copy: 1,
				ids: p1,
				revision: 2,
				at: T0 + 1_000,
				kind: 'waiting',
				notification: 'ntf_existing',
				expiresAt: T0 + 600_000,
			},
		]);
		expect(ctrl.phase).toBe('waiting');
		expect(ctrl.waiting?.notification).toBe('ntf_existing');
	});

	it('fires no event without a press or confirmed part', () => {
		const { ctrl, events } = makeController();
		ctrl.setLoading(true);
		ctrl.setBatch(makeBatch(10));
		ctrl.setStaleAt(T0 + 1_000);
		ctrl.setBlocked('Unsaved edits');
		ctrl.setBlocked(null);
		ctrl.setOutcomes([
			{ part: 1, copy: 1, ids: [1], revision: 1, at: T0 + 2_000, kind: 'changed' },
		]);
		expect(events).toEqual([]);
	});

	it('word diff marks insertions/deletions and falls back to unmarked past 48 KiB', () => {
		const small = computeWordDiff('Hello Thursday world', 'Hello Friday world');
		expect(small.marked).toBe(true);
		if (small.marked) {
			expect(small.spans.some((s) => s.kind === 'del' && s.text.includes('Thursday'))).toBe(true);
			expect(small.spans.some((s) => s.kind === 'add' && s.text.includes('Friday'))).toBe(true);
		}
		const huge = computeWordDiff('a '.repeat(10), 'a'.repeat(DIFF_MAX_BYTES + 10));
		expect(huge).toEqual({ marked: false, reason: 'too-large' });
	});
});

describe('F9a review pass 1 regressions', () => {
	async function startActingPart1(count = 20) {
		const h = makeController();
		h.ctrl.setBatch(makeBatch(count));
		await h.ctrl.start();
		const ids = (h.events.at(-1)?.detail.ids as number[]) ?? [];
		h.ctrl.setPreviews([
			{ part: 1, ids, copy: 1, revision: 1, readAt: T0, raw: mailPreviewRaw(ids), items: [] },
		]);
		expect(h.events.at(-1)?.name).toBe('batch-review-act');
		return { ...h, part1Ids: ids };
	}

	it('finding 1: clears #firedIds when a plan stops so unreached and re-chosen failed items remain sendable', async () => {
		// partial with 10 replies: 1 done, 2 failed, 3..10 unreached ready
		{
			const { ctrl, events, part1Ids } = await startActingPart1(10);
			ctrl.setOutcomes([
				{ part: 1, copy: 1, ids: part1Ids, revision: 1, at: T0 + 1_000, kind: 'partial' },
			]);
			ctrl.setBatch(
				makeBatch(10, {
					revision: 2,
					readAt: T0 + 2_000,
					itemOverrides: {
						1: { state: 'done', choosable: false },
						2: { state: 'failed', choosable: true },
					},
				})
			);
			expect(ctrl.orderedChosenIds()).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
			expect(ctrl.primaryDisabled).toBe(false);
			// Re-choosing the failed item includes it in orderedChosenIds and next press
			ctrl.chosen.add(2);
			expect(ctrl.orderedChosenIds()).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10]);
			await ctrl.start();
			expect(events.at(-1)?.name).toBe('batch-review-preview');
			expect(events.at(-1)?.detail.ids).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10]);
		}

		// changed, lost, refused, unknown all clear #firedIds so items stay sendable
		for (const kind of ['changed', 'lost', 'refused', 'unknown'] as const) {
			const { ctrl, part1Ids } = await startActingPart1(5);
			ctrl.setOutcomes([{ part: 1, copy: 1, ids: part1Ids, revision: 1, at: T0 + 1_000, kind }]);
			expect(ctrl.orderedChosenIds(), kind).toEqual([1, 2, 3, 4, 5]);
			expect(ctrl.primaryDisabled, kind).toBe(false);
		}
	});
});
