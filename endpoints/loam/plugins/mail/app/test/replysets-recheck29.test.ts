/**
 * V9's delivery model (F7k re-check 29, step F7k, #4308, the owner's decision): findings 182 to 188 but 186, each named
 * `recheck N:` so one `-t` pattern selects it, and one rule test of the model's signals. They follow the contract at the
 * top of `replyset-sending.ts`: delivery comes only from a fresh read; every signal fences every set V9 holds; until a
 * fresh read each row and count awaits a refresh, read again on M45's schedule within a budget and then by Check again;
 * a command's own result is said only as what Mail reported. 182, 184, 185 and the rule test run through M45's real
 * update loop (`Updates`, as `elements.ts` wires it). Finding 186, the copy-in-Sent warning, is removed by design: V9 no
 * longer says it, so it has no test here.
 *
 * Re-check 40 (the owner's dated reads) replaced the fences, marks, sticky sent and budgets these tests were written
 * against: each test kept keeps its `recheck N:` name and checks its harm under the contract at the top of
 * `replyset-sending.ts`, and `replysets-dated.test.ts` checks the rule itself.
 */

import type { CommandResult, EventsV1, EventV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { ReplySetsView } from '../src/replysets.js';
import { Updates } from '../src/updates.js';
import { undated, undatedClaims } from './replyset-dates.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, outcomeNoticeText, previewIds } from './replyset-kit.js';
import { type Answer, failed, ok, scripted, statusOf } from './scripted.js';

const three = replysetData(1, 4, written(3));
const lost = failed('MOUNT_UNREACHABLE');
const inbox = failed('CONFIRMATION_PENDING', 'waits', {
	details: { notification: 'n1', expiresAt: 1_000_000 + 600_000 },
});
/** Reply 1 sent, at a revision moved on. */
const oneSent = ok(
	replysetData(1, 5, [{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)], {
		state: 'partial',
	})
);
/** Set 1 as the list reads it: at revision 4, nothing sent, unless `extra` says otherwise. */
const listed = (extra: Record<string, unknown> = {}) =>
	ok({
		replysets: [
			{
				id: 1,
				revision: 4,
				state: 'open',
				account: 1,
				story: null,
				totalReplies: 3,
				readyReplies: 3,
				sentReplies: 0,
				createdAt: 1_764_800_000_000,
				updatedAt: 1_764_800_000_004,
				...extra,
			},
		],
		nextCursor: null,
	});

/** Mail as the test has it: each read of the set, the list and the status answer with these. */
interface Mail {
	now: CommandResult<unknown>;
	list: CommandResult<unknown>;
	status: CommandResult<unknown>;
}

/** V9 on a scripted client and the test's clock, nothing opened yet. */
function viewOf(answers: Record<string, Answer[]> = {}) {
	const mail: Mail = {
		now: ok(three),
		list: listed() as CommandResult<unknown>,
		status: ok(statusOf([1, 10])),
	};
	const script = scripted({
		'mail-replyset-show': [() => mail.now],
		'mail-replyset-list': [() => mail.list],
		'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1)))],
		'mail-status': [() => mail.status],
		'mail-story-changes': [ok({ changes: [], nextCursor: 'c1' })],
		// Answered for a view of the old model: the model built here never asks (F7k re-check 29, the contract, 5).
		'confirmation-get': [ok({ state: 'expired' })],
		...answers,
	});
	const clock = { now: 1_000_000 };
	const view = new ReplySetsView(
		script.client,
		() => {},
		() => clock.now
	);
	return { ...script, view, mail, clock };
}

/** Loam's events as pages the test queues: a page of events, or an error the read throws. */
function eventsOf() {
	const pages: Array<EventV1[] | { code: string }> = [];
	/** While set, a read of the stream's head throws (F7k re-check 32, finding 209). */
	const head = { fails: false };
	let read = 0;
	const api: EventsV1 = {
		async list(options = {}) {
			if (options.since === undefined && head.fails) throw { code: 'EVENTS_UNAVAILABLE' };
			if (options.since === undefined) return { events: [], cursor: `c${read}`, hasMore: false };
			const page = pages.shift();
			if (!page) return { events: [], cursor: options.since, hasMore: false };
			if (!Array.isArray(page)) throw page;
			read++;
			return { events: page, cursor: `c${read}`, hasMore: pages.length > 0 };
		},
	};
	return { api, pages, head };
}

let ids = 0;
/** Mail's `mount-mutated` for `command`. */
const mutated = (command: string) =>
	({ id: `ev_${++ids}`, kind: 'mount-mutated', command }) as unknown as EventV1;
/** Loam's `confirmation-answered`, naming `notification`. */
const answeredEvent = (notification: string) =>
	({
		id: `ev_${++ids}`,
		kind: 'confirmation-answered',
		subject: { kind: 'confirmation', notification, scope: 'mail' },
	}) as unknown as EventV1;

/** M45's update loop on V9, wired as `elements.ts` wires it, with Loam's events as the test queues them. */
async function loop(shown: ReturnType<typeof viewOf>) {
	const { view, clock } = shown;
	const events = eventsOf();
	const updates = new Updates({
		client: shown.client,
		events: events.api,
		environment: { every: () => () => {}, visible: () => true },
		refresh: () => view.refresh(),
		answered: (notifications) => view.answered(notifications),
		wakes: () => true,
	});
	await updates.start();
	return {
		/**
		 * The element leaves and comes back: the loop stops and starts again (F7k re-check 30, finding 191), its read of
		 * the head failing if `headFails` (re-check 32, finding 209).
		 */
		reconnect: async (headFails = false) => {
			updates.stop();
			events.head.fails = headFails;
			await updates.start();
			events.head.fails = false;
		},
		/** Queues `pages`, then Loam's wakeup. */
		events: async (...pages: Array<EventV1[] | { code: string }>) => {
			events.pages.push(...pages);
			await updates.eventsChanged();
		},
		tick: async () => {
			clock.now += 60_000;
			await updates.tick();
		},
		focus: async () => {
			clock.now += 60_000;
			await updates.wake();
		},
	};
}

describe('V9: an event stream broken after a send event (F7k re-check 29)', () => {
	it('recheck 184: a send event on page one, an expired cursor on page two: the set is read again and recovers', async () => {
		const shown = viewOf();
		const { view, mail, named } = shown;
		await view.openSet(1);
		expect(undated(view.replies[0]?.facts[0])).toBe('Not sent');
		const m45 = await loop(shown);
		mail.now = lost;
		await m45.events([mutated('mail-replyset-part-send')], { code: 'EVENT_CURSOR_EXPIRED' });
		// What is said is the read before, dated by it (re-check 40).
		expect(undatedClaims(view)).toEqual([]);
		// Mail recovers: the tick reads the set again.
		mail.now = oneSent;
		const reads = named('mail-replyset-show').length;
		await m45.tick();
		expect(named('mail-replyset-show').length).toBeGreaterThan(reads);
		expect(undated(view.replies[0]?.facts[0])).toBe('Sent');
	});
});

describe('V9: a question Loam reports expired (F7k re-check 29)', () => {
	it('recheck 185: a repeated `expired` can no longer produce "Not sent" with Cancel', async () => {
		/** Confirmed before its deadline and being dispatched: Mail shows reply 1 being sent, the revision unmoved. */
		const dispatching = ok(
			replysetData(1, 4, [{ reply: 1, state: 'sending', text: 'Yes.' }, ...written(2, 2)], {
				state: 'sending',
			})
		);
		const shown = viewOf({ 'mail-replyset-part-send': [inbox] });
		const { view, mail, named } = shown;
		await view.openSet(1);
		await previewIds(view, [1]);
		await actIds(view, [1]);
		const m45 = await loop(shown);
		// The person confirms before the deadline: Loam's answer event comes, and Loam's own state reads `expired` while
		// the claimed send is dispatched. Mail's set still reads unchanged.
		await m45.events([answeredEvent('n1')]);
		for (let turn = 0; turn < 3; turn++) {
			await m45.tick();
			await m45.focus();
			await view.refresh();
			expect(undated(view.replies[0]?.facts[0]) === 'Not sent' && view.canCancel).toBe(false);
			expect(undated(view.outcome)).not.toMatch(/waiting for your answer/);
		}
		expect(named('confirmation-get')).toHaveLength(0);
		// Then Mail shows the claimed send under way.
		mail.now = dispatching;
		await view.refresh();
		expect(undated(view.replies[0]?.facts[0])).toBe('Being sent');
		expect(view.replies[0]?.locked).toBe(true);
		expect(view.canCancel).toBe(false);
	});
});

describe('V9: a lost Cancel, then Mail shows the reply being sent (F7k re-check 29)', () => {
	it('recheck 187: a `sending` read at the same revision says no "Cancel again", and offers no Cancel', async () => {
		const sending = ok(
			replysetData(1, 4, [{ reply: 1, state: 'sending', text: 'Yes.' }, ...written(2, 2)], {
				state: 'sending',
			})
		);
		const { view, mail } = viewOf({
			'mail-replyset-part-send': [inbox],
			'mail-replyset-update': [lost],
		});
		await view.openSet(1);
		await previewIds(view, [1]);
		await actIds(view, [1]);
		await view.retry();
		expect(view.canCancel).toBe(true);
		mail.now = sending;
		await view.cancelSend();
		expect(undated(view.notice?.text) ?? '').not.toMatch(/Cancel again/);
		expect(view.notice?.tone ?? 'info').toBe('info');
		expect(view.canCancel).toBe(false);
		await view.refresh();
		expect(undated(view.notice?.text) ?? '').not.toMatch(/Cancel again/);
		expect(undated(view.replies[0]?.facts[0])).toBe('Being sent');
		expect(view.canCancel).toBe(false);
	});
});

describe('V9: a result’s notice once Mail settles its replies (F7k re-check 29)', () => {
	it('recheck 188: after a fresh read settles the named replies, no "Awaiting refresh" notice is left', async () => {
		const partly = ok(
			replysetData(
				1,
				5,
				[
					{ reply: 1, state: 'sent', text: 'Yes.' },
					{ reply: 2, state: 'failed', text: 'Yes.' },
					...written(1, 3),
				],
				{ state: 'partial' }
			)
		);
		const { view, mail } = viewOf({
			'mail-replyset-part-preview': [ok(partPreview(1, 4, written(2)))],
			'mail-replyset-part-send': [
				failed('PROVIDER_REFUSED', 'refused', {
					details: { replyset: 1, revision: 5, failedReply: 2, sent: 1 },
				}),
			],
		});
		await view.openSet(1);
		await previewIds(view, [1, 2]);
		mail.now = lost;
		await actIds(view, [1, 2]);
		mail.now = partly;
		await view.refresh();
		expect(undated(view.replies[0]?.facts[0])).toBe('Sent');
		expect(undated(view.replies[1]?.facts[0])).toBe(
			'Not sent: its last try failed. Select this reply to try again'
		);
		// The provider's reason stays.
		expect(undated(outcomeNoticeText(view))).toMatch(/\(PROVIDER_REFUSED\)$/);
	});
});
