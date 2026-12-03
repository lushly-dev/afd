import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createMemoryDatabase } from '@lushly-dev/violet-core/engine';
import type { Webhook, WebhookEvent } from '@lushly-dev/violet-core/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebhookDispatcher } from './dispatcher.js';
import type { PinnedWebhookTransport, PinnedWebhookTransportRequest } from './pinned-request.js';

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

const okTransport = (status = 200): PinnedWebhookTransport =>
	vi.fn(async () => ({ status, redirected: status >= 300 && status < 400 }));

const event: WebhookEvent = {
	id: 'evt_1',
	type: 'token.added',
	timestamp: '2026-01-01T00:00:00.000Z',
	data: { nodeId: 'xbox', tokenId: 'color.primary', value: '#fff' },
};

function makeWebhook(id: string, overrides: Partial<Webhook> = {}): Webhook {
	return {
		id,
		url: `https://${id}.example.com/hook`,
		secret: 'a-sufficiently-long-secret',
		events: ['token.added'],
		active: true,
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z',
		...overrides,
	};
}

/** One delivery to the first stored webhook, through the dispatcher's own delivery path */
async function deliverOnce(
	dispatcher: WebhookDispatcher,
	db: ReturnType<typeof createMemoryDatabase>,
): Promise<string> {
	const [webhook] = await db.listWebhooks();
	if (!webhook) throw new Error('store a webhook first');
	const { deliveryId } = await dispatcher.sendTestPing(webhook.id);
	if (!deliveryId) throw new Error('no delivery was recorded');
	return deliveryId;
}

