/**
 * Background `Changes.refresh()` must not hold the busy guard and swallow a person's Approve/Dismiss click, and an
 * in-flight refresh (including a `confirmation-get` -> `#answered()` reread) that resolves after a user action starts
 * or finishes must drop its stale read.
 */

import { describe, expect, it } from 'vitest';
import { Changes } from '../src/changes.js';
import { answer, op, proposal } from './operations.js';
import { deferred, failed, ok, settle } from './scripted.js';

describe('background Changes.refresh does not swallow user actions', () => {
	it('allows Approve while a background refresh is in flight and discards the stale refresh read', async () => {
		const held = deferred();
		const changes = new Changes(held.client);

		// Put proposal 50 into `waiting`.
		const offered = changes.offer(50);
		await settle();
		answer(held, 'mail-operation-show', proposal(50, 'd1'));
		await offered;
		expect(changes.waiting.map((each) => each.operation)).toEqual([50]);

		// Start a background refresh (e.g., from an update event) that stalls on `mail-operation-show`.
		const refreshing = changes.refresh();
		await settle();
		const staleShow = held.waiting('mail-operation-show')[0];
		expect(staleShow).toBeDefined();
		expect(changes.busy).toBe(false);

		// Person clicks Approve while the background refresh is still in flight — must NOT be swallowed.
		const approving = changes.approve(50);
		await settle();
		const approveShow = held.waiting('mail-operation-show')[1];
		expect(approveShow).toBeDefined();

		// Stale refresh resolves first with a different state — must be ignored because Approve started.
		staleShow?.answer(ok(op(50, 'expired')));
		await refreshing;
		expect(changes.waiting.map((each) => each.operation)).toEqual([50]);

		// Approve proceeds cleanly to `mail-operation-approve` and settles once.
		approveShow?.answer(proposal(50, 'd1'));
		await settle();
		answer(held, 'mail-operation-approve', ok(op(50, 'done')));
		await approving;

		expect(changes.waiting).toEqual([]);
		expect(changes.last).toEqual([50]);
		expect(changes.outcomes.map((each) => each.text)).toEqual(['Approved: Archived 2 messages']);
	});

	it('discards a stale refresh read that resolves after a user action already completed and cleared busy', async () => {
		const held = deferred();
		const changes = new Changes(held.client);

		const offered = changes.offer(50);
		await settle();
		answer(held, 'mail-operation-show', proposal(50, 'd1'));
		await offered;

		const refreshing = changes.refresh();
		await settle();
		const staleShow = held.waiting('mail-operation-show')[0];
		expect(staleShow).toBeDefined();

		// Person starts Approve and declines it, completing the action so `busy` returns to `false`.
		const approving = changes.approve(50);
		await settle();
		held.waiting('mail-operation-show')[1]?.answer(proposal(50, 'd1'));
		await settle();
		answer(held, 'mail-operation-approve', failed('CONFIRMATION_DECLINED', 'declined'));
		await approving;
		expect(changes.busy).toBe(false);
		expect(changes.waiting[0]?.note).toBe('Not approved');

		// Now the earlier stale refresh resolves while `busy` is `false`; `#action` must still discard it.
		staleShow?.answer(ok(op(50, 'expired')));
		await refreshing;
		expect(changes.waiting.map((each) => each.operation)).toEqual([50]);
		expect(changes.waiting[0]?.note).toBe('Not approved');
	});

	it('guards #answered() reread inside #refreshOnce() against a concurrent Approve', async () => {
		const held = deferred();
		const changes = new Changes(held.client);

		// Put proposal 50 into `waiting` with an inbox confirmation notification.
		const offered = changes.offer(50);
		await settle();
		answer(held, 'mail-operation-show', proposal(50, 'd1'));
		await offered;
		const firstApprove = changes.approve(50);
		await settle();
		answer(held, 'mail-operation-show', proposal(50, 'd1'));
		await settle();
		answer(
			held,
			'mail-operation-approve',
			failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n_1' } })
		);
		await firstApprove;

		// Background refresh gets a confirmed `PREVIEW_CHANGED`, entering `#answered()`'s reread `#show`.
		const refreshing = changes.refresh();
		await settle();
		answer(
			held,
			'confirmation-get',
			ok({ state: 'confirmed', result: failed('PREVIEW_CHANGED', 'changed') })
		);
		await settle();
		const staleReread = held.waiting('mail-operation-show')[0];
		expect(staleReread).toBeDefined();

		// Person starts a fresh Approve while `#answered()`'s reread is still in flight.
		const secondApprove = changes.approve(50);
		await settle();
		const liveShow = held.waiting('mail-operation-show')[1];
		expect(liveShow).toBeDefined();
		expect(changes.waiting[0]?.asking).toBe(true);

		// Stale reread resolves (with a changed digest) — must NOT clear `asking` or overwrite the active Approve.
		staleReread?.answer(proposal(50, 'd_stale'));
		await refreshing;
		expect(changes.waiting[0]?.asking).toBe(true);
		expect(changes.waiting[0]?.note).toBe('Reading what it would do');

		// Live Approve finishes cleanly.
		liveShow?.answer(proposal(50, 'd2'));
		await settle();
		answer(held, 'mail-operation-approve', ok(op(50, 'done')));
		await secondApprove;
		expect(changes.waiting).toEqual([]);
		expect(changes.last).toEqual([50]);
	});
});
