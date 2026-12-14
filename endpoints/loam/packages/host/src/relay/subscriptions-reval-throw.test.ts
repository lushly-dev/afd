/**
 * @fileoverview Regression test: a transient store/membership rejection during pre-ack
 * revalidation returns marked `503 SERVER_UNAVAILABLE` rather than `502 MOUNT_UNREACHABLE`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RELAY_REFUSAL_HEADER } from './refusals.js';
import {
	createRouteSubHarness,
	listenBody,
	type RouteSubHarness,
} from './subscriptions-test-support.js';

let h: RouteSubHarness;

beforeAll(async () => {
	h = await createRouteSubHarness();
});

afterAll(async () => {
	await h?.close();
});

describe('relay subscriptions: pre-ack revalidation throw classification', () => {
	it('returns 503 SERVER_UNAVAILABLE when membership lookup throws during pre-ack revalidation', async () => {
		let threwOnce = false;
		await h.open(
			{ views: true },
			{
				async membership() {
					if (h.sent.length > 0 && !threwOnce) {
						threwOnce = true;
						throw new Error('store unavailable');
					}
					return { mode: 'provider', members: new Map(h.members), digest: 'd' };
				},
			}
		);
		const res = await h.postRaw(
			listenBody(['notes://state/workspace'], { id: 'err-reval' }),
			'sess_bea_1'
		);
		expect(res.status).toBe(503);
		expect(res.headers.get(RELAY_REFUSAL_HEADER)).toBe('1');
		expect(JSON.parse(res.text).code).toBe('SERVER_UNAVAILABLE');
		expect(h.relay.activeSubscriptions).toBe(0);
	});
});
