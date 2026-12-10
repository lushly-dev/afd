/**
 * V9's delivery model, wired further (F7k re-check 31, step F7k, #4308): findings 200 to 207, each named `recheck N:`
 * so one `-t` pattern selects it. They keep the contract at the top of `replyset-sending.ts`. 200 to 202 and 206 run
 * through M45's real update loop (`Updates`, as `elements.ts` wires it). Finding 199's tests went with the kernel
 * change they read (F7k re-check 40).
 *
 * Re-check 40 (the owner's dated reads) replaced the fences, marks, sticky sent and budgets these tests were written
 * against: each test kept keeps its `recheck N:` name and checks its harm under the contract at the top of
 * `replyset-sending.ts`, and `replysets-dated.test.ts` checks the rule itself.
 */

import { readFileSync } from 'node:fs';
import type { CommandResult, EventsV1, EventV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { CANCELLED_TEXT } from '../src/replyset-notices.js';
import { ReplySetsView } from '../src/replysets.js';
import { Updates } from '../src/updates.js';
import { undated } from './replyset-dates.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, choosableIds, previewIds } from './replyset-kit.js';
import { type Answer, failed, listReads, ok, scripted, statusOf } from './scripted.js';

const three = replysetData(1, 4, written(3));
const inbox = (notification: string) =>
	failed('CONFIRMATION_PENDING', 'waits', { details: { notification } });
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
const listOf = (rows: unknown[]) => ok({ replysets: rows, nextCursor: null });

/** Mail as the test has it: each read of the set and the list answer with these. */
interface Mail {
	now: Answer;
	list: CommandResult<unknown>;
}

/** V9 on a scripted client and the test's clock, nothing opened yet. */
function viewOf(answers: Record<string, Answer[]> = {}) {
	const mail: Mail = { now: ok(three), list: listOf([row(1)]) };
	const script = scripted({
		'mail-replyset-show': [
			(input) => (typeof mail.now === 'function' ? mail.now(input) : mail.now),
		],
		'mail-replyset-list': [() => mail.list],
		'mail-replyset-part-preview': [
			(input) => ok(partPreview(input.replyset as number, 4, written(1))),
		],
		'mail-status': [ok(statusOf([1, 10]))],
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

/** A promise the test settles by hand. */
function gate<T = void>() {
	let open: (value: T) => void = () => {};
	const promise = new Promise<T>((resolve) => {
		open = resolve;
	});
	return { promise, open };
}
/** Lets every promise already settled run on. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

type Page = EventV1[] | { code: string } | Promise<EventV1[]>;

/**
 * A page with more after it, full as Loam fills one (200 events), the rest no signal: a page with more to read that is
 * not full is a gap (F7k re-check 39, finding 258).
 */
const full = (page: EventV1[]): EventV1[] => [
	...page,
	...Array.from({ length: Math.max(0, 200 - page.length) }, () => mutated('mail-thread-archive')),
];

/**
 * M45's update loop on V9, wired as `elements.ts` wires it. Loam's events are pages the test queues: a page, an error
 * the read throws, or a page held until the test gives it; `head` is what a read of the stream's head returns, after
 * `headHeld` if given, as a connection or a reconnect reads it.
 */
function loop(shown: ReturnType<typeof viewOf>) {
	const { view, clock } = shown;
	const pages: Page[] = [];
	const at: { head: EventV1[]; headHeld: Promise<void> | null } = { head: [], headHeld: null };
	let read = 0;
	const api: EventsV1 = {
		async list(options = {}) {
			if (options.since === undefined) {
				if (at.headHeld) await at.headHeld;
				const events = at.head;
				at.head = [];
				return { events, cursor: `c${read}`, hasMore: false };
			}
			const next = pages.shift();
			if (!next) return { events: [], cursor: options.since, hasMore: false };
			const page = await next;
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
	return {
		at,
		/** The element connects: the loop starts, reading the head. */
		start: () => updates.start(),
		stop: () => updates.stop(),
		/** Queues `queued`, then Loam's wakeup. */
		events: (...queued: Page[]) => {
			pages.push(...queued);
			return updates.eventsChanged();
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

/** `replies` previewed and sent through the kit path. */
async function sendThese(view: ReplySetsView, replies: number[]): Promise<void> {
	await previewIds(view, replies);
	await actIds(view, replies);
}

const VIEWS = readFileSync(new URL('../src/views-replysets.ts', import.meta.url), 'utf8');

describe('V9: an empty list after a set (F7k re-check 31)', () => {
	it('recheck 202: a successful empty list read lets the set go, and the loop stops', async () => {
		const shown = viewOf();
		const { view, mail, named } = shown;
		await view.openSet(1);
		// The last account's sets are removed: the list reads empty.
		mail.list = listOf([]);
		await view.openList();
		const m45 = loop(shown);
		await m45.start();
		await m45.events([answeredEvent('n9')]);
		const reads = listReads(named).length;
		for (let turn = 0; turn < 8; turn++) await m45.tick();
		expect(listReads(named)).toHaveLength(reads);
	});
});

describe('V9: Cancel on one set while another opens (F7k re-check 31)', () => {
	it('recheck 203: the cancellation is never said beside another set’s live question', async () => {
		const reread = gate<CommandResult<unknown>>();
		let holding = false;
		const shown = viewOf({
			'mail-replyset-part-send': [inbox('n1'), inbox('n2')],
			'mail-replyset-update': [ok(replysetData(1, 5, written(3)))],
		});
		const { view, mail } = shown;
		mail.now = (input) => {
			const id = input.replyset as number;
			if (id === 1 && holding) return reread.promise as unknown as CommandResult<unknown>;
			return ok(replysetData(id, 4, written(3)));
		};
		await view.openSet(2);
		await sendThese(view, [1]);
		await view.retry();
		await view.openSet(1);
		await sendThese(view, [1]);
		await view.retry();
		expect(view.canCancel).toBe(true);
		holding = true;
		const cancelling = view.cancelSend();
		await settle();
		// Set 2 opens while set 1's read after its Cancel is pending.
		const opening = view.openSet(2);
		reread.open(ok(replysetData(1, 5, written(3))));
		await Promise.all([cancelling, opening]);
		expect(view.set?.id).toBe(2);
		expect(undated(view.outcome)).not.toContain(CANCELLED_TEXT);
		expect(view.canCancel).toBe(true);
		await view.refresh();
		expect(undated(view.outcome)).not.toContain(CANCELLED_TEXT);
	});
});

describe('V9: a set whose every read failed (F7k re-check 31)', () => {
	it('recheck 204: Check again is offered and shown though the set never loaded', async () => {
		const shown = viewOf();
		const { view, mail } = shown;
		await view.openList();
		mail.now = failed('STORE_FAILED');
		await view.openSet(1);
		const m45 = loop(shown);
		await m45.start();
		for (let turn = 0; turn < 4; turn++) await m45.tick();
		expect(view.set).toBeNull();
		expect(view.canRecheck).toBe(true);
		// The template shows Check again for a set not loaded, outside the loaded set's parts.
		expect(VIEWS).toMatch(
			/\(x\) => x\.replysetCanRecheck && x\.replysetTitle === 'Reply set',\s*html<MailReply>`[\s\S]*?class="recheck-replies"[\s\S]*?Check again/
		);
	});
});

describe('V9: the reply checkbox (F7k re-check 31)', () => {
	it('recheck 205: is disabled whenever the view would refuse the choice', async () => {
		const shown = viewOf();
		const { view, mail } = shown;
		await view.openSet(1);
		expect(view.replies[0]?.choosable).toBe(true);
		// The newest read shows reply 1 sending: it cannot be chosen (the contract, 7).
		mail.now = ok(
			replysetData(1, 5, [{ reply: 1, state: 'sending', text: 'Yes.' }, ...written(2, 2)])
		);
		await view.refresh();
		expect(view.notice).toBeNull();
		expect(view.replies[0]?.choosable).toBe(false);
		expect(choosableIds(view)).toEqual([2, 3]);
		expect(view.batch?.items[0]?.choosable).toBe(false);
		expect(VIEWS).toContain('<loam-batch-review');
		expect(VIEWS).toContain(':batch="${(x) => x.replysetBatch}"');
	});
});

describe('V9: writing kept apart on a fenced reply (F7k re-check 31)', () => {
	it('recheck 207: is labelled from the newest read, its text and Discard kept', async () => {
		const shown = viewOf();
		const { view, mail } = shown;
		await view.openSet(1);
		view.typeReply(1, 'Draft.');
		mail.now = oneSent;
		await view.refresh();
		expect(view.unsent[0]?.label).toMatch(/Mail sent its saved version/);
		await view.refresh();
		expect(view.unsent[0]?.label).toMatch(/Mail sent its saved version/);
	});
});