describe('WebhookDispatcher', () => {
	let db: ReturnType<typeof createMemoryDatabase>;

	beforeEach(() => {
		db = createMemoryDatabase();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
	});

	describe('SSRF protection', () => {
		it('refuses to deliver when the host now resolves to a private address (DNS rebinding)', async () => {
			await db.createWebhook(makeWebhook('wh_1'));
			const transportMock = okTransport(200);
			const dispatcher = new WebhookDispatcher({
				db,
				transport: transportMock,
				lookup: async () => [{ address: '169.254.169.254', family: 4 }],
			});

			const deliveryId = await deliverOnce(dispatcher, db);

			expect(transportMock).not.toHaveBeenCalled();
			const delivery = await db.getDelivery(deliveryId);
			expect(delivery?.status).toBeNull();
			expect(delivery?.response).toMatch(/^Blocked:/);
		});

		it('re-resolves DNS before every attempt, not just the first', async () => {
			await db.createWebhook(makeWebhook('wh_1'));
			let rebound = false;
			const lookup = vi.fn(async () =>
				rebound ? [{ address: '10.0.0.7', family: 4 }] : [{ address: '93.184.216.34', family: 4 }],
			);
			const transportMock = okTransport(500);
			const dispatcher = new WebhookDispatcher({ db, transport: transportMock, lookup });

			const deliveryId = await deliverOnce(dispatcher, db);
			expect(transportMock).toHaveBeenCalledTimes(1);

			rebound = true;
			const retry = await dispatcher.retryDelivery(deliveryId);

			expect(lookup).toHaveBeenCalledTimes(2);
			expect(transportMock).toHaveBeenCalledTimes(1);
			expect(retry.success).toBe(false);
			expect(retry.response).toMatch(/^Blocked:/);
		});

		it('passes validated pinned addresses and lookup to the transport on every public delivery', async () => {
			await db.createWebhook(makeWebhook('wh_1'));
			let seenRequest: PinnedWebhookTransportRequest | undefined;
			const transportMock = vi.fn(async (req: PinnedWebhookTransportRequest) => {
				seenRequest = req;
				return { status: 200, redirected: false };
			});
			const dispatcher = new WebhookDispatcher({
				db,
				transport: transportMock,
				lookup: publicLookup,
			});

			await deliverOnce(dispatcher, db);

			expect(transportMock).toHaveBeenCalledTimes(1);
			expect(seenRequest?.addresses).toEqual([{ address: '93.184.216.34', family: 4 }]);
			expect(typeof seenRequest?.lookup).toBe('function');
		});

		it('refuses to deliver to a webhook whose stored URL is a private literal', async () => {
			await db.createWebhook(makeWebhook('wh_1', { url: 'https://192.168.1.5/hook' }));
			const transportMock = okTransport(200);
			const dispatcher = new WebhookDispatcher({
				db,
				transport: transportMock,
				lookup: publicLookup,
			});

			await deliverOnce(dispatcher, db);

			expect(transportMock).not.toHaveBeenCalled();
		});

		it('allows private destinations only with the explicit allowPrivate option', async () => {
			await db.createWebhook(makeWebhook('wh_1', { url: 'https://192.168.1.5/hook' }));
			const transportMock = okTransport(204);
			const dispatcher = new WebhookDispatcher({
				db,
				transport: transportMock,
				allowPrivate: true,
			});

			await deliverOnce(dispatcher, db);

			expect(transportMock).toHaveBeenCalledTimes(1);
		});

		it('allows private destinations when VIOLET_WEBHOOK_ALLOW_PRIVATE=1', async () => {
			vi.stubEnv('VIOLET_WEBHOOK_ALLOW_PRIVATE', '1');
			await db.createWebhook(makeWebhook('wh_1', { url: 'https://192.168.1.5/hook' }));
			const transportMock = okTransport(204);
			const dispatcher = new WebhookDispatcher({ db, transport: transportMock });

			await deliverOnce(dispatcher, db);

			expect(transportMock).toHaveBeenCalledTimes(1);
		});

		it('keeps delivering to explicit dev loopback hosts without DNS checks', async () => {
			await db.createWebhook(makeWebhook('wh_1', { url: 'http://localhost:9999/hook' }));
			const lookup = vi.fn(publicLookup);
			const transportMock = okTransport(200);
			const dispatcher = new WebhookDispatcher({ db, transport: transportMock, lookup });

			await deliverOnce(dispatcher, db);

			expect(transportMock).toHaveBeenCalledTimes(1);
			expect(lookup).not.toHaveBeenCalled();
		});

		it('does not follow redirects and records a 3xx as a failed delivery', async () => {
			await db.createWebhook(makeWebhook('wh_1'));
			const transportMock = okTransport(302);
			const dispatcher = new WebhookDispatcher({
				db,
				transport: transportMock,
				lookup: publicLookup,
			});

			const deliveryId = await deliverOnce(dispatcher, db);

			expect(transportMock).toHaveBeenCalledTimes(1);

			const delivery = await db.getDelivery(deliveryId);
			expect(delivery?.status).toBe(302);
			expect(delivery?.deliveredAt).toBeUndefined();
			expect(delivery?.response).toContain('Redirect not followed');
			expect(delivery?.nextRetryAt).toBeDefined(); // scheduled for retry like any failure
		});
	});

	describe('response handling', () => {
		it('never persists the target response body', async () => {
			const server = createServer((_req, res) => {
				res.writeHead(500);
				res.end('INTERNAL-SECRET-BODY stack trace ...');
			});
			await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
			const port = (server.address() as AddressInfo).port;

			try {
				await db.createWebhook(makeWebhook('wh_1', { url: `http://127.0.0.1:${port}/hook` }));
				const dispatcher = new WebhookDispatcher({ db });

				const deliveryId = await deliverOnce(dispatcher, db);

				const delivery = await db.getDelivery(deliveryId);
				expect(delivery?.status).toBe(500);
				expect(delivery?.response).toBe('HTTP 500');
				expect(JSON.stringify(delivery)).not.toContain('INTERNAL-SECRET-BODY');
			} finally {
				await new Promise<void>((resolve, reject) =>
					server.close((err) => (err ? reject(err) : resolve())),
				);
			}
		});

		it('discards the response body without storing it on success', async () => {
			const server = createServer((_req, res) => {
				res.writeHead(200);
				res.end('should not be stored');
			});
			await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
			const port = (server.address() as AddressInfo).port;

			try {
				await db.createWebhook(makeWebhook('wh_1', { url: `http://127.0.0.1:${port}/hook` }));
				const dispatcher = new WebhookDispatcher({ db });

				const deliveryId = await deliverOnce(dispatcher, db);

				const delivery = await db.getDelivery(deliveryId);
				expect(delivery?.status).toBe(200);
				expect(delivery?.response).toBeUndefined();
				expect(delivery?.deliveredAt).toBeDefined();
				expect(JSON.stringify(delivery)).not.toContain('should not be stored');
			} finally {
				await new Promise<void>((resolve, reject) =>
					server.close((err) => (err ? reject(err) : resolve())),
				);
			}
		});

		it('stores only a short generic error for network failures', async () => {
			await db.createWebhook(makeWebhook('wh_1'));
			const transportMock = vi.fn(async () => {
				throw Object.assign(new TypeError('fetch failed to 10.1.2.3:5432 internal detail'), {
					cause: { code: 'ECONNREFUSED' },
				});
			});
			const dispatcher = new WebhookDispatcher({
				db,
				transport: transportMock,
				lookup: publicLookup,
			});

			const deliveryId = await deliverOnce(dispatcher, db);

			const delivery = await db.getDelivery(deliveryId);
			expect(delivery?.status).toBeNull();
			expect(delivery?.response).toBe('Network error (ECONNREFUSED)');
		});
	});

	describe('timeouts', () => {
		it('clears the timeout timer when the request rejects', async () => {
			vi.useFakeTimers();
			await db.createWebhook(makeWebhook('wh_1'));
			const transportMock = vi.fn(async () => {
				throw new TypeError('fetch failed');
			});
			const dispatcher = new WebhookDispatcher({
				db,
				transport: transportMock,
				lookup: publicLookup,
			});

			await deliverOnce(dispatcher, db);

			expect(vi.getTimerCount()).toBe(0);
		});

		it('clears the timeout timer after a successful response', async () => {
			vi.useFakeTimers();
			await db.createWebhook(makeWebhook('wh_1'));
			const transportMock = okTransport(200);
			const dispatcher = new WebhookDispatcher({
				db,
				transport: transportMock,
				lookup: publicLookup,
			});

			await deliverOnce(dispatcher, db);

			expect(vi.getTimerCount()).toBe(0);
		});

		it('aborts a hung request after the timeout and records a timeout error', async () => {
			vi.useFakeTimers();
			await db.createWebhook(makeWebhook('wh_1'));
			const transportMock = vi.fn(
				(req: PinnedWebhookTransportRequest) =>
					new Promise<{ status: number; redirected: boolean }>((_resolve, reject) => {
						req.signal?.addEventListener('abort', () =>
							reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
						);
					}),
			);
			const dispatcher = new WebhookDispatcher({
				db,
				transport: transportMock,
				lookup: publicLookup,
				requestTimeout: 1_000,
			});

			const pending = deliverOnce(dispatcher, db);
			await vi.advanceTimersByTimeAsync(1_000);
			const deliveryId = await pending;

			const delivery = await db.getDelivery(deliveryId);
			expect(delivery?.response).toBe('Request timed out');
			expect(vi.getTimerCount()).toBe(0);
		});

		it('unrefs its timers so they cannot keep the process alive', async () => {
			await db.createWebhook(makeWebhook('wh_1'));
			const unref = vi.fn();
			const realSetTimeout = globalThis.setTimeout;
			const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
				fn: () => void,
				ms?: number,
			) => {
				const t = realSetTimeout(fn, ms);
				const originalUnref = t.unref.bind(t);
				t.unref = () => {
					unref();
					return originalUnref();
				};
				return t;
			}) as unknown as typeof setTimeout);
			const dispatcher = new WebhookDispatcher({
				db,
				transport: okTransport(200),
				lookup: publicLookup,
			});

			await deliverOnce(dispatcher, db);
			spy.mockRestore();

			expect(unref).toHaveBeenCalled();
		});
	});

	describe('retry schedule', () => {
		it('uses every delay (including 12h) and stops after 6 attempts, clearing nextRetryAt', async () => {
			await db.createWebhook(makeWebhook('wh_1'));
			const transportMock = okTransport(500);
			const dispatcher = new WebhookDispatcher({
				db,
				transport: transportMock,
				lookup: publicLookup,
			});

			const deliveryId = await deliverOnce(dispatcher, db);

			const expectedDelays = [60_000, 300_000, 1_800_000, 7_200_000, 43_200_000];
			for (let attempt = 1; attempt <= 5; attempt++) {
				const delivery = await db.getDelivery(deliveryId);
				expect(delivery?.attempts).toBe(attempt);
				const delay = new Date(delivery?.nextRetryAt as string).getTime() - Date.now();
				expect(Math.abs(delay - expectedDelays[attempt - 1])).toBeLessThan(5_000);
				await dispatcher.retryDelivery(deliveryId);
			}

			const final = await db.getDelivery(deliveryId);
			expect(final?.attempts).toBe(6);
			expect(final?.nextRetryAt).toBeUndefined();
			expect(await db.getPendingDeliveries()).toHaveLength(0);
			expect(await db.listDeliveries({ status: 'failed' })).toHaveLength(1);
		});

		it('counts network failures (no status) as failed once retries are exhausted', async () => {
			await db.createWebhook(makeWebhook('wh_1'));
			const dispatcher = new WebhookDispatcher({
				db,
				transport: vi.fn(async () => {
					throw new TypeError('fetch failed');
				}),
				lookup: publicLookup,
			});

			const deliveryId = await deliverOnce(dispatcher, db);
			for (let i = 0; i < 5; i++) await dispatcher.retryDelivery(deliveryId);

			expect(await db.listDeliveries({ status: 'failed' })).toHaveLength(1);
		});

		it('clears a stale error string once a retry succeeds', async () => {
			await db.createWebhook(makeWebhook('wh_1'));
			let status = 500;
			const transportMock = vi.fn(async () => ({ status, redirected: false }));
			const dispatcher = new WebhookDispatcher({
				db,
				transport: transportMock,
				lookup: publicLookup,
			});

			const deliveryId = await deliverOnce(dispatcher, db);
			expect((await db.getDelivery(deliveryId))?.response).toBe('HTTP 500');

			status = 200;
			await dispatcher.retryDelivery(deliveryId);

			const delivery = await db.getDelivery(deliveryId);
			expect(delivery?.response).toBeUndefined();
			expect(delivery?.nextRetryAt).toBeUndefined();
			expect(delivery?.deliveredAt).toBeDefined();
		});

		it('limits in-flight deliveries in a sweep to the configured cap (default 5)', async () => {
			for (let i = 0; i < 12; i++) {
				await db.createWebhook(makeWebhook(`wh_${i}`));
				await db.createDelivery({
					id: `del_${i}`,
					webhookId: `wh_${i}`,
					eventType: 'token.added',
					payload: JSON.stringify(event),
					status: 500,
					attempts: 1,
					nextRetryAt: '2020-01-01T00:00:00.000Z',
					createdAt: '2020-01-01T00:00:00.000Z',
				});
			}

			let inFlight = 0;
			let maxInFlight = 0;
			const transportMock = vi.fn(async () => {
				inFlight++;
				maxInFlight = Math.max(maxInFlight, inFlight);
				await new Promise((resolve) => setTimeout(resolve, 5));
				inFlight--;
				return { status: 200, redirected: false };
			});
			const dispatcher = new WebhookDispatcher({
				db,
				transport: transportMock,
				lookup: publicLookup,
			});

			expect(await dispatcher.processRetries()).toBe(12);
			expect(transportMock).toHaveBeenCalledTimes(12);
			expect(maxInFlight).toBeLessThanOrEqual(5);
			expect(maxInFlight).toBeGreaterThan(1);
		});

		it('processRetries does not double-deliver when sweeps overlap', async () => {
			await db.createWebhook(makeWebhook('wh_1'));
			await db.createDelivery({
				id: 'del_due',
				webhookId: 'wh_1',
				eventType: 'token.added',
				payload: JSON.stringify(event),
				status: 500,
				attempts: 1,
				nextRetryAt: '2020-01-01T00:00:00.000Z',
				createdAt: '2020-01-01T00:00:00.000Z',
			});
			let release: () => void = () => {};
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const transportMock = vi.fn(async () => {
				await gate;
				return { status: 200, redirected: false };
			});
			const dispatcher = new WebhookDispatcher({
				db,
				transport: transportMock,
				lookup: publicLookup,
			});

			const first = dispatcher.processRetries();
			const second = dispatcher.processRetries();
			await new Promise((resolve) => setTimeout(resolve, 10));
			release();
			const [a, b] = await Promise.all([first, second]);

			expect(transportMock).toHaveBeenCalledTimes(1);
			expect(a + b).toBe(1);
		});

		it('auto-retry swallows sweep errors instead of raising unhandled rejections', async () => {
			vi.useFakeTimers();
			const failingDb = createMemoryDatabase();
			failingDb.getPendingDeliveries = async () => {
				throw new Error('db down');
			};
			const unhandled = vi.fn();
			process.on('unhandledRejection', unhandled);

			const dispatcher = new WebhookDispatcher({
				db: failingDb,
				autoRetry: true,
				retryInterval: 1_000,
			});
			await vi.advanceTimersByTimeAsync(3_500);
			dispatcher.stop();
			await vi.advanceTimersByTimeAsync(0);
			process.off('unhandledRejection', unhandled);

			expect(unhandled).not.toHaveBeenCalled();
		});

		it('stop() clears the auto-retry timer', () => {
			vi.useFakeTimers();
			const dispatcher = new WebhookDispatcher({ db, autoRetry: true, retryInterval: 1_000 });
			expect(vi.getTimerCount()).toBe(1);
			dispatcher.stop();
			expect(vi.getTimerCount()).toBe(0);
		});
	});
});
