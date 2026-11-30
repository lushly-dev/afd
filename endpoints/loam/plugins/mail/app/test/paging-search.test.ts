/**
 * V3's paging with reads that overlap: a new search or a refresh (Retry) takes over from any read in flight, whose
 * pages are then dropped; the latest reader alone releases `loading`; "Show more" does nothing while another read
 * runs; and a read stops when a page adds nothing. Several of these hung or failed before those rules (a refresh
 * that looped on `next()`).
 */

import { describe, expect, it } from 'vitest';
import { Search } from '../src/search.js';
import { deferred, ok, settle } from './scripted.js';

const TIMEOUT = { timeout: 2000 };

/** A page of `mail-search` hits numbered from `from`, for the query `query`. */
const hits = (query: string, from: number, count: number, nextCursor: string | null) =>
	ok({
		hits: Array.from({ length: count }, (_, index) => ({
			message: from + index,
			thread: from + index,
			content: { trust: 'content', subject: `${query} ${from + index}`, snippet: '', sender: 'x' },
		})),
		nextCursor,
	});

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

/** A search showing 100 hits for "x" (two pages), with more to read. */
async function searchShowing100() {
	const held = deferred();
	const search = new Search(held.client);
	const ran = search.run('x');
	answerOne(held.waiting, 'mail-search', hits('x', 0, 50, 'c50'));
	await ran;
	const more = search.next();
	answerOne(held.waiting, 'mail-search', hits('x', 50, 50, 'c100'));
	await more;
	expect(search.hits).toHaveLength(100);
	return { ...held, search };
}

