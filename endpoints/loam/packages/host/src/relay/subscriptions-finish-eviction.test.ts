/**
 * @fileoverview Regression test: `streamSubscription` arms finish eviction on EVERY acknowledged
 * exit path (upstream completion, upstream EOF, and revoke) so a client that stops reading after
 * `end()` cannot hold open sockets outside the stream caps.
 */

import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SUBSCRIPTION_ID_META_KEY } from './message.js';
import { createRelaySubscriptions, streamSubscription } from './subscriptions.js';

class StalledEndResponse extends EventEmitter {
	headersSent = false;
	writableEnded = false;
	writableFinished = false;
	writableNeedDrain = false;
	destroyed = false;
	writeHead() {
		this.headersSent = true;
		return this;
	}
	flushHeaders() {}
	write() {
		return true;
	}
	end() {
		// Deliberately never sets writableFinished or emits 'finish', modeling a paused client socket.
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

describe('streamSubscription finish eviction timer', () => {
	it('destroys a stalled response after upstream EOF, upstream completion, and revoke', async () => {
		vi.useFakeTimers();
		const subscriptions = createRelaySubscriptions();
		const encoder = new TextEncoder();

		const runCase = async (mode: 'eof' | 'complete' | 'revoke') => {
			const stub = new StalledEndResponse();
			const ack = JSON.stringify({
				jsonrpc: '2.0',
				method: 'notifications/subscriptions/acknowledged',
				params: {
					notifications: { resourceSubscriptions: ['notes://state/workspace'] },
					_meta: { [SUBSCRIPTION_ID_META_KEY]: `evict-${mode}` },
				},
			});
			const done = JSON.stringify({
				jsonrpc: '2.0',
				id: `evict-${mode}`,
				result: {
					resultType: 'complete',
					_meta: { [SUBSCRIPTION_ID_META_KEY]: `evict-${mode}` },
				},
			});

			let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
			const sseBody = new ReadableStream<Uint8Array>({
				start(controller) {
					streamController = controller;
					controller.enqueue(encoder.encode(`data: ${ack}\n\n`));
					if (mode === 'complete') {
						controller.enqueue(encoder.encode(`data: ${done}\n\n`));
						controller.close();
					} else if (mode === 'eof') {
						controller.close();
					}
				},
			});

			const run = streamSubscription({
				outgoing: stub as unknown as ServerResponse,
				instanceName: 'work',
				instanceUrl: 'http://127.0.0.1:1/mcp',
				person: 'usr_bea',
				sessionId: 'sid_bea_1',
				scope: { workspace: 'acme' },
				requestId: `evict-${mode}`,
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
				deadlineAt: Date.now() + 60_000,
				ackTimeoutMs: 5_000,
				subscriptions,
				revalidate: async () => ({ ok: true }),
				writeRefusal: () => {},
				writeEmpty: () => {},
				drained: async () => {},
			});

			if (mode === 'revoke') {
				await vi.waitFor(() => expect(stub.headersSent).toBe(true));
				subscriptions.revoke({ person: 'usr_bea' });
				streamController?.close();
			}

			expect(await run).toEqual({ status: 200 });
			expect(subscriptions.activeCount).toBe(0);
			expect(stub.writableEnded).toBe(true);
			expect(stub.destroyed).toBe(false);

			// Advance past the 2 s graceful-finish eviction timer: stalled socket MUST be destroyed.
			await vi.advanceTimersByTimeAsync(2_050);
			expect(stub.destroyed).toBe(true);
		};

		await runCase('complete');
		await runCase('eof');
		await runCase('revoke');
	});
});
