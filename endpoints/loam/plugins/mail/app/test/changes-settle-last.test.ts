/**
 * Review regression (F7e, section 7): approving another agent's proposal in V6 starts a new Undo set instead of
 * appending to the previous unrelated action's `Changes.last`.
 */

import { describe, expect, it } from 'vitest';
import { Changes, type OperationData } from '../src/changes.js';
import { WaitingView } from '../src/waiting.js';
import { answer, op, proposal } from './operations.js';
import { deferred, failed, ok, scripted, settle } from './scripted.js';

const proposed = (operation: number, digest: string, extra: Partial<OperationData> = {}) =>
	ok({ ...op(operation, 'proposed', extra), preview: { digest, approvable: true } });

describe('Changes.settle: Undo scope for proposals approved in V6', () => {
	it('replaces last when settling a proposal not from the current action, and appends when from its own waiting list', async () => {
		const { client } = scripted({
			'mail-archive': [
				ok({ operation: 1, command: 'mail-archive', state: 'done', messages: 1, changed: 1 }),
			],
			'mail-operation-show': [
				ok({
					operation: 2,
					command: 'mail-archive',
					state: 'proposed',
					messages: 1,
					preview: { approvable: true, digest: 'A'.repeat(43) },
				}),
			],
		});
		const changes = new Changes(client);
		await changes.apply({ kind: 'archive' }, [{ account: 1, messages: [1] }]);
		expect(changes.last).toEqual([1]);

		// Approving another agent's proposal (99, not in changes.waiting) replaces last with [99].
		changes.settle(99, {
			operation: 99,
			command: 'mail-trash',
			state: 'done',
			messages: 120,
			changed: 120,
		});
		expect(changes.last).toEqual([99]);

		// Settling an operation that WAS in changes.waiting appends to last.
		await changes.offer(2);
		changes.settle(2, {
			operation: 2,
			command: 'mail-archive',
			state: 'done',
			messages: 1,
			changed: 1,
		});
		expect(changes.last).toEqual([99, 2]);
	});

	it('replaces outcomes alongside last when settling another agent’s proposal not in changes.waiting', async () => {
		const { client } = scripted({
			'mail-archive': [
				ok({ operation: 1, command: 'mail-archive', state: 'done', messages: 1, changed: 1 }),
			],
		});
		const changes = new Changes(client);
		await changes.apply({ kind: 'archive' }, [{ account: 1, messages: [1] }]);
		expect(changes.outcomes).toEqual([
			{ operation: 1, text: 'Archived 1 message', tone: 'success' },
		]);

		changes.settle(99, {
			operation: 99,
			command: 'mail-trash',
			state: 'done',
			messages: 120,
			changed: 120,
		});
		expect(changes.outcomes).toEqual([
			{ operation: 99, text: 'Approved: Moved to the trash 120 messages', tone: 'success' },
		]);
	});
});

