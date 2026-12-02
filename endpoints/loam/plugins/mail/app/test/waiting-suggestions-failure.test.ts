/**
 * Review regression (F7e): when `mail-sender-list { suggested: true }` succeeds but `mail-sender-show` fails, V6
 * surfaces the failure in `notice` (with Retry when retryable) rather than silently showing an empty list.
 */

import { describe, expect, it } from 'vitest';
import { WaitingView } from '../src/waiting.js';
import { failed, ok, scripted } from './scripted.js';

describe('WaitingView: mail-sender-show failure surfaced', () => {
	it('sets notice with Retry when mail-sender-show fails for a suggested sender', async () => {
		const { client } = scripted({
			'mail-operation-list': [ok({ operations: [], nextCursor: null })],
			'mail-sender-list': [
				ok({
					senders: [{ sender: 5, content: { trust: 'content', address: 'a@example.com' } }],
					nextCursor: null,
				}),
			],
			'mail-sender-show': [failed('MOUNT_UNREACHABLE', 'engine down')],
			'mail-story-list': [ok({ stories: [], nextCursor: null })],
		});

		const view = new WaitingView(client);
		await view.open();
		expect(view.suggestions).toEqual([]);
		expect(view.notice).toEqual({
			code: 'MOUNT_UNREACHABLE',
			text: "Mail's engine isn't answering",
			offer: 'retry',
		});
	});
});
