import { initializeCore } from '@lushly-dev/violet-afd';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createMcpServer } from './server.js';

/**
 * The stdio MCP server holds its own database for the agent that launched it, as the CLI does, so
 * it keeps the root-only commands the CLI keeps (#3716).
 */
describe('the local MCP server and root-only commands', () => {
	let close: (() => Promise<void>) | undefined;

	beforeAll(() => {
		initializeCore();
	});

	afterEach(async () => {
		await close?.();
		close = undefined;
	});

	it('runs apikeys.create, which only the root may run', async () => {
		const server = await createMcpServer({ useMemory: true, skipInit: true });
		const client = new Client({ name: 'test-client', version: '1.0.0' });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
		close = async () => {
			await client.close();
			await server.close();
		};

		const result = await client.callTool({
			name: 'violet-key-seed',
			arguments: { id: 'local-test', name: 'Local test', scopes: ['tokens:read'] },
		});
		const body = JSON.parse((result.content as Array<{ text: string }>)[0].text);
		expect(body.error?.code).toBeUndefined();
		expect(body.success).toBe(true);
	});
});
