/**
 * @fileoverview Regression test: malformed or miscorrelated upstream completion results are cut
 * with `MOUNT_RESULT_INVALID` rather than converted into completions, and relay-generated
 * completions include RS2 `io.modelcontextprotocol/serverInfo`.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type RpcId, SUBSCRIPTION_ID_META_KEY } from './message.js';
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

describe('relay subscriptions: completion validation and serverInfo', () => {
	it('cuts malformed or miscorrelated upstream completion frames and includes serverInfo on relay completions', async () => {
		await h.open({ views: true });
		try {
			for (const badResult of [
				{ ok: true },
				{ resultType: 'complete', _meta: { [SUBSCRIPTION_ID_META_KEY]: 'wrong-sub-id' } },
			]) {
				let releaseBad = () => {};
				const waitBad = new Promise<void>((resolve) => {
					releaseBad = resolve;
				});
				h.instead = (rawBody) => {
					const req = JSON.parse(rawBody) as { id: RpcId };
					const encoder = new TextEncoder();
					const ack = JSON.stringify({
						jsonrpc: '2.0',
						method: 'notifications/subscriptions/acknowledged',
						params: {
							notifications: { resourceSubscriptions: ['notes://state/workspace'] },
							_meta: { [SUBSCRIPTION_ID_META_KEY]: req.id },
						},
					});
					const bad = JSON.stringify({ jsonrpc: '2.0', id: req.id, result: badResult });
					const stream = new ReadableStream<Uint8Array>({
						async start(controller) {
							controller.enqueue(encoder.encode(`data: ${ack}\n\n`));
							await waitBad;
							controller.enqueue(encoder.encode(`data: ${bad}\n\n`));
							controller.close();
						},
					});
					return Promise.resolve(
						new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
					);
				};
				h.journal.length = 0;
				const malformed = await h.openStream(
					listenBody(['notes://state/workspace'], { id: 'bad-done' })
				);
				expect(malformed.status).toBe(200);
				await vi.waitFor(() => expect(malformed.events).toHaveLength(1));
				releaseBad();
				await malformed.done;
				expect(malformed.events).toHaveLength(1);
				await vi.waitFor(() =>
					expect(
						h.journal.some(
							(entry) =>
								(entry.result as { error?: { code?: string } }).error?.code ===
								'MOUNT_RESULT_INVALID'
						)
					).toBe(true)
				);
			}
		} finally {
			h.instead = () => undefined;
		}

		// Relay-generated completion carries RS2 io.modelcontextprotocol/serverInfo.
		const revoked = await h.openStream(
			listenBody(['notes://state/workspace'], { id: 'info-1' }),
			'sess_bea_1'
		);
		await vi.waitFor(() => expect(revoked.events).toHaveLength(1));
		h.relay.revokeStreams({ person: 'usr_bea' });
		expect(await revoked.done).toEqual({ cut: false });
		expect(revoked.events.at(-1)).toEqual({
			jsonrpc: '2.0',
			id: 'info-1',
			result: {
				resultType: 'complete',
				_meta: {
					[SUBSCRIPTION_ID_META_KEY]: 'info-1',
					'io.modelcontextprotocol/serverInfo': { name: 'loam-host', version: '1' },
				},
			},
		});
	});
});
