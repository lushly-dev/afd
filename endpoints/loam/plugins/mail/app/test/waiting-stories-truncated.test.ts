/**
 * Review regression (F7e): when `mail-story-list` still has `nextCursor` past V6's page cap, V6 shows a notice that
 * older proposed stories may not be shown instead of dropping them silently.
 */

import { describe, expect, it } from 'vitest';
import { WaitingView } from '../src/waiting.js';
import { ok, scripted } from './scripted.js';

describe('WaitingView: truncated story list notice', () => {
	it('sets storiesNote when mail-story-list still has a cursor after the last page V6 reads', async () => {
		let page = 0;
		const { client } = scripted({
			'mail-operation-list': [ok({ operations: [], nextCursor: null })],
			'mail-sender-list': [ok({ senders: [], nextCursor: null })],
			'mail-story-list': [
				() => {
					page++;
					return ok({
						stories: [
							{
								story: page,
								kind: 'stream',
								by: 'list',
								messages: 10,
								content: { trust: 'content', title: `Stream ${page}` },
							},
						],
						nextCursor: `cursor-${page}`,
					});
				},
			],
		});

		const view = new WaitingView(client);
		await view.open();
		expect(view.storiesNote).toContain('older proposed stories may not be shown');
	});
});