describe('Changes.#ended: Undo for proposals found settled on refresh', () => {
	it('records proposals approved in Loam on refresh and lets Undo revert them', async () => {
		let notifications = 0;
		const { client, named } = scripted({
			'mail-trash': [
				ok(op(50, 'proposed', { command: 'mail-trash', messages: 120 })),
				ok(op(51, 'proposed', { command: 'mail-trash', messages: 80 })),
			],
			'mail-operation-show': [
				proposed(50, 'd50', { command: 'mail-trash', messages: 120 }),
				proposed(51, 'd51', { command: 'mail-trash', messages: 80 }),
				proposed(50, 'd50', { command: 'mail-trash', messages: 120 }),
				proposed(51, 'd51', { command: 'mail-trash', messages: 80 }),
				ok(op(50, 'done', { command: 'mail-trash', messages: 120 })),
				ok(op(51, 'running', { command: 'mail-trash', messages: 80 })),
			],
			'mail-operation-approve': [
				failed('CONFIRMATION_PENDING', 'waits in the shell', { details: { overlay: 'o_50' } }),
				failed('CONFIRMATION_PENDING', 'waits in the shell', { details: { overlay: 'o_51' } }),
			],
			'mail-operation-undo': [
				ok(op(150, 'done', { command: 'mail-operation-undo', undoOf: 50 })),
				failed('WORK_RUNNING', 'operation 51 is still running', { retryable: true }),
				ok(op(151, 'done', { command: 'mail-operation-undo', undoOf: 51 })),
			],
		});
		const changes = new Changes(client, () => {
			notifications++;
		});
		await changes.apply({ kind: 'trash' }, [
			{ account: 1, selection: 4, count: 120 },
			{ account: 2, selection: 5, count: 80 },
		]);
		await changes.approve(50);
		await changes.approve(51);
		expect(changes.last).toEqual([]);

		const beforeRefresh = notifications;
		await changes.refresh();
		expect(notifications).toBeGreaterThan(beforeRefresh);
		expect(changes.waiting).toEqual([]);
		expect(changes.outcomes.map((each) => each.text)).toEqual([
			'Approved: Moved to the trash 120 messages',
			'Approved: Move to the trash 80 messages: running, see its progress',
		]);
		expect(changes.last).toEqual([50, 51]);

		// While 51 is still running, the engine refuses its undo with retryable WORK_RUNNING and keeps 51 for retry.
		await changes.undo();
		expect(changes.last).toEqual([51]);
		await changes.undo();
		expect(named('mail-operation-undo').map((call) => call.input)).toEqual([
			{ operation: 50 },
			{ operation: 51 },
			{ operation: 51 },
		]);
		expect(changes.last).toEqual([]);
	});

	it('keeps dismissed, expired, and approved-undo proposals out of Undo while recording approved changes', async () => {
		const { client } = scripted({
			'mail-operation-show': [
				proposal(60, 'd60'),
				proposal(61, 'd61'),
				proposed(62, 'd62', { command: 'mail-operation-undo', undoOf: 10 }),
				proposal(63, 'd63'),
				ok(op(60, 'dismissed')),
				ok(op(61, 'expired')),
				ok(op(62, 'done', { command: 'mail-operation-undo', undoOf: 10 })),
				ok(op(63, 'done')),
			],
		});
		const changes = new Changes(client);
		await changes.offer(60);
		await changes.offer(61);
		await changes.offer(62);
		await changes.offer(63);

		await changes.refresh();
		expect(changes.waiting).toEqual([]);
		expect(changes.outcomes.map((each) => [each.operation, each.tone, each.text])).toEqual([
			[60, 'info', 'Dismissed: nothing was changed'],
			[61, 'info', 'It waited too long and expired: nothing was changed'],
			[62, 'success', 'Approved: Undone, put back 2 messages'],
			[63, 'success', 'Approved: Archived 2 messages'],
		]);
		expect(changes.last).toEqual([63]);
	});

	it('never adds an operation to Undo twice across pre-existing last or racing refresh and offer', async () => {
		const held = deferred();
		const changes = new Changes(held.client);

		// Operation 70 is already in last; settling it again through #ended must not duplicate it.
		const applied = changes.apply({ kind: 'archive' }, [{ account: 1, messages: [1] }]);
		await settle();
		answer(held, 'mail-archive', ok(op(70, 'done')));
		await applied;
		expect(changes.last).toEqual([70]);

		const reoffered = changes.offer(70);
		await settle();
		answer(held, 'mail-operation-show', proposal(70, 'd70'));
		await reoffered;
		const refreshed = changes.refresh();
		await settle();
		answer(held, 'mail-operation-show', ok(op(70, 'done')));
		await refreshed;
		expect(changes.last).toEqual([70]);

		// Concurrent offer and refresh both observing operation 71 approved must add it once.
		const offered = changes.offer(71);
		await settle();
		const concurrentRefresh = changes.refresh();
		await settle();
		for (const call of held.waiting('mail-operation-show')) call.answer(ok(op(71, 'done')));
		await Promise.all([offered, concurrentRefresh]);
		expect(changes.last).toEqual([70, 71]);
	});

	it('keeps sibling operations in Undo when WaitingView.refresh settles an inbox approval after Changes.refresh', async () => {
		const { client, named } = scripted({
			'mail-archive': [
				ok(op(10, 'done', { messages: 2 })),
				ok(op(11, 'proposed', { messages: 120 })),
			],
			'mail-operation-list': [
				ok({ operations: [op(11, 'proposed', { messages: 120 })], nextCursor: null }),
				ok({ operations: [], nextCursor: null }),
			],
			'mail-sender-list': [
				ok({ senders: [], nextCursor: null }),
				ok({ senders: [], nextCursor: null }),
			],
			'mail-story-list': [
				ok({ stories: [], nextCursor: null }),
				ok({ stories: [], nextCursor: null }),
			],
			'mail-operation-show': [
				proposed(11, 'd11', { messages: 120 }),
				proposed(11, 'd11', { messages: 120 }),
				proposed(11, 'd11', { messages: 120 }),
				ok(op(11, 'done', { messages: 120, proposal: { approvedAt: 1_700_000_000_000 } })),
			],
			'mail-operation-approve': [
				failed('CONFIRMATION_PENDING', 'waits in inbox', { details: { notification: 'n_11' } }),
			],
			'confirmation-get': [
				ok({
					state: 'confirmed',
					result: ok(
						op(11, 'done', { messages: 120, proposal: { approvedAt: 1_700_000_000_000 } })
					),
				}),
			],
			'mail-operation-undo': [
				(input) =>
					ok(
						op(Number(input.operation) + 100, 'done', {
							command: 'mail-operation-undo',
							undoOf: Number(input.operation),
						})
					),
			],
		});
		const changes = new Changes(client);
		const waiting = new WaitingView(client, changes);

		await changes.apply({ kind: 'archive' }, [
			{ account: 1, messages: [1, 2] },
			{ account: 2, selection: 4, count: 120 },
		]);
		expect(changes.last).toEqual([10]);
		await waiting.open();
		await waiting.approveProposal(11);

		// Mirrors elements.ts refresh order: Changes.refresh runs before WaitingView.refresh.
		await changes.refresh();
		await waiting.refresh();

		expect(changes.last).toEqual([10, 11]);
		expect(changes.outcomes.map((each) => each.operation)).toEqual([10, 11]);
		await changes.undo();
		expect(named('mail-operation-undo').map((call) => call.input)).toEqual([
			{ operation: 10 },
			{ operation: 11 },
		]);
		expect(changes.last).toEqual([]);
	});

	it('does not re-add an already-undone operation on refresh while still recording un-undone approvals', async () => {
		const { client } = scripted({
			'mail-operation-show': [
				proposal(80, 'd80'),
				proposal(82, 'd82'),
				ok(op(80, 'done', { undoneBy: 81 })),
				ok(op(82, 'done')),
			],
			'mail-operation-undo': [ok(op(81, 'done', { command: 'mail-operation-undo', undoOf: 80 }))],
		});
		const changes = new Changes(client);
		await changes.offer(80);
		await changes.offer(82);

		// Proposal 80 was approved externally and already undone from V7 before inline refresh ran.
		await changes.undoOne(80);
		await changes.refresh();

		expect(changes.waiting).toEqual([]);
		expect(changes.last).toEqual([82]);
	});

	it('keeps dismissed or expired proposed resumes out of Undo and off Approved while keeping approved stopped changes', async () => {
		const { client } = scripted({
			'mail-operation-show': [
				proposal(90, 'd90'),
				proposal(91, 'd91'),
				proposal(92, 'd92'),
				ok(op(90, 'stopped', { proposal: { approvedAt: null } })),
				ok(op(92, 'stopped', { proposal: { approvedAt: 1_700_000_000_000 } })),
			],
			'mail-operation-dismiss': [ok(op(91, 'stopped'))],
		});
		const changes = new Changes(client);
		await changes.offer(90);
		await changes.offer(91);
		await changes.offer(92);

		await changes.dismiss(91);
		await changes.refresh();

		expect(changes.waiting).toEqual([]);
		expect(changes.outcomes.map((each) => [each.operation, each.tone, each.text])).toEqual([
			[91, 'info', 'Dismissed: nothing was changed'],
			[90, 'info', 'Not approved: still stopped part-way'],
			[92, 'success', 'Approved: Archive 2 messages: stopped part-way'],
		]);
		expect(changes.last).toEqual([92]);
	});
});
