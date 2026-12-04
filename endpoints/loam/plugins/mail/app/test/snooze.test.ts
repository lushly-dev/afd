/**
 * V2's snooze (the app's amendment, section 4; job 8; step F7i): `mail-thread-snooze { thread, until }` until 8 in the
 * morning of the day the person picks, within the engine's year and refused before any call outside it; ending a
 * snooze sends no time; and an answer for a thread no longer shown is dropped.
 */

import { describe, expect, it } from 'vitest';
import { Lists } from '../src/lists.js';
import { BACK_AT_HOUR, Snoozing, untilOf } from '../src/snooze.js';
import { held } from './draft-fixtures.js';
import { failed, listed, ok, scripted, settle, statusOf } from './scripted.js';

const NOW = new Date(2026, 11, 4, 12, 0, 0, 0).getTime();
const clock = () => NOW;

describe('V2: snooze', () => {
	it('a picked day is 8 in the morning that day, and only days within the next year are taken', () => {
		expect(untilOf('2026-12-05', NOW)).toBe(new Date(2026, 11, 5, BACK_AT_HOUR).getTime());
		for (const [day, words] of [
			['2026-12-04', 'Pick a day after today'],
			['2028-01-01', 'Pick a day within the next year'],
			['2026-02-30', 'Pick the day it comes back'],
			['', 'Pick the day it comes back'],
		]) {
			const refused = untilOf(day as string, NOW);
			expect(typeof refused === 'number' ? refused : refused.text, day).toBe(words);
		}
		const view = new Snoozing(scripted({}).client, () => {}, clock);
		expect(view.range).toEqual({ min: '2026-12-05', max: '2027-12-04' });
	});

	it('snoozes the thread shown until the day picked, and ending it sends no time', async () => {
		const until = new Date(2026, 11, 7, BACK_AT_HOUR).getTime();
		const { client, named } = scripted({
			'mail-thread-snooze': [
				ok({ thread: 3, until, previous: null }),
				ok({ thread: 3, until: null, previous: until }),
			],
		});
		const view = new Snoozing(client, () => {}, clock);
		view.show(3);
		await view.snooze('2026-12-07');
		expect(named('mail-thread-snooze')[0]?.input).toEqual({ thread: 3, until });
		expect(view.snoozed).toBe(true);
		expect(view.note).toMatch(
			/^Snoozed until .+\. It leaves your lists until then, or until someone writes in it$/
		);
		await view.end();
		expect(named('mail-thread-snooze')[1]?.input).toEqual({ thread: 3 });
		expect(view.snoozed).toBe(false);
		expect(view.note).toBe('Its snooze ended: it is back in your lists');
	});

	it('a day outside the year is refused in words with no call', async () => {
		const { client, calls } = scripted({});
		const view = new Snoozing(client, () => {}, clock);
		view.show(3);
		await view.snooze('2026-12-01');
		expect(calls).toEqual([]);
		expect(view.notice?.text).toBe('Pick a day after today');
	});

	it("a thread gone is said in the person's words", async () => {
		const { client } = scripted({ 'mail-thread-snooze': [failed('THREAD_NOT_FOUND', 'gone')] });
		const view = new Snoozing(client, () => {}, clock);
		view.show(3);
		await view.snooze('2026-12-05');
		expect(view.notice?.text).toBe('This thread is no longer here');
		expect(view.acting).toBe(false);
	});

	it('an answer for a thread no longer shown is dropped', async () => {
		const answer = held();
		const { client } = scripted({ 'mail-thread-snooze': [answer.answer] });
		const view = new Snoozing(client, () => {}, clock);
		view.show(3);
		const snoozing = view.snooze('2026-12-05');
		await settle();
		view.show(4);
		answer.release(ok({ thread: 3, until: NOW + 86_400_000, previous: null }));
		await snoozing;
		expect(view.note).toBe('');
		expect(view.snoozed).toBe(false);
		expect(view.acting).toBe(false);
	});
});

