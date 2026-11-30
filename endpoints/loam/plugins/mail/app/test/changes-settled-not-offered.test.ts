/**
 * A proposal that has ended here is never offered again (the F7c focused re-check's first improvement): a V7 read
 * that began before the approval settled, and still finds it `proposed`, offers it after the approval was taken. The
 * app keeps the operations it has seen end, so the late offer neither puts it back nor says "Approved" twice.
 */

import { describe, expect, it } from 'vitest';
import { Changes } from '../src/changes.js';
import { OperationView } from '../src/operation.js';
import { answer, op, proposal } from './operations.js';
import { deferred, ok, settle } from './scripted.js';

describe('a settled proposal', () => {
	it('is not offered again by a V7 read that began before its approval settled', async () => {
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
		// An update reads V7 while the person answers: the operation is still a proposal.
		const view = new OperationView(held.client, changes);
		const read = view.open(50);
		await settle();
		answer(held, 'mail-operation-show', proposal(50, 'd1'));
		await settle();
		// The approval settles before the read's proposals list returns.
		answer(held, 'mail-operation-approve', ok(op(50, 'running')));
		await approval;
		answer(held, 'mail-operation-list', ok({ operations: [], nextCursor: null }));
		await read;
		await settle();
		expect(held.waiting('mail-operation-show')).toEqual([]);
		expect(changes.waiting).toEqual([]);
		expect(changes.outcomes.map((each) => each.text)).toEqual([
			'Approved: Archive 2 messages: running, see its progress',
		]);
	});
});
