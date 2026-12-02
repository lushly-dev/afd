/**
 * Review regression (F7e): a `refresh()` started before an Approve or Dismiss must not overwrite `proposals` when it
 * resolves after the action finishes.
 */

import { describe, expect, it } from 'vitest';
import { WaitingView } from '../src/waiting.js';
import { ok, scripted } from './scripted.js';

describe('WaitingView: refresh overlapping an action', () => {
	it('drops a stale refresh started before dismissProposal so the dismissed proposal does not reappear', async () => {
		const slowStoryList = Promise.withResolvers<ReturnType<typeof ok>>();
		let storyCall = 0;
		const proposal = {
			operation: 10,
			command: 'mail-trash',
			state: 'proposed',
			messages: 120,
			preview: { approvable: true, digest: 'A'.repeat(43) },
		};
		const { client: base } = scripted({
			'mail-operation-list': [
				ok({ operations: [proposal], nextCursor: null }),
				ok({ operations: [proposal], nextCursor: null }),
			],
			'mail-operation-show': [ok(proposal), ok(proposal)],
			'mail-sender-list': [
				ok({ senders: [], nextCursor: null }),
				ok({ senders: [], nextCursor: null }),
			],
			'mail-operation-dismiss': [ok({ operation: 10, state: 'dismissed' })],
		});
		const client = {
			call: <T = unknown>(command: string, input?: Record<string, unknown>) => {
				if (command === 'mail-story-list') {
					storyCall++;
					if (storyCall === 2) return slowStoryList.promise as ReturnType<typeof base.call<T>>;
					return Promise.resolve(ok({ stories: [], nextCursor: null })) as ReturnType<
						typeof base.call<T>
					>;
				}
				return base.call<T>(command, input);
			},
		};

		const view = new WaitingView(client);
		await view.open();
		expect(view.proposals.map((p) => p.operation)).toEqual([10]);

		// Start a background refresh that stalls on mail-story-list while mail-operation-list already read proposal 10.
		const refreshing = view.refresh();
		await view.dismissProposal(10);
		expect(view.proposals).toEqual([]);

		// Now the stale refresh resolves; proposal 10 must NOT reappear.
		slowStoryList.resolve(ok({ stories: [], nextCursor: null }));
		await refreshing;
		expect(view.proposals).toEqual([]);
		expect(view.loading).toBe(false);
	});
});
