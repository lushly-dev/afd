/**
 * @fileoverview Regression test: non-SSE 2xx `subscriptions/listen` responses (JSON-RPC success
 * results or empty 202/204) fail closed as marked `502 MOUNT_RESULT_INVALID`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RpcId } from './message.js';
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

describe('relay subscriptions: non-SSE 2xx listen refusal', () => {
	it('refuses non-SSE 200 JSON-RPC success and empty 202 responses with MOUNT_RESULT_INVALID', async () => {
		await h.open({ views: true });
		try {
			h.instead = (rawBody) => {
				const req = JSON.parse(rawBody) as { id: RpcId };
				return Promise.resolve(
					new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { ok: true } }), {
						status: 200,
						headers: { 'content-type': 'application/json' },
					})
				);
			};
			const jsonOk = await h.postRaw(listenBody(['notes://state/workspace'], { id: 'non-sse-1' }));
			expect(jsonOk.status).toBe(502);
			expect(jsonOk.headers.get(RELAY_REFUSAL_HEADER)).toBe('1');
			expect(JSON.parse(jsonOk.text).code).toBe('MOUNT_RESULT_INVALID');

			h.instead = () => Promise.resolve(new Response(null, { status: 202 }));
			const empty202 = await h.postRaw(
				listenBody(['notes://state/workspace'], { id: 'non-sse-2' })
			);
			expect(empty202.status).toBe(502);
			expect(empty202.headers.get(RELAY_REFUSAL_HEADER)).toBe('1');
			expect(JSON.parse(empty202.text).code).toBe('MOUNT_RESULT_INVALID');
		} finally {
			h.instead = () => undefined;
		}
	});
});
