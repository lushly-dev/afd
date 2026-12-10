/**
 * V9's delivery model, wired (F7k re-check 30, step F7k, #4308): findings 189 to 198, each named `recheck N:` so one
 * `-t` pattern selects it. They keep the contract at the top of `replyset-sending.ts`. 189 to 192 run through M45's
 * real update loop (`Updates`, as `elements.ts` wires it): Loam's answer to any confirmation of Mail's is a signal, since
 * Loam journals a confirmed answer only after the command ran and a send that fails after delivering a reply raises no
 * `mount-mutated`; and every move of the events' cursor past events not all read is a gap that fences every set held.
 * 193 checks the text the desktop test waits for against the view as built.
 *
 * Re-check 40 (the owner's dated reads) replaced the fences, marks, sticky sent and budgets these tests were written
 * against: each test kept keeps its `recheck N:` name and checks its harm under the contract at the top of
 * `replyset-sending.ts`, and `replysets-dated.test.ts` checks the rule itself.
 */

import { readFileSync } from 'node:fs';
import type { CommandResult, EventsV1, EventV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { ReplySetsView } from '../src/replysets.js';
import { Updates } from '../src/updates.js';
import { undated, undatedClaims } from './replyset-dates.js';
import { MADE, partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, lastOutcome, previewIds } from './replyset-kit.js';
import { type Answer, failed, ok, scripted, statusOf } from './scripted.js';

const three = replysetData(1, 4, written(3));
const lost = failed('MOUNT_UNREACHABLE');
const storeFailed = failed('STORE_FAILED', 'the store failed');
const inbox = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });
/** Reply 1 sent, at a revision moved on. */
const oneSent = ok(
	replysetData(1, 5, [{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)], {
		state: 'partial',
	})
);
/** Set `id` as the list reads it: at revision 4, nothing sent, unless `extra` says otherwise. */
const row = (id: number, extra: Record<string, unknown> = {}) => ({
	id,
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
});
const listOf = (rows: unknown[], nextCursor: string | null = null) =>
	ok({ replysets: rows, nextCursor });

/** Mail as the test has it: each read of the set, the list and the status answer with these. */
interface Mail {
	now: CommandResult<unknown>;
	list: Answer;
	status: CommandResult<unknown>;
}

