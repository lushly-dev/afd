import { createServer } from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { createMemoryDatabase } from '@lushly-dev/violet-core/engine';
import type { Webhook } from '@lushly-dev/violet-core/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebhookDispatcher } from './dispatcher.js';
import { createPinnedLookup, describeWebhookError, postPinnedWebhook } from './pinned-request.js';
import { assertWebhookUrlSafe } from './url-policy.js';

function makeWebhook(overrides: Partial<Webhook> = {}): Webhook {
	return {
		id: 'wh_rebind',
		url: 'https://rebind.example.test/hook',
		secret: 'a-sufficiently-long-secret',
		events: ['token.added'],
		active: true,
		createdAt: '2026-12-02T00:00:00.000Z',
		updatedAt: '2026-12-02T00:00:00.000Z',
		...overrides,
	};
}

function callLookup(
	lookup: ReturnType<typeof createPinnedLookup>,
	hostname: string,
	options: { all?: boolean; family?: number } = {},
) {
	return new Promise<{
		err: NodeJS.ErrnoException | null;
		address: string | Array<{ address: string; family: number }>;
		family?: number;
	}>((resolve) => {
		lookup(hostname, options, (err, address, family) => {
			resolve({ err, address, family });
		});
	});
}

describe('DNS-pinned webhook transport (#3798)', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe('assertWebhookUrlSafe', () => {
		it('returns the validated DNS addresses so the transport can pin them', async () => {
			const res = await assertWebhookUrlSafe('https://hooks.example.test/v1', {
				lookup: async () => [
					{ address: '93.184.216.34', family: 4 },
					{ address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
				],
			});
			expect(res.ok).toBe(true);
			if (res.ok) {
				expect(res.addresses).toEqual([
					{ address: '93.184.216.34', family: 4 },
					{ address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
				]);
			}
		});

		it('returns the literal IP address as pinned for public IP URLs', async () => {
			const res = await assertWebhookUrlSafe('https://93.184.216.34/hook');
			expect(res.ok).toBe(true);
			if (res.ok) {
				expect(res.addresses).toEqual([{ address: '93.184.216.34', family: 4 }]);
			}
		});
	});

	describe('createPinnedLookup', () => {
		it('serves only the validated addresses for the expected hostname without OS DNS', async () => {
			const lookup = createPinnedLookup('hooks.example.test', [
				{ address: '93.184.216.34', family: 4 },
				{ address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
			]);

			const all = await callLookup(lookup, 'HOOKS.EXAMPLE.TEST', { all: true });
			expect(all.err).toBeNull();
			expect(all.address).toEqual([
				{ address: '93.184.216.34', family: 4 },
				{ address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
			]);

			const v6Only = await callLookup(lookup, 'hooks.example.test', { family: 6 });
			expect(v6Only.err).toBeNull();
			expect(v6Only.address).toBe('2606:2800:220:1:248:1893:25c8:1946');
			expect(v6Only.family).toBe(6);

			const mismatch = await callLookup(lookup, 'other.example.test', { all: true });
			expect(mismatch.err?.code).toBe('ERR_WEBHOOK_HOST_MISMATCH');
		});

		it('returns ENOTFOUND when the requested family is not among pinned addresses', async () => {
			const lookup = createPinnedLookup('hooks.example.test', [
				{ address: '93.184.216.34', family: 4 },
			]);
			const v6 = await callLookup(lookup, 'hooks.example.test', { family: 6 });
			expect(v6.err?.code).toBe('ENOTFOUND');
		});

		it('refuses empty or non-public addresses as defense in depth when allowPrivate is false', () => {
			expect(() => createPinnedLookup('hooks.example.test', [])).toThrow(/at least one/);
			expect(() =>
				createPinnedLookup('hooks.example.test', [{ address: '127.0.0.1', family: 4 }]),
			).toThrow(/non-public/);
			expect(() =>
				createPinnedLookup('hooks.example.test', [{ address: '169.254.169.254', family: 4 }]),
			).toThrow(/non-public/);
		});
	});

	describe('postPinnedWebhook', () => {
		it('refuses unpinned delivery for a public hostname when addresses are omitted', async () => {
			await expect(
				postPinnedWebhook({
					url: new URL('https://hooks.example.test/v1'),
					headers: { 'Content-Type': 'application/json' },
					body: '{}',
				}),
			).rejects.toThrow(/unpinned/i);
		});

		it('rejects asynchronously (never throws synchronously) when given a non-public pinned address', async () => {
			const promise = postPinnedWebhook({
				url: new URL('https://hooks.example.test/v1'),
				addresses: [{ address: '127.0.0.1', family: 4 }],
				headers: { 'Content-Type': 'application/json' },
				body: '{}',
			});
			expect(promise).toBeInstanceOf(Promise);
			await expect(promise).rejects.toThrow(/non-public/i);
		});

		it('sends TLS ClientHello with SNI set to the original hostname while dialing the pinned IP', async () => {
			let clientHelloBytes = Buffer.alloc(0);
			const server = net.createServer((socket) => {
				socket.once('data', (chunk: Buffer) => {
					clientHelloBytes = Buffer.concat([clientHelloBytes, chunk]);
					socket.destroy();
				});
			});
			await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
			const port = (server.address() as AddressInfo).port;

			try {
				await expect(
					postPinnedWebhook({
						url: new URL(`https://sni-check.example.test:${port}/hook`),
						addresses: [{ address: '127.0.0.1', family: 4 }],
						allowPrivate: true,
						headers: { 'Content-Type': 'application/json' },
						body: '{}',
					}),
				).rejects.toThrow();

				// TLS ClientHello record starts with 0x16 (Handshake) and carries the ASCII SNI hostname
				expect(clientHelloBytes[0]).toBe(0x16);
				expect(clientHelloBytes.toString('latin1')).toContain('sni-check.example.test');
			} finally {
				await new Promise<void>((resolve, reject) =>
					server.close((err) => (err ? reject(err) : resolve())),
				);
			}
		});

		it('sends POST to a pinned address without following redirects and preserves Host', async () => {
			const seen: Array<{ host?: string; path?: string; method?: string; body: string }> = [];
			const server = createServer((req, res) => {
				const chunks: Buffer[] = [];
				req.on('data', (chunk: Buffer) => chunks.push(chunk));
				req.on('end', () => {
					seen.push({
						host: req.headers.host,
						path: req.url,
						method: req.method,
						body: Buffer.concat(chunks).toString('utf8'),
					});
					if (req.url === '/redirect') {
						res.writeHead(302, { Location: '/should-not-follow' });
						res.end('redirect body');
						return;
					}
					res.writeHead(200);
					res.end('secret response body');
				});
			});
			await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
			const port = (server.address() as AddressInfo).port;

			try {
				const ok = await postPinnedWebhook({
					url: new URL(`http://pinned-host.example.test:${port}/deliver`),
					addresses: [{ address: '127.0.0.1', family: 4 }],
					allowPrivate: true,
					headers: { 'Content-Type': 'application/json' },
					body: '{"ok":true}',
				});
				expect(ok).toEqual({ status: 200, redirected: false });

				const redir = await postPinnedWebhook({
					url: new URL(`http://pinned-host.example.test:${port}/redirect`),
					addresses: [{ address: '127.0.0.1', family: 4 }],
					allowPrivate: true,
					headers: { 'Content-Type': 'application/json' },
					body: '{"ok":true}',
				});
				expect(redir).toEqual({ status: 302, redirected: true });

				expect(seen).toHaveLength(2);
				expect(seen[0]).toEqual({
					host: `pinned-host.example.test:${port}`,
					path: '/deliver',
					method: 'POST',
					body: '{"ok":true}',
				});
				expect(seen[1]?.path).toBe('/redirect');
			} finally {
				await new Promise<void>((resolve, reject) =>
					server.close((err) => (err ? reject(err) : resolve())),
				);
			}
		});

		it('formats socket errors without exposing IP addresses', () => {
			const direct = Object.assign(new Error('connect ECONNREFUSED 198.51.100.42:443'), {
				code: 'ECONNREFUSED',
			});
			expect(describeWebhookError(direct)).toBe('Network error (ECONNREFUSED)');
			expect(describeWebhookError(direct)).not.toContain('198.51.100.42');

			const agg = new AggregateError([direct], 'all failed');
			expect(describeWebhookError(agg)).toBe('Network error (ECONNREFUSED)');
		});
	});

	describe('TOCTOU DNS rebinding protection in WebhookDispatcher', () => {
		it('connects only to the pre-checked IP and cannot reach an internal host if DNS rebinds', async () => {
			// Live internal listener on 127.0.0.1 representing the rebinding attacker's target.
			let internalConnections = 0;
			const internalServer = net.createServer((socket) => {
				internalConnections++;
				socket.destroy();
			});
			await new Promise<void>((resolve) => internalServer.listen(0, '127.0.0.1', () => resolve()));
			const port = (internalServer.address() as AddressInfo).port;

			const dialedIps: string[] = [];
			const originalConnect = net.Socket.prototype.connect;
			vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (
				this: net.Socket,
				...args: unknown[]
			) {
				this.on('lookup', (_err, address) => {
					if (typeof address === 'string') {
						dialedIps.push(address);
					}
					// Short-circuit dialing the RFC 5737 TEST-NET-2 pinned IP so the test never
					// sends external packets, while allowing any mistaken 127.0.0.1 dial to
					// reach `internalServer` and fail the assertion below.
					if (address === '198.51.100.42') {
						this.destroy(
							Object.assign(new Error('connect ECONNREFUSED 198.51.100.42'), {
								code: 'ECONNREFUSED',
							}),
						);
					}
				});
				return (originalConnect as (...a: unknown[]) => net.Socket).apply(this, args);
			});

			const fetchSpy = vi.spyOn(globalThis, 'fetch');

			// First lookup returns a public IP; any second lookup rebinds to loopback 127.0.0.1.
			let lookupCalls = 0;
			const rebindingLookup = vi.fn(async () => {
				lookupCalls++;
				return lookupCalls === 1
					? [{ address: '198.51.100.42', family: 4 }]
					: [{ address: '127.0.0.1', family: 4 }];
			});

			const db = createMemoryDatabase();
			const webhook = makeWebhook({
				id: 'wh_rebind',
				url: `https://rebind.example.test:${port}/hook`,
			});
			await db.createWebhook(webhook);

			try {
				const dispatcher = new WebhookDispatcher({
					db,
					lookup: rebindingLookup,
					requestTimeout: 2_000,
				});
				const { deliveryId } = await dispatcher.sendTestPing(webhook.id);
				expect(deliveryId).toBeTruthy();

				// Exactly one DNS lookup ran; no second unvalidated lookup occurred on connect.
				expect(rebindingLookup).toHaveBeenCalledTimes(1);
				// Real outbound transport did not fall back to globalThis.fetch.
				expect(fetchSpy).not.toHaveBeenCalled();
				// The TCP socket dialed ONLY the validated public IP, never the rebound 127.0.0.1.
				expect(dialedIps).toEqual(['198.51.100.42']);
				expect(internalConnections).toBe(0);

				const delivery = await db.getDelivery(deliveryId as string);
				expect(delivery?.status).toBeNull();
				expect(delivery?.response).toBe('Network error (ECONNREFUSED)');
				expect(delivery?.response).not.toContain('198.51.100.42');
			} finally {
				await new Promise<void>((resolve, reject) =>
					internalServer.close((err) => (err ? reject(err) : resolve())),
				);
			}
		});
	});
});
