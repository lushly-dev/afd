/**
 * Review regression (F7e, 5.3): pending inbox confirmation ids survive navigating away (`close`) and reopening V6
 * (`open`), so reopening still checks `confirmation-get` and settles the approved change.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { Changes } from '../src/changes.js';
import { WaitingView } from '../src/waiting.js';
import { type Answer, failed, ok, scripted } from './scripted.js';

describe('WaitingView: inbox confirmation persists across close/open (5.3)', () => {
	it('reads confirmation-get on reopen and settles Changes after navigating away', async () => {
		const proposal = {
			operation: 10,
			command: 'mail-trash',
			state: 'proposed',
			messages: 120,
			preview: { approvable: true, digest: 'A'.repeat(43) },
		};
		const { client, named } = scripted({
			'mail-operation-list': [
				ok({ operations: [proposal], nextCursor: null }),
				ok({ operations: [], nextCursor: null }),
			],
			'mail-operation-show': [ok(proposal), ok(proposal)],
			'mail-sender-list': [
				ok({ senders: [], nextCursor: null }),
				ok({ senders: [], nextCursor: null }),
			],
			'mail-story-list': [
				ok({ stories: [], nextCursor: null }),
				ok({ stories: [], nextCursor: null }),
			],
			'mail-operation-approve': [
				failed('CONFIRMATION_PENDING', 'waiting in inbox', {
					details: { notification: 'notif-reopen-1' },
				}),
			],
			'confirmation-get': [
				ok({
					state: 'confirmed',
					result: ok({
						operation: 10,
						command: 'mail-trash',
						state: 'done',
						messages: 120,
						changed: 120,
					}),
				}),
			],
		});

		const changes = new Changes(client);
		const view = new WaitingView(client, changes);
		await view.open();
		await view.approveProposal(10);
		expect(view.proposals[0]?.notification).toBe('notif-reopen-1');

		// Navigate away from V6, then reopen it: confirmation-get must still be called and settle Changes.
		view.close();
		await view.open();

		expect(named('confirmation-get').map((c) => c.input)).toEqual([
			{ notification: 'notif-reopen-1' },
		]);
		expect(view.outcome).toBe('Approved: Moved to the trash 120 messages');
		expect(changes.last).toEqual([10]);
	});

	it('an Approve whose held call is out when V6 is left keeps V6 busy, and its inbox answer is read on reopening', async () => {
		const proposal = {
			operation: 11,
			command: 'mail-trash',
			state: 'proposed',
			messages: 5,
			preview: { approvable: true, digest: 'B'.repeat(43) },
		};
		let release: (result: CommandResult<unknown>) => void = () => {};
		const asked = new Promise<CommandResult<unknown>>((resolve) => {
			release = resolve;
		});
		const { client, named } = scripted({
			'mail-operation-list': [ok({ operations: [proposal], nextCursor: null })],
			'mail-operation-show': [ok(proposal)],
			'mail-sender-list': [ok({ senders: [], nextCursor: null })],
			'mail-story-list': [ok({ stories: [], nextCursor: null })],
			'mail-operation-approve': [(() => asked) as unknown as Answer],
			'confirmation-get': [ok({ state: 'pending' })],
		});
		const view = new WaitingView(client, new Changes(client));
		await view.open();
		const approving = view.approveProposal(11);
		await new Promise((resolve) => setTimeout(resolve, 0));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(named('mail-operation-approve')).toHaveLength(1);
		view.close();
		await view.open();
		// Still out: nothing else is asked meanwhile.
		expect(view.acting).toBe(true);
		await view.approveProposal(11);
		expect(named('mail-operation-approve')).toHaveLength(1);
		release(failed('CONFIRMATION_PENDING', 'Waiting', { details: { notification: 'n-11' } }));
		await approving;
		expect(view.acting).toBe(false);
		await view.refresh();
		expect(named('confirmation-get').map((call) => call.input)).toEqual([{ notification: 'n-11' }]);
	});

	it('#4111: an Approve answered in the inbox after V6 was reopened is shown waiting, and Approve asks nothing again', async () => {
		const proposal = {
			operation: 12,
			command: 'mail-trash',
			state: 'proposed',
			messages: 5,
			preview: { approvable: true, digest: 'C'.repeat(43) },
		};
		let release: (result: CommandResult<unknown>) => void = () => {};
		const asked = new Promise<CommandResult<unknown>>((resolve) => {
			release = resolve;
		});
		const { client, named } = scripted({
			'mail-operation-list': [ok({ operations: [proposal], nextCursor: null })],
			'mail-operation-show': [ok(proposal)],
			'mail-sender-list': [ok({ senders: [], nextCursor: null })],
			'mail-story-list': [ok({ stories: [], nextCursor: null })],
			'mail-operation-approve': [(() => asked) as unknown as Answer],
			'confirmation-get': [ok({ state: 'pending' })],
		});
		const view = new WaitingView(client, new Changes(client));
		await view.open();
		const approving = view.approveProposal(12);
		await new Promise((resolve) => setTimeout(resolve, 0));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(named('mail-operation-approve')).toHaveLength(1);
		view.close();
		await view.open();
		release(failed('CONFIRMATION_PENDING', 'Waiting', { details: { notification: 'n-12' } }));
		await approving;
		expect(view.acting).toBe(false);
		expect(view.proposals[0]?.notification).toBe('n-12');
		await view.approveProposal(12);
		expect(named('mail-operation-approve')).toHaveLength(1);
		await view.refresh();
		expect(named('confirmation-get').map((call) => call.input)).toEqual([{ notification: 'n-12' }]);
	});

	const proposalOf = (operation: number) => ({
		operation,
		command: 'mail-trash',
		state: 'proposed',
		messages: 5,
		preview: { approvable: true, digest: 'D'.repeat(43) },
	});
	const heldAnswer = () => {
		let release: (result: CommandResult<unknown>) => void = () => {};
		const promise = new Promise<CommandResult<unknown>>((resolve) => {
			release = resolve;
		});
		return { answer: (() => promise) as unknown as Answer, release };
	};
	const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

	it('#4111: an answer that begins waiting while the reopened V6 reads its other lists waits on the proposal row', async () => {
		const proposal = proposalOf(13);
		const approve = heldAnswer();
		const stories = heldAnswer();
		const { client, named } = scripted({
			'mail-operation-list': [ok({ operations: [proposal], nextCursor: null })],
			'mail-operation-show': [ok(proposal)],
			'mail-sender-list': [ok({ senders: [], nextCursor: null })],
			'mail-story-list': [ok({ stories: [], nextCursor: null }), stories.answer],
			'mail-operation-approve': [approve.answer],
			'confirmation-get': [ok({ state: 'pending' })],
		});
		const view = new WaitingView(client, new Changes(client));
		await view.open();
		const approving = view.approveProposal(13);
		await tick();
		await tick();
		view.close();
		// The reopened V6 has read its proposals; its stories are still out when the answer begins waiting.
		const reopening = view.open();
		await tick();
		await tick();
		approve.release(
			failed('CONFIRMATION_PENDING', 'Waiting', { details: { notification: 'n-13' } })
		);
		await approving;
		stories.release(ok({ stories: [], nextCursor: null }));
		await reopening;
		expect(view.outstanding).toBe(true);
		expect(view.proposals[0]?.notification).toBe('n-13');
		await view.approveProposal(13);
		expect(named('mail-operation-approve')).toHaveLength(1);
	});

	it('#4111: a Dismiss that fails keeps the answer waiting in the inbox, so Approve asks nothing again', async () => {
		const proposal = proposalOf(14);
		const { client, named } = scripted({
			'mail-operation-list': [ok({ operations: [proposal], nextCursor: null })],
			'mail-operation-show': [ok(proposal)],
			'mail-sender-list': [ok({ senders: [], nextCursor: null })],
			'mail-story-list': [ok({ stories: [], nextCursor: null })],
			'mail-operation-approve': [
				failed('CONFIRMATION_PENDING', 'Waiting', { details: { notification: 'n-14' } }),
			],
			'mail-operation-dismiss': [failed('MOUNT_UNREACHABLE', 'No answer')],
			'confirmation-get': [ok({ state: 'pending' })],
		});
		const view = new WaitingView(client, new Changes(client));
		await view.open();
		await view.approveProposal(14);
		await view.dismissProposal(14);
		expect(view.outstanding).toBe(true);
		expect(view.proposals[0]?.notification).toBe('n-14');
		await view.approveProposal(14);
		expect(named('mail-operation-approve')).toHaveLength(1);
	});

	it('#4111: an answer that expired frees Approve on the row shown, even when the list cannot be read again', async () => {
		const proposal = proposalOf(15);
		const { client, named } = scripted({
			'mail-operation-list': [
				ok({ operations: [proposal], nextCursor: null }),
				failed('MOUNT_UNREACHABLE', 'No answer'),
			],
			'mail-operation-show': [ok(proposal)],
			'mail-sender-list': [ok({ senders: [], nextCursor: null })],
			'mail-story-list': [ok({ stories: [], nextCursor: null })],
			'mail-operation-approve': [
				failed('CONFIRMATION_PENDING', 'Waiting', { details: { notification: 'n-15' } }),
			],
			'confirmation-get': [ok({ state: 'expired' })],
		});
		const view = new WaitingView(client, new Changes(client));
		await view.open();
		await view.approveProposal(15);
		await view.refresh();
		expect(view.outcome).toBe('The question expired before you answered');
		expect(view.proposals[0]?.notification).toBe(null);
		await view.approveProposal(15);
		expect(named('mail-operation-approve')).toHaveLength(2);
	});

	it('#4111: an answer confirmed but failed frees Approve on the row shown, even when the list cannot be read again', async () => {
		const proposal = proposalOf(16);
		const { client, named } = scripted({
			'mail-operation-list': [
				ok({ operations: [proposal], nextCursor: null }),
				failed('MOUNT_UNREACHABLE', 'No answer'),
			],
			'mail-operation-show': [ok(proposal)],
			'mail-sender-list': [ok({ senders: [], nextCursor: null })],
			'mail-story-list': [ok({ stories: [], nextCursor: null })],
			'mail-operation-approve': [
				failed('CONFIRMATION_PENDING', 'Waiting', { details: { notification: 'n-16' } }),
			],
			'confirmation-get': [
				ok({
					state: 'confirmed',
					result: failed('PREVIEW_CHANGED', 'It changed since you looked'),
				}),
			],
		});
		const view = new WaitingView(client, new Changes(client));
		await view.open();
		await view.approveProposal(16);
		await view.refresh();
		expect(view.outstanding).toBe(false);
		expect(view.proposals[0]?.notification).toBe(null);
		await view.approveProposal(16);
		expect(named('mail-operation-approve')).toHaveLength(2);
	});
});
