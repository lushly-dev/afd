/**
 * @fileoverview Regression test: `sseEventsByLimit` resets per-event byte accounting on
 * standalone keepalive comments outside an event so long-lived streams never hit the 64 KiB cap.
 */

import { describe, expect, it } from 'vitest';
import { RELAY_SUBSCRIPTION_LIMITS, sseEventsByLimit } from './subscriptions.js';

describe('sseEventsByLimit keepalive accounting', () => {
	it('resets per-event byte accounting on standalone keepalive comments totaling more than 64 KiB', async () => {
		const keepalive = ': keepalive\n';
		const count = Math.ceil((RELAY_SUBSCRIPTION_LIMITS.maxEventBytes + 4096) / keepalive.length);
		const chunks: string[] = [];
		for (let i = 0; i < count; i++) chunks.push(keepalive);
		chunks.push('data: {"ok":true}\n\n');
		for (let i = 0; i < count; i++) chunks.push(keepalive);
		chunks.push('data: {"ok":2}\n\n');

		const encoder = new TextEncoder();
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
				controller.close();
			},
		});
		const events: string[] = [];
		for await (const event of sseEventsByLimit(stream, RELAY_SUBSCRIPTION_LIMITS.maxEventBytes)) {
			events.push(event);
		}
		expect(events).toEqual(['{"ok":true}', '{"ok":2}']);
	});
});
