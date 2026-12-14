/**
 * @fileoverview Regression test: `sseEventsByLimit` enforces the exact 64 KiB per-event limit
 * identically for unsplit `\r\n` and chunk-split `\r` + `\n` terminators.
 */

import { describe, expect, it } from 'vitest';
import { RELAY_SUBSCRIPTION_LIMITS, sseEventsByLimit } from './subscriptions.js';

async function collectEvents(chunks: readonly string[], maxEventBytes: number): Promise<string[]> {
	const encoder = new TextEncoder();
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
			controller.close();
		},
	});
	const events: string[] = [];
	for await (const event of sseEventsByLimit(stream, maxEventBytes)) {
		events.push(event);
	}
	return events;
}

describe('sseEventsByLimit split CRLF boundary', () => {
	it('charges split CRLF bytes to the terminating event identically to unsplit CRLF', async () => {
		const limit = RELAY_SUBSCRIPTION_LIMITS.maxEventBytes;
		const exactPayload = 'a'.repeat(limit - 10);
		const exactRaw = `data: ${exactPayload}\r\n\r\n`;
		expect(Buffer.byteLength(exactRaw)).toBe(limit);

		expect(await collectEvents([exactRaw], limit)).toEqual([exactPayload]);
		expect(await collectEvents([exactRaw.slice(0, -1), `\n${exactRaw}`], limit)).toEqual([
			exactPayload,
			exactPayload,
		]);

		const overPayload = 'b'.repeat(limit - 9);
		const overRaw = `data: ${overPayload}\r\n\r\n`;
		expect(Buffer.byteLength(overRaw)).toBe(limit + 1);
		await expect(collectEvents([overRaw], limit)).rejects.toThrow(/byte limit/i);
		await expect(collectEvents([overRaw.slice(0, -1), '\n'], limit)).rejects.toThrow(/byte limit/i);
	});
});
