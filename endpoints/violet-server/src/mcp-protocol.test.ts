import { LEGACY_COMMAND_NAMES, initializeCore, registry } from '@lushly-dev/violet-afd';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createMcpServer } from './server.js';

describe('MCP protocol (in-memory client)', () => {
	const cleanups: Array<() => Promise<void>> = [];

	beforeAll(() => {
		initializeCore();
	});

	afterEach(async () => {
		while (cleanups.length > 0) {
			await cleanups.pop()?.();
		}
	});

	async function connect(): Promise<Client> {
		const server = await createMcpServer({ useMemory: true, skipInit: true });
		const client = new Client({ name: 'test-client', version: '1.0.0' });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
		cleanups.push(async () => {
			await client.close();
			await server.close();
		});
		return client;
	}

	function parseText(result: Awaited<ReturnType<Client['callTool']>>): {
		success: boolean;
		data?: Record<string, unknown>;
		error?: { code: string; message: string };
	} {
		const content = result.content as Array<{ type: string; text: string }>;
		return JSON.parse(content[0].text);
	}

	it('lists every command but validate and doctor, with its real input schema', async () => {
		const client = await connect();
		const { tools } = await client.listTools();

		expect(tools.length).toBe(registry.list().length - 2);
		expect(tools.map((t) => t.name)).not.toEqual(expect.arrayContaining(['validate']));
		expect(tools.map((t) => t.name)).not.toEqual(expect.arrayContaining(['doctor']));

		const nodeCreate = tools.find((t) => t.name === 'violet-node-create');
		expect(nodeCreate).toBeDefined();
		expect(nodeCreate?.inputSchema.type).toBe('object');
		expect(Object.keys(nodeCreate?.inputSchema.properties ?? {})).toEqual(
			expect.arrayContaining(['name', 'type']),
		);
		expect(nodeCreate?.inputSchema.required).toEqual(expect.arrayContaining(['name']));
	});

	it('passes tool arguments through to the command', async () => {
		const client = await connect();

		const created = await client.callTool({
			name: 'violet-node-create',
			arguments: { name: 'Brand', type: 'product' },
		});
		expect(created.isError).toBeFalsy();
		const createdBody = parseText(created);
		expect(createdBody.success).toBe(true);
		const node = createdBody.data?.node as { id: string; name: string; type: string };
		expect(node.name).toBe('Brand');
		expect(node.type).toBe('product');

		const fetched = await client.callTool({ name: 'violet-node-get', arguments: { id: node.id } });
		expect(fetched.isError).toBeFalsy();
		expect(parseText(fetched).success).toBe(true);
	});

	it('reports validation errors for missing arguments', async () => {
		const client = await connect();
		const result = await client.callTool({ name: 'violet-node-create', arguments: {} });

		expect(result.isError).toBe(true);
		expect(parseText(result).error?.code).toBe('VALIDATION_ERROR');
	});

	it('refuses validate and doctor, which run or inspect the server host', async () => {
		const client = await connect();
		for (const name of ['validate', 'doctor', 'violet-system-validate', 'violet-system-doctor']) {
			const result = await client.callTool({ name, arguments: {} });
			expect(result.isError).toBe(true);
			expect(parseText(result).error?.code).toBe('COMMAND_NOT_FOUND');
		}
	});

	it('runs an old name as the renamed tool and names the new one, even on a failure (#1781)', async () => {
		const client = await connect();
		const ok = await client.callTool({ name: 'node.list', arguments: {} });
		expect(ok.isError).toBeFalsy();
		const failed = await client.callTool({ name: 'node.create', arguments: {} });
		expect(failed.isError).toBe(true);
		const body = parseText(failed) as {
			error?: { code: string };
			warnings?: Array<{ code: string; message: string }>;
		};
		expect(body.error?.code).toBe('VALIDATION_ERROR');
		expect(body.warnings).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: 'COMMAND_RENAMED',
					message: expect.stringContaining('violet-node-create'),
				}),
			]),
		);
	});

	it('names only tools that tools/list shows in its instructions (#1781)', async () => {
		const client = await connect();
		const instructions = client.getInstructions() ?? '';
		// The one sentence that explains the rename names an old name on purpose
		const body = instructions.replace(/Commands renamed in [^\n]*/, '');
		const names = Object.keys(LEGACY_COMMAND_NAMES).filter((name) => name.includes('.'));
		const stale = names.filter((name) => body.includes(name));
		expect(stale).toEqual([]);
		expect(body).toContain('violet-token-resolve');
	});

	it('reports unknown tools as errors', async () => {
		const client = await connect();
		const result = await client.callTool({ name: 'does.not.exist', arguments: {} });

		expect(result.isError).toBe(true);
		expect(parseText(result).error?.code).toBe('COMMAND_NOT_FOUND');
	});
});
