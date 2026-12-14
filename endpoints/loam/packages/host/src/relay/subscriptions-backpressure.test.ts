/**
 * @fileoverview Regression test: a backpressured final completion response that does not drain
 * before `deadlineAt` destroys the outgoing response and frees its stream slot.
 */

import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { SUBSCRIPTION_ID_META_KEY } from './message.js';
import { createRelaySubscriptions, streamSubscription } from './subscriptions.js';

describe('streamSubscription backpressure deadline', () => {
	it('destroys a backpressured completion response and frees its slot when lifetime expires', async () => {
		const subscriptions = createRelaySubscriptions({
			maxStreamsPerSession: 1,
			maxStreamsPerPerson: 1,
		});
		let now = 1_700_000_000_000;
		let destroyed = false;
		let writeCount = 0;

		class StubResponse extends EventEmitter {
			headersSent = false;
			writableEnded = false;
			writableFinished = false;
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
				return writeCount === 1;
			}
			end() {
				this.writableEnded = true;
				return this;
			}
			destroy() {
				destroyed = true;
				this.emit('close');
				return this;
			}
		}

		const outgoing = new StubResponse() as unknown as ServerResponse;
		const encoder = new TextEncoder();
		const ack = JSON.stringify({
			jsonrpc: '2.0',
			method: 'notifications/subscriptions/acknowledged',
			params: {
				notifications: { resourceSubscriptions: ['notes://state/workspace'] },
				_meta: { [SUBSCRIPTION_ID_META_KEY]: 'bp-1' },
			},
		});
		const done = JSON.stringify({
			jsonrpc: '2.0',
			id: 'bp-1',
			result: {
				resultType: 'complete',
				_meta: { [SUBSCRIPTION_ID_META_KEY]: 'bp-1' },
			},
		});

		const sseBody = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(`data: ${ack}\n\n`));
				controller.enqueue(encoder.encode(`data: ${done}\n\n`));
				controller.close();
			},
		});

		let drainedAborted = false;
		const expireTimer = setTimeout(() => {
			now += 200;
		}, 40);
		let guardTimer: ReturnType<typeof setTimeout> | undefined;

		try {
			const run = streamSubscription({
				outgoing,
				instanceName: 'work',
				instanceUrl: 'http://127.0.0.1:1/mcp',
				person: 'usr_bea',
				sessionId: 'sid_bea_1',
				scope: { workspace: 'acme' },
				requestId: 'bp-1',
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
							drainedAborted = true;
							resolve();
							return;
						}
						signal.addEventListener(
							'abort',
							() => {
								drainedAborted = true;
								resolve();
							},
							{ once: true }
						);
					}),
			});
			const result = await Promise.race([
				run,
				new Promise<never>((_resolve, reject) => {
					guardTimer = setTimeout(
						() => reject(new Error('Backpressured completion outlived deadlineAt')),
						500
					);
				}),
			]);
			expect(result).toEqual({ status: 200 });
			expect(destroyed).toBe(true);
			expect(drainedAborted).toBe(true);
			expect(subscriptions.activeCount).toBe(0);
		} finally {
			clearTimeout(expireTimer);
			if (guardTimer !== undefined) clearTimeout(guardTimer);
		}
	});
});
