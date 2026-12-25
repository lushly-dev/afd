import type { HandoffResult } from '@lushly-dev/afd-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sseHandler, websocketHandler } from './handlers.js';

/** Opens on the next tick, and delivers what a test hands to `onmessage`. */
class FakeSource {
	static last: FakeSource;
	onopen: (() => void) | null = null;
	onmessage: ((event: { data: string }) => void) | null = null;
	constructor() {
		FakeSource.last = this;
		queueMicrotask(() => this.onopen?.());
	}
	close() {}
}

const handoff = (protocol: string): HandoffResult => ({
	protocol,
	endpoint: 'http://localhost/events',
});

/** Every value a listener that throws on its first message is given for one message. */
async function deliveries(global: string, handler: typeof websocketHandler, protocol: string) {
	vi.stubGlobal(global, FakeSource);
	const received: unknown[] = [];
	await handler(handoff(protocol), {
		onMessage: (message) => {
			received.push(message);
			if (received.length === 1) throw new Error('listener failed');
		},
	});
	try {
		FakeSource.last.onmessage?.({ data: '{"id":1}' });
	} catch {
		// What becomes of the listener's error is not under test.
	}
	return received;
}

describe('a message whose listener throws', () => {
	afterEach(() => vi.unstubAllGlobals());

	it('is delivered once over WebSocket', async () => {
		expect(
			await deliveries('WebSocket', websocketHandler, 'websocket'),
			'the message was delivered again as raw text'
		).toEqual([{ id: 1 }]);
	});

	it('is delivered once over EventSource', async () => {
		expect(
			await deliveries('EventSource', sseHandler, 'sse'),
			'the message was delivered again as raw text'
		).toEqual([{ id: 1 }]);
	});

	it.each([
		['WebSocket', websocketHandler, 'websocket'],
		['EventSource', sseHandler, 'sse'],
	] as const)('its error leaves the %s handler', async (global, handler, protocol) => {
		vi.stubGlobal(global, FakeSource);
		const onError = vi.fn();
		const onMessage = vi.fn().mockImplementationOnce(() => {
			throw new Error('listener failed');
		});
		const connection = await handler(handoff(protocol), { onMessage, onError });
		expect(() => FakeSource.last.onmessage?.({ data: '{"id":1}' })).toThrow('listener failed');
		expect(onError).not.toHaveBeenCalled();
		expect(connection.state).toBe('connected');
	});
});

it('text that is not JSON is delivered once, as it came', async () => {
	vi.stubGlobal('WebSocket', FakeSource);
	const received: unknown[] = [];
	await websocketHandler(handoff('websocket'), { onMessage: (message) => received.push(message) });
	FakeSource.last.onmessage?.({ data: 'plain' });
	vi.unstubAllGlobals();
	expect(received).toEqual(['plain']);
});
