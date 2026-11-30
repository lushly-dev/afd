/**
 * V1's paging with reads that overlap: opening the route again (Retry) or a refresh takes over from a "Show more" in
 * flight, whose page is then dropped; the latest reader alone releases `loading`; "Show more" does nothing while
 * another read runs; and a read stops when a page adds nothing. Several of these failed before those rules (a
 * refresh that never released `loading`).
 */

import { describe, expect, it } from 'vitest';
import { Lists } from '../src/lists.js';
import { deferred, listed, ok, settle, statusOf } from './scripted.js';

const TIMEOUT = { timeout: 2000 };

/** Answers the one waiting call of `name` (the test fails if there is not exactly one). */
function answerOne(
	waiting: (
		name: string
	) => Array<{ answer(result: unknown): void; input: Record<string, unknown> }>,
	name: string,
	result: unknown
) {
	const open = waiting(name);
	expect(open, `${name} waiting`).toHaveLength(1);
	const call = open[0];
	call?.answer(result);
	return call?.input;
}

describe('V1: list reads that overlap', () => {
	/** An inbox showing its first page of 50, with more to read. */
	async function inboxShowing50() {
		const held = deferred();
		const lists = new Lists(held.client);
		const answerStatus = () => {
			answerOne(held.waiting, 'mail-status', ok(statusOf([1, 1])));
			answerOne(held.waiting, 'mail-account-list', ok({ accounts: [] }));
			answerOne(held.waiting, 'mail-policy-show', ok({ policy: {} }));
		};
		const page = (from: number, count: number, nextCursor: string | null) =>
			ok({
				mailbox: 1,
				threads: Array.from({ length: count }, (_, index) =>
					listed(from + index, 10_000 - from - index)
				),
				nextCursor,
			});
		const opened = lists.open({ view: 'inbox' });
		answerStatus();
		await settle();
		answerOne(held.waiting, 'mail-thread-list', page(0, 50, '50'));
		await opened;
		expect(lists.rows).toHaveLength(50);
		return { ...held, lists, answerStatus, page };
	}

	it(
		'a refresh while "Show more" is in flight takes over, releases loading, and "Show more" works again',
		TIMEOUT,
		async () => {
			const { lists, waiting, answerStatus, page } = await inboxShowing50();
			const more = lists.next();
			const refreshed = lists.refresh();
			answerStatus();
			await settle();
			// Two list reads wait: the page "Show more" asked for, and the refresh's first page.
			const [stale, fresh] = waiting('mail-thread-list');
			expect(stale?.input).toEqual({ mailbox: 1, limit: 50, cursor: '50' });
			expect(fresh?.input).toEqual({ mailbox: 1, limit: 50 });
			fresh?.answer(page(0, 50, '50'));
			await settle();
			stale?.answer(page(50, 50, null));
			await Promise.all([more, refreshed]);
			// The page read from the old lists is dropped: no thread is shown twice, and none is lost.
			expect(lists.rows.map((row) => row.thread)).toEqual(
				Array.from({ length: 50 }, (_, index) => index)
			);
			expect(lists.loading).toBe(false);
			expect(lists.more).toBe(true);
			const again = lists.next();
			answerOne(waiting, 'mail-thread-list', page(50, 10, null));
			await again;
			expect(lists.rows).toHaveLength(60);
			expect(lists.loading).toBe(false);
		}
	);

	it('the stale page arriving first is dropped as well', TIMEOUT, async () => {
		const { lists, waiting, answerStatus, page } = await inboxShowing50();
		const more = lists.next();
		const refreshed = lists.refresh();
		answerStatus();
		await settle();
		const [stale, fresh] = waiting('mail-thread-list');
		stale?.answer(page(50, 50, null));
		await settle();
		expect(lists.rows).toHaveLength(50);
		expect(lists.loading).toBe(true);
		fresh?.answer(page(0, 50, '50'));
		await Promise.all([more, refreshed]);
		expect(lists.rows).toHaveLength(50);
		expect(lists.more).toBe(true);
		expect(lists.loading).toBe(false);
	});

	it(
		'"Show more" during a refresh does nothing, and the refresh releases loading',
		TIMEOUT,
		async () => {
			const { lists, waiting, answerStatus, page } = await inboxShowing50();
			const refreshed = lists.refresh();
			await lists.next();
			answerStatus();
			await settle();
			expect(waiting('mail-thread-list')).toHaveLength(1);
			answerOne(waiting, 'mail-thread-list', page(0, 50, '50'));
			await refreshed;
			expect(lists.loading).toBe(false);
			expect(lists.rows).toHaveLength(50);
		}
	);

	it(
		'Retry (opening the route again) while "Show more" is in flight drops its page and releases loading once',
		TIMEOUT,
		async () => {
			const { lists, waiting, answerStatus, page } = await inboxShowing50();
			const more = lists.next();
			const retried = lists.open({ view: 'inbox' });
			expect(lists.rows).toEqual([]);
			answerOne(waiting, 'mail-thread-list', page(50, 50, null));
			await settle();
			expect(lists.rows).toEqual([]);
			expect(lists.loading).toBe(true);
			answerStatus();
			await settle();
			answerOne(waiting, 'mail-thread-list', page(0, 50, '50'));
			await Promise.all([more, retried]);
			expect(lists.rows).toHaveLength(50);
			expect(lists.loading).toBe(false);
		}
	);

	it(
		'a refresh stops at a page that adds nothing, and "Show more" stops at one too',
		TIMEOUT,
		async () => {
			const { lists, waiting, answerStatus, page } = await inboxShowing50();
			const more = lists.next();
			answerOne(waiting, 'mail-thread-list', page(50, 0, '50'));
			await more;
			expect(lists.more).toBe(false);
			const refreshed = lists.refresh();
			answerStatus();
			await settle();
			answerOne(waiting, 'mail-thread-list', page(0, 30, '30'));
			await settle();
			answerOne(waiting, 'mail-thread-list', page(30, 0, '30'));
			await refreshed;
			expect(lists.rows).toHaveLength(30);
			expect(lists.loading).toBe(false);
		}
	);
});
