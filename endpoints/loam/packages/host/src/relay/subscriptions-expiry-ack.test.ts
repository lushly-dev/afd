/**
 * @fileoverview Regression test: when `deadlineAt - now < ackTimeoutMs` and the upstream does not
 * acknowledge before session expiry, the relay returns marked `401 UNAUTHORIZED` instead of
 * `504 MOUNT_TIMEOUT`.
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

describe('relay subscriptions: session expiry before ack', () => {
	it('returns 401 UNAUTHORIZED rather than 504 MOUNT_TIMEOUT when expiresAt elapses before ack', async () => {
		await h.open(
			{ views: true },
			{ subscriptionLimits: { ackTimeoutMs: 5_000 } },
			{ relay_timeout_ms: 5_000 }
		);
		h.sessions.set('sess_bea_1', {
			person: 'usr_bea',
			sessionId: 'sid_bea_1',
			expiresAt: h.now + 60,
		});
		h.instead = (_raw, init) =>
			new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
			});
		const expireTimer = setTimeout(() => {
			h.now += 100;
		}, 40);
		try {
			const res = await h.postRaw(
				listenBody(['notes://state/workspace'], { id: 'exp-ack' }),
				'sess_bea_1'
			);
			expect(res.status).toBe(401);
			expect(res.headers.get(RELAY_REFUSAL_HEADER)).toBe('1');
			expect(JSON.parse(res.text).code).toBe('UNAUTHORIZED');
		} finally {
			clearTimeout(expireTimer);
			h.instead = () => undefined;
		}
	});
});
