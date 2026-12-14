/**
 * @fileoverview Regression test: once `relay.closeStreams()` has been called during shutdown
 * drain, newly arriving `subscriptions/listen` requests receive marked `503 SERVER_UNAVAILABLE`
 * without `Retry-After`, rather than `429 MOUNT_LIMIT`.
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

describe('relay subscriptions: refusal during shutdown drain', () => {
	it('returns 503 SERVER_UNAVAILABLE without Retry-After once closeStreams() has run', async () => {
		await h.open({ views: true });
		h.relay.closeStreams();

		const res = await h.postRaw(listenBody(['notes://state/workspace'], { id: 'drain-1' }));
		expect(res.status).toBe(503);
		expect(res.headers.get(RELAY_REFUSAL_HEADER)).toBe('1');
		expect(res.headers.get('retry-after')).toBeNull();
		expect(JSON.parse(res.text).code).toBe('SERVER_UNAVAILABLE');
		expect(h.sent).toEqual([]);
	});
});
