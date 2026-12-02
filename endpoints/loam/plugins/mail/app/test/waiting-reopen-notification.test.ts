/**
 * Review regression (F7e, 5.3): pending inbox confirmation ids survive navigating away (`close`) and reopening V6
 * (`open`), so reopening still checks `confirmation-get` and settles the approved change.
 */

import { describe, expect, it } from 'vitest';
import { Changes } from '../src/changes.js';
import { WaitingView } from '../src/waiting.js';
import { failed, ok, scripted } from './scripted.js';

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
});
