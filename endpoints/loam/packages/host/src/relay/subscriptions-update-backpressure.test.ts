/**
 * @fileoverview Regression test: when an acknowledged stream is backpressured on an update write
 * (`outgoing.write(updateFrame)` returns `false`) and its lifetime expires (or is revoked/closed),
 * `terminate` destroys the stalled response instead of buffering a graceful completion frame and
 * leaking the socket after releasing the slot.
 */

import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { SUBSCRIPTION_ID_META_KEY } from './message.js';
import { createRelaySubscriptions, streamSubscription } from './subscriptions.js';

describe('streamSubscription backpressured update write eviction', () => {
	it('destroys a stream backpressured on updateFrame when lifetime expires without buffering another write', async () => {
		const subscriptions = createRelaySubscriptions({
			maxStreamsPerSession: 1,
			maxStreamsPerPerson: 1,
		});
		let now = 1_700_000_000_000;
		let destroyed = false;
		let writesAfterBackpressure = 0;
		let ended = false;
		let writeCount = 0;

		class BackpressuredUpdateResponse extends EventEmitter {
			headersSent = false;
			writableEnded = false;
			writableFinished = false;
			writableNeedDrain = false;
			get destroyed() {
				return destroyed;
			}
			writeHead() {
				this.headersSent = true;
				return this;
			}
			flushHeaders() {}
			write() {
				writeCount++;
				if (writeCount === 1) {
					// Ack frame flushes immediately.
					return true;
				}
				if (writeCount === 2) {
					// Update frame hits backpressure.
					this.writableNeedDrain = true;
					return false;
				}
				writesAfterBackpressure++;
				return false;
			}
			end() {
				ended = true;
				this.writableEnded = true;
				return this;
			}
			destroy() {
				destroyed = true;
				this.emit('close');
				return this;
			}
		}

		const outgoing = new BackpressuredUpdateResponse() as unknown as ServerResponse;
		const encoder = new TextEncoder();
		const ack = JSON.stringify({
			jsonrpc: '2.0',
			method: 'notifications/subscriptions/acknowledged',
			params: {
				notifications: { resourceSubscriptions: ['notes://state/workspace'] },
				_meta: { [SUBSCRIPTION_ID_META_KEY]: 'bp-upd-1' },
			},
		});
		const update = JSON.stringify({
			jsonrpc: '2.0',
			method: 'notifications/resources/updated',
			params: {
				uri: 'notes://state/workspace',
				_meta: { [SUBSCRIPTION_ID_META_KEY]: 'bp-upd-1' },
			},
		});

		const sseBody = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(`data: ${ack}\n\n`));
				controller.enqueue(encoder.encode(`data: ${update}\n\n`));
				// Keep upstream open while client is stalled on updateFrame.
			},
		});

		const expireTimer = setTimeout(() => {
			now += 200;
		}, 40);

		try {
			const result = await streamSubscription({
				outgoing,
				instanceName: 'work',
				instanceUrl: 'http://127.0.0.1:1/mcp',
				person: 'usr_bea',
				sessionId: 'sid_bea_1',
				scope: { workspace: 'acme' },
				requestId: 'bp-upd-1',
				requestedUris: ['notes://state/workspace'],
				rebuilt: { body: '{}', method: 'subscriptions/listen' },
				headers: {},
				answerHeaders: {},
				fetcher: (async () =>
					new Response(sseBody, {
						status: 200,
						headers: { 'content-type': 'text/event-stream' },
					})) as typeof fetch,
				clock: () => now,
				deadlineAt: now + 80,
				ackTimeoutMs: 5_000,
				subscriptions,
				revalidate: async () => ({ ok: true }),
				writeRefusal: () => {},
				writeEmpty: () => {},
				drained: (_out, signal) =>
					new Promise<void>((resolve) => {
						if (signal.aborted) {
							resolve();
							return;
						}
						signal.addEventListener('abort', () => resolve(), { once: true });
					}),
			});
			expect(result).toEqual({ status: 200 });
			expect(destroyed).toBe(true);
			expect(ended).toBe(false);
			expect(writesAfterBackpressure).toBe(0);
			expect(subscriptions.activeCount).toBe(0);
		} finally {
			clearTimeout(expireTimer);
		}
	});
});
