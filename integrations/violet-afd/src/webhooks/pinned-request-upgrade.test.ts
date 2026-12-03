/**
 * Regression test for HTTP 101 Switching Protocols handling in `postPinnedWebhook` (#3798):
 * an upgrade response must reject promptly rather than hanging until the request timeout.
 */

import net, { type AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { postPinnedWebhook } from './pinned-request.js';

describe('postPinnedWebhook HTTP 101 upgrade handling', () => {
	it('settles promptly when the receiver answers with an HTTP 101 Switching Protocols upgrade', async () => {
		const server = net.createServer((socket) => {
			socket.once('data', () => {
				socket.write(
					'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
				);
			});
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
		const port = (server.address() as AddressInfo).port;

		try {
			const start = Date.now();
			await expect(
				postPinnedWebhook({
					url: new URL(`http://upgrade-host.example.test:${port}/hook`),
					addresses: [{ address: '127.0.0.1', family: 4 }],
					allowPrivate: true,
					headers: { 'Content-Type': 'application/json' },
					body: '{}',
					signal: AbortSignal.timeout(1_500),
				}),
			).rejects.toMatchObject({ code: 'ERR_UNEXPECTED_UPGRADE' });
			expect(Date.now() - start).toBeLessThan(1_000);
		} finally {
			await new Promise<void>((resolve, reject) =>
				server.close((err) => (err ? reject(err) : resolve())),
			);
		}
	});
});