describe('V1: a snoozed thread comes back without new mail (F7i review)', () => {
	const reads = (extra: Record<string, unknown> = {}) =>
		scripted({
			'mail-status': [ok(statusOf([1, 1]))],
			'mail-account-list': [ok({ accounts: [{ account: 1, address: 'me@example.com' }] })],
			'mail-policy-show': [failed('CALL_NOT_GRANTED')],
			'mail-thread-list': [ok({ mailbox: 1, threads: [listed(1, 1, extra)], nextCursor: null })],
		});

	it('a snooze made in the app tells the lists when the thread comes back', async () => {
		const until = new Date(2026, 11, 5, BACK_AT_HOUR).getTime();
		const told: number[] = [];
		const { client } = scripted({
			'mail-thread-snooze': [ok({ thread: 3, until, previous: null })],
		});
		const view = new Snoozing(
			client,
			() => {},
			clock,
			(back) => told.push(back)
		);
		view.show(3);
		await view.snooze('2026-12-05');
		expect(told).toEqual([until]);
	});

	it('the open list is read again once a snoozed thread comes back, and not before', async () => {
		const { client, named } = reads();
		const lists = new Lists(client);
		await lists.open({ view: 'inbox' });
		const later = Date.now() + 60_000;
		lists.noteReturn(later);
		expect(lists.due(later - 1)).toBe(false);
		expect(lists.due(later)).toBe(true);
		const back = Date.now() - 1;
		lists.noteReturn(back);
		expect(lists.due(Date.now())).toBe(true);
		const before = named('mail-thread-list').length;
		await lists.refresh();
		expect(named('mail-thread-list').length).toBe(before + 1);
		expect(lists.due(Date.now())).toBe(false);
		expect(lists.due(later)).toBe(true);
	});

	it('a snoozed list teaches the lists when its threads come back', async () => {
		const until = Date.now() + 120_000;
		const { client } = reads({ snoozedUntil: until });
		const lists = new Lists(client);
		await lists.open({ view: 'mailbox', mailbox: 1, snoozed: true });
		expect(lists.due(until - 1)).toBe(false);
		expect(lists.due(until)).toBe(true);
	});
});

describe('V1: snooze returns from every page, kept past a failed read (F7i second review)', () => {
	const base = {
		'mail-status': [ok(statusOf([1, 1]))],
		'mail-account-list': [ok({ accounts: [{ account: 1, address: 'me@example.com' }] })],
		'mail-policy-show': [failed('CALL_NOT_GRANTED')],
	};

	it("a snoozed list's later page teaches the lists when its threads come back", async () => {
		const until = Date.now() + 300_000;
		const { client } = scripted({
			...base,
			'mail-thread-list': [
				ok({ mailbox: 1, threads: [listed(1, 1)], nextCursor: 'c2' }),
				ok({ mailbox: 1, threads: [listed(2, 1, { snoozedUntil: until })], nextCursor: null }),
			],
		});
		const lists = new Lists(client);
		await lists.open({ view: 'mailbox', mailbox: 1, snoozed: true });
		expect(lists.due(until)).toBe(false);
		await lists.next();
		expect(lists.rows).toHaveLength(2);
		expect(lists.due(until)).toBe(true);
	});

	it('a refresh whose list read fails keeps a known return due', async () => {
		const { client } = scripted({
			...base,
			'mail-thread-list': [
				ok({ mailbox: 1, threads: [listed(1, 1)], nextCursor: null }),
				failed('MOUNT_UNREACHABLE', 'gone'),
			],
		});
		const lists = new Lists(client);
		await lists.open({ view: 'inbox' });
		const back = Date.now() - 1;
		lists.noteReturn(back);
		await lists.refresh();
		expect(lists.notice).not.toBeNull();
		expect(lists.due(Date.now())).toBe(true);
	});
});
