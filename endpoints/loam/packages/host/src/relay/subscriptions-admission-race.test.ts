/**
 * @fileoverview Regression test: sign-out occurring during async request admission (`canSubscribe`)
 * aborts BEFORE forwarding upstream, returning marked `401 UNAUTHORIZED` with zero upstream calls.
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

describe('relay subscriptions: sign-out during async admission', () => {
	it('aborts before forwarding upstream when session ends while canSubscribe is pending', async () => {
		let releaseCanSubscribe = () => {};
		const gate = new Promise<void>((resolve) => {
			releaseCanSubscribe = resolve;
		});
		let enteredCanSubscribe = () => {};
		const atCanSubscribe = new Promise<void>((resolve) => {
			enteredCanSubscribe = resolve;
		});
		await h.open(
			{ views: true },
			{
				async canSubscribe() {
					enteredCanSubscribe();
					await gate;
					return true;
				},
			}
		);
		const pending = h.postRaw(
			listenBody(['notes://state/workspace'], { id: 'race-1' }),
			'sess_bea_1'
		);
		await atCanSubscribe;
		h.sessions.delete('sess_bea_1');
		releaseCanSubscribe();

		const answer = await pending;
		expect(answer.status).toBe(401);
		expect(answer.headers.get(RELAY_REFUSAL_HEADER)).toBe('1');
		expect(JSON.parse(answer.text).code).toBe('UNAUTHORIZED');
		expect(h.sent).toEqual([]);
		expect(h.relay.activeSubscriptions).toBe(0);
	});
});
