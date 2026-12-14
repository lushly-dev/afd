/**
 * @fileoverview Regression test: when `outgoing.write(doneFrame)` returns `false` on upstream
 * completion, `armFinishEviction()` runs immediately after `outgoing.end()` so a paused client
 * socket is destroyed and its stream slot released within 2 s rather than waiting until the
 * 15-minute stream lifetime expires.
 */

import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SUBSCRIPTION_ID_META_KEY } from './message.js';
import { createRelaySubscriptions, streamSubscription } from './subscriptions.js';

class BackpressuredDoneResponse extends EventEmitter {
	headersSent = false;
	writableEnded = false;
	writableFinished = false;
	destroyed = false;
	private writes = 0;
	writeHead() {
		this.headersSent = true;
		return this;
	}
	flushHeaders() {}
	write() {
		this.writes++;
		// Ack flushes; completion frame hits backpressure.
		return this.writes === 1;
	}
	end() {
		this.writableEnded = true;
		return this;
	}
	destroy() {
		this.destroyed = true;
		this.emit('close');
		return this;
	}
}

afterEach(() => {
	vi.useRealTimers();
});

describe('streamSubscription backpressured completion finish eviction', () => {
	it('evicts a backpressured completion response within 2 s instead of holding its slot until stream lifetime', async () => {
		vi.useFakeTimers();
		const subscriptions = createRelaySubscriptions();
		const stub = new BackpressuredDoneResponse();
		const encoder = new TextEncoder();
		const ack = JSON.stringify({
			jsonrpc: '2.0',
			method: 'notifications/subscriptions/acknowledged',
			params: {
				notifications: { resourceSubscriptions: ['notes://state/workspace'] },
				_meta: { [SUBSCRIPTION_ID_META_KEY]: 'done-bp-1' },
			},
		});
		const done = JSON.stringify({
			jsonrpc: '2.0',
			id: 'done-bp-1',
			result: {
				resultType: 'complete',
				_meta: { [SUBSCRIPTION_ID_META_KEY]: 'done-bp-1' },
			},
		});
		const sseBody = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(`data: ${ack}\n\n`));
				controller.enqueue(encoder.encode(`data: ${done}\n\n`));
				controller.close();
			},
		});

		const run = streamSubscription({
			outgoing: stub as unknown as ServerResponse,
			instanceName: 'work',
			instanceUrl: 'http://127.0.0.1:1/mcp',
			person: 'usr_bea',
			sessionId: 'sid_bea_1',
			scope: { workspace: 'acme' },
			requestId: 'done-bp-1',
			requestedUris: ['notes://state/workspace'],
			rebuilt: { body: '{}', method: 'subscriptions/listen' },
			headers: {},
			answerHeaders: {},
			fetcher: (async () =>
				new Response(sseBody, {
					status: 200,
					headers: { 'content-type': 'text/event-stream' },
				})) as typeof fetch,
			clock: () => Date.now(),
			// Long 15-minute lifetime: eviction MUST happen via the 2 s finish timer, not lifetime expiry.
			deadlineAt: Date.now() + 900_000,
			ackTimeoutMs: 5_000,
			subscriptions,
			revalidate: async () => ({ ok: true }),
			writeRefusal: () => {},
			writeEmpty: () => {},
			// Mirrors route.ts's `drained`: waits on `drain`, `close`, or `signal` abort.
			drained: (out, signal) =>
				new Promise<void>((resolve) => {
					if (out.destroyed || signal.aborted) {
						resolve();
						return;
					}
					const finish = () => {
						out.off('drain', finish);
						out.off('close', finish);
						signal.removeEventListener('abort', finish);
						resolve();
					};
					out.once('drain', finish);
					out.once('close', finish);
					signal.addEventListener('abort', finish, { once: true });
				}),
		});

		let settled = false;
		void run.then(() => {
			settled = true;
		});

		await vi.advanceTimersByTimeAsync(2_100);
		expect(stub.destroyed).toBe(true);
		expect(settled).toBe(true);
		expect(await run).toEqual({ status: 200 });
		expect(subscriptions.activeCount).toBe(0);
	});
});
