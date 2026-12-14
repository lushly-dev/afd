/**
 * @fileoverview Regression test: pre-acknowledgment expiry and `ackTimeoutMs` remain enforced
 * across pre-ack revalidation (returning marked `401 UNAUTHORIZED` / `504 MOUNT_TIMEOUT` instead
 * of writing headerless 200 or outliving the pending ack deadline).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RELAY_REFUSAL_HEADER } from './refusals.js';
import type { SessionRead } from './route.js';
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

describe('relay subscriptions: pre-ack revalidation deadlines', () => {
	it('returns 401 when expiresAt passes during pre-ack revalidation and 504 when ackTimeoutMs elapses during pre-ack revalidation', async () => {
		// 1. Expiry passing during pre-ack revalidate() returns marked 401 UNAUTHORIZED.
		let expiredOnce = false;
		h.sessions.set('sess_bea_1', {
			person: 'usr_bea',
			sessionId: 'sid_bea_1',
			expiresAt: h.now + 10_000,
		});
		await h.open(
			{ views: true },
			{
				async session(incoming): Promise<SessionRead> {
					const sid = String(incoming.headers['x-test-session'] ?? '');
					const found = h.sessions.get(sid);
					if (!found) return { refused: 'UNAUTHORIZED' };
					if (h.sent.length > 0 && !expiredOnce) {
						expiredOnce = true;
						h.now += 20_000;
					}
					return {
						person: found.person,
						sessionId: found.sessionId,
						...(found.expiresAt !== undefined ? { expiresAt: found.expiresAt } : {}),
					};
				},
			}
		);
		const expiredDuringPreAck = await h.postRaw(
			listenBody(['notes://state/workspace'], { id: 'exp-reval' }),
			'sess_bea_1'
		);
		expect(expiredDuringPreAck.status).toBe(401);
		expect(expiredDuringPreAck.headers.get(RELAY_REFUSAL_HEADER)).toBe('1');
		expect(JSON.parse(expiredDuringPreAck.text).code).toBe('UNAUTHORIZED');
		expect(h.relay.activeSubscriptions).toBe(0);

		// 2. ackTimeoutMs expiring during slow pre-ack revalidate() returns marked 504 MOUNT_TIMEOUT.
		let delayedOnce = false;
		h.sessions.set('sess_bea_1', { person: 'usr_bea', sessionId: 'sid_bea_1' });
		await h.open(
			{ views: true },
			{
				subscriptionLimits: { ackTimeoutMs: 80 },
				async session(incoming): Promise<SessionRead> {
					const sid = String(incoming.headers['x-test-session'] ?? '');
					const found = h.sessions.get(sid);
					if (!found) return { refused: 'UNAUTHORIZED' };
					if (h.sent.length > 0 && !delayedOnce) {
						delayedOnce = true;
						await new Promise((resolve) => setTimeout(resolve, 160));
					}
					return { person: found.person, sessionId: found.sessionId };
				},
			}
		);
		const slowPreAck = await h.postRaw(
			listenBody(['notes://state/workspace'], { id: 'slow-reval' }),
			'sess_bea_1'
		);
		expect(slowPreAck.status).toBe(504);
		expect(slowPreAck.headers.get(RELAY_REFUSAL_HEADER)).toBe('1');
		expect(JSON.parse(slowPreAck.text).code).toBe('MOUNT_TIMEOUT');
		expect(h.relay.activeSubscriptions).toBe(0);
	});
});
