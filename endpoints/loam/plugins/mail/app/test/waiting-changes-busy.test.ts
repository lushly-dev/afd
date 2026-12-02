/**
 * Review regression (F7e): two-way busy guard between `WaitingView` and `Changes` so inline Approve/Dismiss/Undo and
 * background `Changes.refresh()` cannot overlap an in-flight V6 confirmation or dismissal.
 */

import { describe, expect, it } from 'vitest';
import { Changes } from '../src/changes.js';
import { WaitingView } from '../src/waiting.js';
import { ok, scripted } from './scripted.js';

describe('WaitingView and Changes: two-way busy guard', () => {
	it('blocks inline Changes.approve, dismiss, undo, and refresh while WaitingView is acting', async () => {
		const holdApprove = Promise.withResolvers<ReturnType<typeof ok>>();
		let approveCalls = 0;
		let dismissCalls = 0;
		let undoCalls = 0;
		const proposal = {
			operation: 10,
			command: 'mail-trash',
			state: 'proposed',
			messages: 120,
			preview: { approvable: true, digest: 'A'.repeat(43) },
		};
		const { client: base } = scripted({
			'mail-operation-list': [ok({ operations: [proposal], nextCursor: null })],
			'mail-operation-show': [ok(proposal), ok(proposal), ok(proposal)],
			'mail-sender-list': [ok({ senders: [], nextCursor: null })],
			'mail-story-list': [ok({ stories: [], nextCursor: null })],
		});
		const client = {
			call: <T = unknown>(command: string, input?: Record<string, unknown>) => {
				if (command === 'mail-operation-approve') {
					approveCalls++;
					return holdApprove.promise as ReturnType<typeof base.call<T>>;
				}
				if (command === 'mail-operation-dismiss') {
					dismissCalls++;
					return Promise.resolve(ok({ operation: 10, state: 'dismissed' })) as ReturnType<
						typeof base.call<T>
					>;
				}
				if (command === 'mail-operation-undo') {
					undoCalls++;
					return Promise.resolve(
						ok({ operation: 11, command: 'mail-operation-undo', state: 'done', messages: 1 })
					) as ReturnType<typeof base.call<T>>;
				}
				return base.call<T>(command, input);
			},
		};

		const changes = new Changes(client);
		await changes.offer(10);
		changes.last = [1];

		const view = new WaitingView(client, changes);
		await view.open();

		// Start approving in V6 (stalled on confirmation); inline Changes actions must all bail out.
		const approving = view.approveProposal(10);
		await changes.approve(10);
		await changes.dismiss(10);
		await changes.undo();
		await changes.refresh();
		expect(approveCalls).toBe(1);
		expect(dismissCalls).toBe(0);
		expect(undoCalls).toBe(0);

		holdApprove.resolve(
			ok({ operation: 10, command: 'mail-trash', state: 'done', messages: 120, changed: 120 })
		);
		await approving;
		expect(view.proposals).toEqual([]);
	});
});
