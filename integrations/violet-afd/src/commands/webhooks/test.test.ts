import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createMemoryDatabase } from '@lushly-dev/violet-core/engine';
import { beforeEach, describe, expect, it } from 'vitest';
import type { CommandContext } from '../registry.js';
import { webhooksRegisterCommand } from './register.js';
import { webhooksTestCommand } from './test.js';
import { webhooksUpdateCommand } from './update.js';

describe('violet-webhook-test command', () => {
	let db: ReturnType<typeof createMemoryDatabase>;
	let context: CommandContext;
	let webhookId: string;

	beforeEach(async () => {
		db = createMemoryDatabase();
		context = { db, actor: 'test', traceId: 'test-trace' };

		// Register a webhook pointing to localhost (for testing)
		const result = await webhooksRegisterCommand.handler(
			{
				url: 'http://localhost:9999/webhook', // Non-existent, will fail
				events: ['test.ping'],
			},
			context,
		);
		webhookId = result.data!.webhook.id;
	});

	it('should fail for non-existent webhook', async () => {
		const result = await webhooksTestCommand.handler({ id: 'wh_nonexistent' }, context);

		expect(result.success).toBe(false);
		expect(result.error?.code).toBe('WEBHOOK_NOT_FOUND');
	});

	it('should fail for inactive webhook', async () => {
		// Deactivate the webhook
		await webhooksUpdateCommand.handler({ id: webhookId, active: false }, context);

		const result = await webhooksTestCommand.handler({ id: webhookId }, context);

		expect(result.success).toBe(false);
		expect(result.error?.code).toBe('WEBHOOK_INACTIVE');
	});

	it('should return delivery result for active webhook', async () => {
		const result = await webhooksTestCommand.handler({ id: webhookId }, context);

		// The test will likely fail because localhost:9999 isn't running,
		// but it should still return a structured result
		expect(result.data?.webhookId).toBe(webhookId);
		expect(result.data?.deliveryId).toBeDefined();
		// success could be false if no server is listening
		expect(typeof result.data?.success).toBe('boolean');
	});

	it('should include response time in result', async () => {
		const result = await webhooksTestCommand.handler({ id: webhookId }, context);

		// responseTime should be defined even if delivery failed
		if (result.success) {
			expect(result.data?.responseTime).toBeDefined();
			expect(typeof result.data?.responseTime).toBe('number');
		}
	});

	describe('targeting', () => {
		async function startServer(status: number) {
			const hits: string[] = [];
			const server = createServer((req, res) => {
				hits.push(req.url ?? '');
				res.writeHead(status);
				res.end(status === 200 ? 'ok' : 'boom');
			});
			await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
			const port = (server.address() as AddressInfo).port;
			return {
				port,
				hits,
				close: () =>
					new Promise<void>((resolve, reject) =>
						server.close((err) => (err ? reject(err) : resolve())),
					),
			};
		}

		it('only pings the targeted webhook, not other test.ping subscribers', async () => {
			const targetServer = await startServer(200);
			const otherServer = await startServer(200);

			try {
				const target = await webhooksRegisterCommand.handler(
					{ url: `http://localhost:${targetServer.port}/webhook`, events: ['test.ping'] },
					context,
				);
				const targetId = target.data!.webhook.id;
				const other = await webhooksRegisterCommand.handler(
					{ url: `http://localhost:${otherServer.port}/other`, events: ['test.ping'] },
					context,
				);
				const otherId = other.data!.webhook.id;

				const result = await webhooksTestCommand.handler({ id: targetId }, context);

				expect(result.success).toBe(true);
				expect(result.data?.webhookId).toBe(targetId);
				expect(result.data?.status).toBe(200);
				expect(result.data?.success).toBe(true);

				expect(targetServer.hits).toEqual(['/webhook']);
				expect(otherServer.hits).toEqual([]);

				// The reported delivery belongs to the target; the other webhook has none
				const delivery = await db.getDelivery(result.data!.deliveryId);
				expect(delivery?.webhookId).toBe(targetId);
				const otherDeliveries = await db.listDeliveries({ webhookId: otherId });
				expect(otherDeliveries).toHaveLength(0);
			} finally {
				await targetServer.close();
				await otherServer.close();
			}
		});

		it("reports the targeted webhook's own result, not another webhook's delivery", async () => {
			const failingServer = await startServer(500);
			const targetServer = await startServer(200);

			try {
				await webhooksRegisterCommand.handler(
					{ url: `http://localhost:${failingServer.port}/failing`, events: ['test.ping'] },
					context,
				);
				// Target is registered AFTER the failing webhook, so a broadcast would
				// report the first webhook's (500) delivery instead of the target's (200).
				const target = await webhooksRegisterCommand.handler(
					{ url: `http://localhost:${targetServer.port}/target`, events: ['test.ping'] },
					context,
				);
				const targetId = target.data!.webhook.id;

				const result = await webhooksTestCommand.handler({ id: targetId }, context);

				expect(result.data?.webhookId).toBe(targetId);
				expect(result.data?.status).toBe(200);
				expect(result.data?.success).toBe(true);
				expect(targetServer.hits).toEqual(['/target']);
				expect(failingServer.hits).toEqual([]);
			} finally {
				await failingServer.close();
				await targetServer.close();
			}
		});
	});
});
