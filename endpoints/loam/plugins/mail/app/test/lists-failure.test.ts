/**
 * V1 after a list read fails: a failure that will not pass (a mailbox that is gone) ends that list, so "Show more" is
 * not offered; one worth trying again keeps it (the app's amendment, section 8).
 */

import { describe, expect, it } from 'vitest';
import { Lists } from '../src/lists.js';
import { failed, ok, scripted, statusOf } from './scripted.js';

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

describe('V1: a list read that failed', () => {
	it('offers no more of a list whose read failed for good, and more of one that may be tried again', async () => {
		const answer = { code: 'MAILBOX_NOT_FOUND' };
		const { client } = scripted({
			...base,
			'mail-status': [ok(statusOf([1, 1, 5]))],
			'mail-thread-list': [() => failed(answer.code)],
		});
		const lists = new Lists(client);
		await lists.open({ view: 'mailbox', mailbox: 5, snoozed: false });
		expect(lists.notice).toMatchObject({ text: 'This mailbox is no longer here', offer: 'back' });
		expect(lists.more).toBe(false);
		answer.code = 'PROVIDER_UNAVAILABLE';
		await lists.open({ view: 'mailbox', mailbox: 5, snoozed: false });
		expect(lists.notice?.offer).toBe('retry');
		expect(lists.more).toBe(true);
	});
});