/** V9 on a scripted client and the test's clock, nothing opened yet. */
function viewOf(answers: Record<string, Answer[]> = {}) {
	const mail: Mail = {
		now: ok(three),
		list: listOf([row(1)]),
		status: ok(statusOf([1, 10])),
	};
	const script = scripted({
		'mail-replyset-show': [() => mail.now],
		'mail-replyset-list': [
			(input) => (typeof mail.list === 'function' ? mail.list(input) : mail.list),
		],
		'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1)))],
		'mail-status': [() => mail.status],
		'mail-story-changes': [ok({ changes: [], nextCursor: 'c1' })],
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

/**
 * A page with more after it, full as Loam fills one (200 events), the rest no signal: a page with more to read that is
 * not full is a gap (F7k re-check 39, finding 258).
 */
const full = (page: EventV1[]): EventV1[] => [
	...page,
	...Array.from({ length: Math.max(0, 200 - page.length) }, () => mutated('mail-thread-archive')),
];

/**
 * M45's update loop on V9, wired as `elements.ts` wires it. Loam's events are pages the test queues, a page of events
 * or an error the read throws; `head` is what a read of the stream's head returns, as a reconnect or a reset reads.
 */
async function loop(shown: ReturnType<typeof viewOf>) {
	const { view, clock } = shown;
	const pages: Array<EventV1[] | { code: string }> = [];
	let head: EventV1[] = [];
	let read = 0;
	const api: EventsV1 = {
		async list(options = {}) {
			if (options.since === undefined) {
				const events = head;
				head = [];
				return { events, cursor: `c${read}`, hasMore: false };
			}
			const page = pages.shift();
			if (!page) return { events: [], cursor: options.since, hasMore: false };
			if (!Array.isArray(page)) throw page;
			read++;
			const more = pages.length > 0;
			return { events: more ? full(page) : page, cursor: `c${read}`, hasMore: more };
		},
	};
	const updates = new Updates({
		client: shown.client,
		events: api,
		environment: { every: () => () => {}, visible: () => true },
		refresh: () => view.refresh(),
		answered: (notifications) => view.answered(notifications),
		wakes: () => true,
	});
	await updates.start();
	return {
		pages,
		/** Queues `queued`, then Loam's wakeup. */
		events: async (...queued: Array<EventV1[] | { code: string }>) => {
			pages.push(...queued);
			await updates.eventsChanged();
		},
		/** The element leaves the page: the loop stops. */
		disconnect: () => updates.stop(),
		/** The element is back: the loop starts again, the stream's head read as `latest`. */
		reconnect: (latest: EventV1[] = []) => {
			head = latest;
			return updates.start();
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

/** `replies` previewed and sent. */
async function sendThese(view: ReplySetsView, replies: number[]): Promise<void> {
	await previewIds(view, replies);
	await actIds(view, replies);
}

describe('V9: a reconnect of the events (F7k re-check 30)', () => {
	it('recheck 191: an answer event returned with the new cursor is applied, not dropped', async () => {
		const shown = viewOf({ 'mail-replyset-part-send': [inbox] });
		const { view, mail } = shown;
		await view.openSet(1);
		await sendThese(view, [1]);
		await view.retry();
		expect(view.waiting).toBe(true);
		const m45 = await loop(shown);
		m45.disconnect();
		// The person answers n1 in Loam while the element is away: the reconnect's head read returns its answer.
		mail.now = lost;
		await m45.reconnect([answeredEvent('n1')]);
		await view.refresh();
		expect(view.waiting).toBe(false);
		expect(view.canCancel).toBe(false);
	});
});

describe('V9: a catch-up past its page cap (F7k re-check 30)', () => {
	it('recheck 192: twenty pages, then a send on the twenty-first: that page is read on the next tick', async () => {
		const shown = viewOf();
		const { view, mail } = shown;
		await view.openSet(1);
		const m45 = await loop(shown);
		mail.now = lost;
		const unrelated = Array.from({ length: 20 }, () => [mutated('mail-thread-archive')]);
		await m45.events(...unrelated, [mutated('mail-replyset-part-send')]);
		// The catch-up stops at twenty pages: the twenty-first waits for the next tick (re-check 40).
		expect(m45.pages).toHaveLength(1);
		expect(undatedClaims(view)).toEqual([]);
		mail.now = oneSent;
		await m45.tick();
		expect(m45.pages).toHaveLength(0);
		await m45.focus();
		expect(undated(view.replies[0]?.facts[0])).toBe('Sent');
	});
});

describe('V9: the success the desktop test waits for (F7k re-check 30)', () => {
	it('recheck 193: the chosen reply’s row says "Sent", the rest stay unsent, and no "Sent 1 reply" is said', async () => {
		const shown = viewOf({
			'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1)))],
			'mail-replyset-part-send': [ok({ sent: 1 })],
		});
		const { view, mail } = shown;
		await view.openSet(1);
		await previewIds(view, [1]);
		mail.now = oneSent;
		await actIds(view, [1]);
		// The desktop test waits for the first fact of the chosen reply's row (`.facts .fact`) to read "Sent".
		expect(undated(view.replies[0]?.facts[0])).toBe('Sent');
		expect(undated(view.replies[1]?.facts[0])).toBe('Not sent');
		expect(view.replies[1]?.unsent).toBe(true);
		expect(undated(view.outcome)).toBe('Partly sent: the rest can be sent later');
		const words = [undated(view.outcome), undated(view.notice?.text) ?? '', ...view.about].join(
			' | '
		);
		expect(words).not.toMatch(/Sent 1 repl/);
		const views = readFileSync(new URL('../src/views-replysets.ts', import.meta.url), 'utf8');
		expect(views).toMatch(
			/<li class="item reply-row"[\s\S]*?<ul class="plain facts">[\s\S]*?class="fact"/
		);
	});
});

describe('V9: a reply chosen while the list is newer than the set (F7k re-check 30)', () => {
	it('recheck 194: the set opened from the list whose first read failed is read again by its id', async () => {
		const shown = viewOf();
		const { view, mail, named } = shown;
		await view.openList();
		mail.now = lost;
		await view.openSet(1);
		expect(view.set).toBeNull();
		// Check again is offered, and reads the set by its id (re-check 40).
		expect(view.canRecheck).toBe(true);
		mail.now = ok(three);
		const reads = named('mail-replyset-show').length;
		await view.recheck();
		expect(named('mail-replyset-show').length).toBeGreaterThan(reads);
		expect(view.set?.id).toBe(1);
	});
});

describe('V9: the list’s reads spent (F7k re-check 30)', () => {
	it('recheck 195: once a row on screen has spent its reads, the list offers Check again, which reads it', async () => {
		const shown = viewOf();
		const { view, mail, named } = shown;
		await view.openList();
		const m45 = await loop(shown);
		mail.list = storeFailed;
		await m45.events([mutated('mail-replyset-part-send')]);
		for (let turn = 0; turn < 4; turn++) await m45.tick();
		expect(view.canRecheck).toBe(true);
		mail.list = listOf([row(1, { revision: 5, state: 'partial', sentReplies: 1 })]);
		const reads = named('mail-replyset-list').length;
		await view.recheck();
		expect(named('mail-replyset-list')).toHaveLength(reads + 1);
		expect(undated(view.rows[0]?.about)).toMatch(/· 1 sent ·/);
		expect(view.canRecheck).toBe(true);
	});
});

describe('V9: Cancel with an unsaved edit (F7k re-check 30)', () => {
	it('recheck 196: is offered, submits the saved shared text, and keeps the draft', async () => {
		const fiveOpen = replysetData(1, 5, written(3));
		const shown = viewOf({
			'mail-replyset-part-send': [inbox],
			'mail-replyset-update': [ok(fiveOpen), ok(replysetData(1, 6, written(3)))],
		});
		const { view, mail, named } = shown;
		await view.openSet(1);
		await sendThese(view, [1]);
		await view.retry();
		view.typeReply(2, 'Changed.');
		expect(view.canCancel).toBe(true);
		mail.now = ok(fiveOpen);
		await view.cancelSend();
		expect(named('mail-replyset-update')[0]?.input).toEqual({
			replyset: 1,
			revision: 4,
			createdAt: MADE,
			sharedText: '',
		});
		expect(view.replies[1]?.text).toBe('Changed.');
		expect(view.replies[1]?.changed).toBe(true);
		// Only the person's own Cancel came between, which edited nothing: the draft's Save goes by its revision.
		await view.saveReply(2);
		expect(named('mail-replyset-update')[1]?.input).toMatchObject({
			replyset: 1,
			revision: 5,
			reply: 2,
			text: 'Changed.',
		});
	});
});

describe('V9: a send notice once its replies are settled (F7k re-check 30)', () => {
	it('recheck 198: retires while another reply is still being sent', async () => {
		const shown = viewOf({
			'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1)))],
			'mail-replyset-part-send': [ok({ sent: 1 })],
		});
		const { view, mail } = shown;
		await view.openSet(1);
		await previewIds(view, [1]);
		mail.now = lost;
		await actIds(view, [1]);
		expect(lastOutcome(view)?.kind).toBe('done');
		// Reply 1 sent; reply 2, sent from elsewhere, is being sent.
		mail.now = ok(
			replysetData(
				1,
				5,
				[
					{ reply: 1, state: 'sent', text: 'Yes.' },
					{ reply: 2, state: 'sending', text: 'Yes.' },
					...written(1, 3),
				],
				{ state: 'sending' }
			)
		);
		await view.refresh();
		expect(undated(view.replies[0]?.facts[0])).toBe('Sent');
		expect(view.notice).toBeNull();
		// Reply 2 being sent keeps the set's bounded reads going (F7k re-check 31, finding 200).
	});
});
