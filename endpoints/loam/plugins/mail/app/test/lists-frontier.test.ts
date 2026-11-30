/**
 * V1's merged inbox reads the next page only of the account whose oldest thread read holds the list back, when more
 * than one account has more to read (the app's amendment, section 4; the frontier of `Lists.#readMore`).
 */

import { describe, expect, it } from 'vitest';
import { Lists } from '../src/lists.js';
import { listed, ok, scripted, statusOf } from './scripted.js';

const base = {
	'mail-account-list': [
		ok({
			accounts: [
				{ account: 1, address: 'me@example.com' },
				{ account: 2, address: 'work@example.org' },
			],
		}),
	],
	'mail-policy-show': [
		ok({ policy: { askAbove: 200, changePerCall: 500, trashPerCall: 50, trashPerDay: 200 } }),
	],
};

describe('V1: the next page of a merged inbox', () => {
	it('reads the next page only of the account that holds the merged list back, when both have more', async () => {
		const { client, named } = scripted({
			...base,
			'mail-status': [ok(statusOf([1, 1], [2, 20]))],
			'mail-thread-list': [
				(input) => {
					if (input.mailbox === 1)
						return input.cursor === 'a2'
							? ok({ mailbox: 1, threads: [listed(3, 300)], nextCursor: null })
							: ok({ mailbox: 1, threads: [listed(1, 900), listed(2, 600)], nextCursor: 'a2' });
					return input.cursor === 'b2'
						? ok({ mailbox: 20, threads: [listed(23, 100)], nextCursor: null })
						: ok({ mailbox: 20, threads: [listed(21, 800), listed(22, 400)], nextCursor: 'b2' });
				},
			],
		});
		const lists = new Lists(client);
		await lists.open({ view: 'inbox' });
		// Account 1's oldest read is 600 and account 2's 400: 600 is the frontier, so 22 (400) waits.
		expect(lists.rows.map((row) => row.thread)).toEqual([1, 21, 2]);
		await lists.next();
		// Only account 1's next page can come before what is held back; account 2's would only add to it.
		expect(
			named('mail-thread-list')
				.slice(2)
				.map((call) => call.input)
		).toEqual([{ mailbox: 1, limit: 50, cursor: 'a2' }]);
		expect(lists.rows.map((row) => row.thread)).toEqual([1, 21, 2, 22]);
		await lists.next();
		expect(named('mail-thread-list').at(-1)?.input).toEqual({
			mailbox: 20,
			limit: 50,
			cursor: 'b2',
		});
		expect(lists.rows.map((row) => row.thread)).toEqual([1, 21, 2, 22, 3, 23]);
		expect(lists.more).toBe(false);
	});
});
