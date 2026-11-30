/**
 * What waits is read once at a time, and an answer is taken once (the F7c reviews' O6 and N3): overlapping updates
 * coalesce, an update asked meanwhile runs once after, and a proposal that ended is taken once.
 */

import { describe, expect, it } from 'vitest';
import { Changes } from '../src/changes.js';
import { answer, op, proposal } from './operations.js';
import { deferred, failed, ok, settle } from './scripted.js';

describe('what waits, read once', () => {
	it('reads what waits once when updates overlap, and takes an answer once', async () => {
		const held = deferred();
		const changes = new Changes(held.client);
		const offered = changes.offer(50);
		await settle();
		answer(held, 'mail-operation-show', proposal(50, 'd1'));
		await offered;
		const approval = changes.approve(50);
		await settle();
		answer(held, 'mail-operation-show', proposal(50, 'd1'));
		await settle();
		answer(
			held,
			'mail-operation-approve',
			failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n_1' } })
		);
		await approval;
		const one = changes.refresh();
		const two = changes.refresh();
		await settle();
		expect(held.waiting('confirmation-get')).toHaveLength(1);
		answer(held, 'confirmation-get', ok({ state: 'confirmed', result: ok(op(50, 'done')) }));
		await Promise.all([one, two]);
		expect(held.calls.filter((call) => call.name === 'confirmation-get')).toHaveLength(1);
		expect(changes.last).toEqual([50]);
		expect(changes.outcomes.map((each) => each.text)).toEqual(['Approved: Archived 2 messages']);
	});

	it('reads again once after the read in flight when an update is asked meanwhile', async () => {
		const held = deferred();
		const changes = new Changes(held.client);
		const offered = changes.offer(50);
		await settle();
		answer(held, 'mail-operation-show', proposal(50, 'd1'));
		await offered;
		const approval = changes.approve(50);
		await settle();
		answer(held, 'mail-operation-show', proposal(50, 'd1'));
		await settle();
		answer(
			held,
			'mail-operation-approve',
			failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n_1' } })
		);
		await approval;
		const first = changes.refresh();
		await settle();
		// An update arrives while the first read runs: it is not lost, and not run beside it.
		const second = changes.refresh();
		const third = changes.refresh();
		expect(held.waiting('confirmation-get')).toHaveLength(1);
		answer(held, 'confirmation-get', ok({ state: 'pending' }));
		await settle();
		expect(held.waiting('confirmation-get')).toHaveLength(1);
		answer(held, 'confirmation-get', ok({ state: 'pending' }));
		await Promise.all([first, second, third]);
		expect(held.calls.filter((call) => call.name === 'confirmation-get')).toHaveLength(2);
	});

	it('takes a proposal that ended once, when the read that offered it and an update both find it ended', async () => {
		const held = deferred();
		const changes = new Changes(held.client);
		const offered = changes.offer(50);
		await settle();
		const update = changes.refresh();
		await settle();
		for (const call of held.waiting('mail-operation-show')) call.answer(ok(op(50, 'done')));
		await Promise.all([offered, update]);
		expect(changes.outcomes.map((each) => each.text)).toEqual(['Approved: Archived 2 messages']);
	});
});
