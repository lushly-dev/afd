/**
 * V9's dated reads, the rule (F7k re-check 40, the owner's decision; the contract at the top of `replyset-sending.ts`):
 * every place a delivery fact is said carries the date of the read it came from, but a reply's "Sent"; a fact stays
 * true to its date across a send event, a failed read and the recovery after it; Check again is always offered; and
 * refreshing is bounded: follow-up reads after V9's own Send, and one catch-up of at most twenty pages per wake.
 */

import type { EventsV1, EventV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { FOLLOW_UP_MS, ReplySetsView } from '../src/replysets.js';
import { Updates } from '../src/updates.js';
import { undated, undatedClaims } from './replyset-dates.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, previewIds } from './replyset-kit.js';
import { type Answer, failed, ok, scripted, settle, statusOf } from './scripted.js';

const three = replysetData(1, 4, written(3));
const oneSent = replysetData(1, 5, [{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)], {
	state: 'partial',
});
const allSent = replysetData(
	1,
	6,
	[1, 2, 3].map((reply) => ({ reply, state: 'sent', text: 'Yes.' }))
);
const lost = failed('MOUNT_TIMEOUT');

/** Set 1 as the list reads it, from `data`'s counts. */
const rowOf = (data: ReturnType<typeof replysetData>) => {
	const { id, revision, state, totalReplies, readyReplies, sentReplies, createdAt, updatedAt } =
		data.replyset;
	return {
		id,
		revision,
		state,
		account: 1,
		story: null,
		totalReplies,
		readyReplies,
		sentReplies,
		createdAt,
		updatedAt,
	};
};

/** V9 on a scripted client, the test's clock and its own follow-up timers. */
function viewOf(answers: Record<string, Answer[]> = {}) {
	const mail: { now: Answer; list: Answer } = {
		now: ok(three),
		list: ok({ replysets: [rowOf(three)], nextCursor: null }),
	};
	const answer = (each: Answer, input: Record<string, unknown>) =>
		typeof each === 'function' ? each(input) : each;
	const script = scripted({
		'mail-replyset-show': [(input) => answer(mail.now, input)],
		'mail-replyset-list': [(input) => answer(mail.list, input)],
		'mail-replyset-part-preview': [
			(input) => ok(partPreview(input.replyset as number, 4, written(1))),
		],
		'mail-status': [ok(statusOf([1, 10]))],
		'mail-story-changes': [ok({ changes: [], nextCursor: 'c1' })],
		...answers,
	});
	const clock = { now: new Date(2026, 11, 6, 10, 0).getTime() };
	const timers: Array<{ ms: number; run: () => void }> = [];
	const view = new ReplySetsView(
		script.client,
		() => {},
		() => clock.now,
		(ms, run) => {
			timers.push({ ms, run });
		}
	);
	return { ...script, view, mail, clock, timers };
}

/** `at` as V9 says a time today. */
const clockAt = (at: number) =>
	new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

/** M45's update loop on V9, wired as `elements.ts` wires it, on `events`. */
function loop(shown: ReturnType<typeof viewOf>, events: EventsV1) {
	const { view } = shown;
	const updates = new Updates({
		client: shown.client,
		events,
		environment: { every: () => () => {}, visible: () => true },
		refresh: () => view.refresh(),
		answered: (notifications) => view.answered(notifications),
		wakes: () => true,
	});
	return updates;
}

describe('V9: every delivery fact carries its read’s date (F7k re-check 40, the rule)', () => {
	it('each reply’s state but "Sent", the count, the outcome and each list row, in every state of a set', async () => {
		for (const data of [three, oneSent, allSent]) {
			const { view, mail, clock } = viewOf();
			mail.now = ok(data);
			mail.list = ok({ replysets: [rowOf(data)], nextCursor: null });
			const readAt = clock.now;
			await view.openSet(1);
			clock.now += 5 * 60_000;
			const state = data.replyset.state;
			expect(undatedClaims(view), state).toEqual([]);
			for (const reply of view.replies) {
				const fact = reply.facts[0] ?? '';
				if (fact !== 'Sent') expect(fact, state).toContain(`· read started at ${clockAt(readAt)}`);
			}
			expect(view.about[0], state).toContain(`sent · read started at ${clockAt(readAt)}`);
			expect(view.outcome, state).toContain(`· read started at ${clockAt(readAt)}`);
			const listedAt = clock.now;
			await view.openList();
			expect(undatedClaims(view), state).toEqual([]);
			expect(view.rows[0]?.about, state).toContain(`sent · read started at ${clockAt(listedAt)}`);
		}
	});

	it('a read from another day is dated with its day', async () => {
		const { view, clock } = viewOf();
		await view.openSet(1);
		clock.now += 24 * 60 * 60_000;
		expect(view.replies[0]?.facts[0]).toMatch(/^Not sent · read started at .*2026, /);
		expect(view.about[0]).toMatch(/sent · read started at .*2026, /);
	});

	it('a send event, a failed read, then recovery: the old fact stays true to its date, and Check again is offered', async () => {
		const shown = viewOf();
		const { view, mail, clock } = shown;
		const readAt = clock.now;
		await view.openSet(1);
		let read = 0;
		const pages: EventV1[][] = [];
		const events: EventsV1 = {
			async list(options = {}) {
				read++;
				if (options.since === undefined) return { events: [], cursor: 'c0', hasMore: false };
				const page = pages.shift() ?? [];
				return { events: page, cursor: `c${read}`, hasMore: false };
			},
		};
		const updates = loop(shown, events);
		await updates.start();
		// Mail reports a send; the read it brings fails.
		clock.now += 60_000;
		const failedAt = clock.now;
		mail.now = lost;
		pages.push([
			{
				id: 'ev_1',
				kind: 'mount-mutated',
				command: 'mail-replyset-part-send',
			} as unknown as EventV1,
		]);
		await updates.eventsChanged();
		await settle();
		expect(view.replies[0]?.facts[0]).toBe(`Not sent · read started at ${clockAt(readAt)}`);
		expect(view.outcome).toContain(`Couldn’t refresh at ${clockAt(failedAt)}`);
		expect(undatedClaims(view)).toEqual([]);
		expect(view.canRecheck).toBe(true);
		// Mail recovers: focus reads the set again, and what it shows is dated by that read.
		clock.now += 60_000;
		const recoveredAt = clock.now;
		mail.now = ok(oneSent);
		await updates.wake();
		await settle();
		expect(view.replies[0]?.facts[0]).toBe('Sent');
		expect(view.replies[1]?.facts[0]).toBe(`Not sent · read started at ${clockAt(recoveredAt)}`);
		expect(view.outcome).not.toMatch(/Couldn’t refresh/);
		expect(undatedClaims(view)).toEqual([]);
		expect(view.canRecheck).toBe(true);
	});

	it('Check again is offered on the set and on the list, whatever the reads did', async () => {
		const { view, mail } = viewOf();
		await view.openSet(1);
		expect(view.canRecheck).toBe(true);
		mail.now = lost;
		for (let turn = 0; turn < 5; turn++) await view.recheck();
		expect(view.canRecheck).toBe(true);
		await view.openList();
		expect(view.canRecheck).toBe(true);
		mail.list = lost;
		for (let turn = 0; turn < 5; turn++) await view.recheck();
		expect(view.canRecheck).toBe(true);
		expect(undated(view.outcome)).toMatch(/Couldn’t refresh$/);
	});
});

describe('V9: refreshing is bounded (F7k re-check 40, the rule)', () => {
	it('after its own Send, the set is read again at the follow-up times, and at no others', async () => {
		const shown = viewOf({ 'mail-replyset-part-send': [ok({ sent: 1 })] });
		const { view, mail, named, timers } = shown;
		await view.openSet(1);
		await previewIds(view, [1]);
		mail.now = ok(oneSent);
		await actIds(view, [1]);
		expect(timers.map((timer) => timer.ms)).toEqual(FOLLOW_UP_MS);
		const reads = named('mail-replyset-show').length;
		for (const timer of timers) timer.run();
		await settle();
		expect(named('mail-replyset-show')).toHaveLength(reads + FOLLOW_UP_MS.length);
		expect(view.replies[0]?.facts[0]).toBe('Sent');
	});

	it('a catch-up stops on a cursor that does not move, or one it visited, and reads the view once', async () => {
		for (const cursors of [
			['c1', 'c1', 'c1'],
			['c1', 'c2', 'c1'],
		]) {
			const shown = viewOf();
			const { view, named } = shown;
			await view.openSet(1);
			let pages = 0;
			const event = { id: 'ev', kind: 'mount-mutated', command: 'mail-thread-archive' };
			const events: EventsV1 = {
				async list(options = {}) {
					if (options.since === undefined) return { events: [], cursor: 'c0', hasMore: false };
					const cursor = cursors[pages++] ?? 'c9';
					const full = Array.from({ length: 200 }, () => event as unknown as EventV1);
					return { events: full, cursor, hasMore: true };
				},
			};
			const updates = loop(shown, events);
			await updates.start();
			const reads = named('mail-replyset-show').length;
			await updates.eventsChanged();
			await settle();
			const what = cursors.join(' ');
			expect(pages, what).toBe(cursors[1] === 'c1' ? 2 : 3);
			expect(named('mail-replyset-show').length - reads, what).toBe(1);
			expect(view.canRecheck, what).toBe(true);
		}
	});

	it('a catch-up reads at most twenty pages, and the rest on the next tick', async () => {
		const shown = viewOf();
		await shown.view.openSet(1);
		let pages = 0;
		const event = { id: 'ev', kind: 'mount-mutated', command: 'mail-thread-archive' };
		const events: EventsV1 = {
			async list(options = {}) {
				if (options.since === undefined) return { events: [], cursor: 'c0', hasMore: false };
				pages++;
				const full = Array.from({ length: 200 }, () => event as unknown as EventV1);
				return { events: full, cursor: `c${pages}`, hasMore: pages < 25 };
			},
		};
		const updates = loop(shown, events);
		await updates.start();
		await updates.eventsChanged();
		await settle();
		expect(pages).toBe(20);
		await updates.tick();
		await settle();
		expect(pages).toBe(25);
	});
});
