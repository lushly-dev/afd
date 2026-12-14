/**
 * @fileoverview Regression test: orderly `host.close()` ends active idle relayed subscription
 * streams with a graceful `SubscriptionsListenResult` completion frame instead of resetting sockets.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SUBSCRIPTION_ID_META_KEY } from './message.js';
import {
	createHostSubHarness,
	expectCloseWithin,
	type HostSubHarness,
} from './subscriptions-test-support.js';

let host: HostSubHarness;

beforeAll(async () => {
	host = await createHostSubHarness('loam-sub-close-');
}, 120_000);

afterAll(async () => {
	await host?.close();
});

describe('hosted relay subscriptions: orderly host shutdown', () => {
	it('sends graceful completion frame on active idle streams during host.close()', async () => {
		const idle = await host.openStream(host.ownerCookie, ['notes://state/workspace'], {
			id: 'close-1',
		});
		expect(idle.status, idle.errorText).toBe(200);
		await vi.waitFor(() => expect(idle.events).toHaveLength(1));

		host.hostClosed = true;
		await host.profile.host.close();

		expect(await expectCloseWithin(idle, 'orderly host.close()')).toEqual({ cut: false });
		expect(idle.events.at(-1)).toMatchObject({
			jsonrpc: '2.0',
			id: 'close-1',
			result: {
				resultType: 'complete',
				_meta: {
					[SUBSCRIPTION_ID_META_KEY]: 'close-1',
					'io.modelcontextprotocol/serverInfo': { name: 'loam-host' },
				},
			},
		});
	});
});