describe('V3: search reads that overlap', () => {
	it(
		'a new search while a refresh pages takes over, and the refresh stops: nothing loops',
		TIMEOUT,
		async () => {
			const { search, waiting } = await searchShowing100();
			const refreshed = search.refresh();
			await settle();
			const ran = search.run('y');
			await settle();
			// The refresh's page answers after the new search began: it is dropped, and the refresh asks for no more.
			const stale = waiting('mail-search').find((call) => call.input.query === 'x');
			stale?.answer(hits('x', 0, 50, 'c50'));
			await settle();
			expect(waiting('mail-search').filter((call) => call.input.query === 'x')).toEqual([]);
			expect(search.loading).toBe(true);
			answerOne(waiting, 'mail-search', hits('y', 500, 3, null));
			await Promise.all([refreshed, ran]);
			expect(search.hits.map((hit) => hit.subject)).toEqual(['y 500', 'y 501', 'y 502']);
			expect(search.loading).toBe(false);
			expect(search.more).toBe(false);
		}
	);

	it(
		'a refresh reads to as many hits as were shown, and keeps them shown until it ends',
		TIMEOUT,
		async () => {
			const { search, waiting } = await searchShowing100();
			const refreshed = search.refresh();
			expect(answerOne(waiting, 'mail-search', hits('x', 0, 50, 'c50'))).toEqual({
				query: 'x',
				limit: 50,
			});
			await settle();
			expect(search.hits).toHaveLength(100);
			expect(search.hits[0]?.subject).toBe('x 0');
			expect(answerOne(waiting, 'mail-search', hits('x', 50, 49, 'c99'))).toMatchObject({
				cursor: 'c50',
			});
			await settle();
			// A page short of the count, with a cursor: one more page, and then done at 100.
			answerOne(waiting, 'mail-search', hits('x', 99, 1, 'c100'));
			await refreshed;
			expect(search.hits).toHaveLength(100);
			expect(search.loading).toBe(false);
			expect(search.more).toBe(true);
		}
	);

	it(
		'"Show more" during a refresh does nothing, and the refresh still releases loading',
		TIMEOUT,
		async () => {
			const { search, waiting } = await searchShowing100();
			const refreshed = search.refresh();
			await search.next();
			expect(waiting('mail-search')).toHaveLength(1);
			answerOne(waiting, 'mail-search', hits('x', 0, 50, 'c50'));
			await settle();
			answerOne(waiting, 'mail-search', hits('x', 50, 50, 'c100'));
			await refreshed;
			expect(search.hits).toHaveLength(100);
			expect(search.loading).toBe(false);
			// "Show more" works again once the refresh is done.
			const again = search.next();
			answerOne(waiting, 'mail-search', hits('x', 100, 5, null));
			await again;
			expect(search.hits).toHaveLength(105);
		}
	);

	it(
		'a refresh while "Show more" is in flight takes over: the page is dropped, nothing is shown twice',
		TIMEOUT,
		async () => {
			const { search, waiting } = await searchShowing100();
			const more = search.next();
			const refreshed = search.refresh();
			const [page, first] = waiting('mail-search');
			first?.answer(hits('x', 0, 50, 'c50'));
			await settle();
			page?.answer(hits('x', 100, 50, 'c150'));
			await settle();
			answerOne(waiting, 'mail-search', hits('x', 50, 50, 'c100'));
			await Promise.all([more, refreshed]);
			expect(search.hits.map((hit) => hit.subject)).toEqual(
				Array.from({ length: 100 }, (_, index) => `x ${index}`)
			);
			expect(search.loading).toBe(false);
		}
	);

	it(
		'Retry pressed twice: the second read wins, and loading is released once both end',
		TIMEOUT,
		async () => {
			const { search, waiting } = await searchShowing100();
			const first = search.refresh();
			const second = search.refresh();
			const [older, newer] = waiting('mail-search');
			newer?.answer(hits('x', 0, 50, 'c50'));
			await settle();
			older?.answer(hits('x', 900, 50, 'old'));
			await settle();
			answerOne(waiting, 'mail-search', hits('x', 50, 50, 'c100'));
			await Promise.all([first, second]);
			expect(search.hits[0]?.subject).toBe('x 0');
			expect(search.hits).toHaveLength(100);
			expect(search.loading).toBe(false);
		}
	);

	it(
		'Retry pressed twice, the earlier answering first: it stops, and the later one reads on',
		TIMEOUT,
		async () => {
			const { search, waiting } = await searchShowing100();
			const first = search.refresh();
			const second = search.refresh();
			const [older, newer] = waiting('mail-search');
			older?.answer(hits('x', 900, 50, 'old'));
			await settle();
			// The earlier refresh asks for nothing more: only the later one's page waits.
			expect(waiting('mail-search')).toEqual([newer]);
			newer?.answer(hits('x', 0, 50, 'c50'));
			await settle();
			answerOne(waiting, 'mail-search', hits('x', 50, 50, 'c100'));
			await Promise.all([first, second]);
			expect(search.hits[0]?.subject).toBe('x 0');
			expect(search.hits).toHaveLength(100);
			expect(search.loading).toBe(false);
		}
	);

	it(
		'a search whose page answers before an earlier one keeps loading until its own read ends',
		TIMEOUT,
		async () => {
			const held = deferred();
			const search = new Search(held.client);
			const a = search.run('a');
			const b = search.run('b');
			const [first, second] = held.waiting('mail-search');
			first?.answer(hits('a', 0, 1, null));
			await settle();
			expect(search.loading).toBe(true);
			expect(search.hits).toEqual([]);
			second?.answer(hits('b', 0, 1, null));
			await Promise.all([a, b]);
			expect(search.hits.map((hit) => hit.subject)).toEqual(['b 0']);
			expect(search.loading).toBe(false);
		}
	);

	it('a refresh stops at a page that adds nothing, even with a cursor', TIMEOUT, async () => {
		const { search, waiting } = await searchShowing100();
		const refreshed = search.refresh();
		answerOne(waiting, 'mail-search', hits('x', 0, 40, 'c40'));
		await settle();
		answerOne(waiting, 'mail-search', hits('x', 40, 0, 'c40'));
		await refreshed;
		expect(search.hits).toHaveLength(40);
		expect(search.more).toBe(false);
		expect(search.loading).toBe(false);
	});
});
