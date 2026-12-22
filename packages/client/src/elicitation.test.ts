/**
 * `McpClient` answering MCP 2026-07-28 `input_required` results over `streamable-http`: an
 * `onElicitation` handler, or an `INPUT_REQUIRED` failure without one.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { toNodeHandler } from '@modelcontextprotocol/node';
import {
	acceptedContent,
	createMcpHandler,
	inputRequired,
	Server,
} from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import { McpClient } from './client.js';
import type { ElicitationRequest, ElicitationResponse } from './types.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

/** `wipe-run` asks for a confirmation; `state-run` asks with requestState only. */
function sdkServer(calls: unknown[]) {
	const server = new Server(
		{ name: 'confirming', version: '1.0.0' },
		{ capabilities: { tools: {} } }
	);
	server.setRequestHandler('tools/list', async () => ({
		tools: [
			{ name: 'wipe-run', description: 'Wipe', inputSchema: { type: 'object' } },
			{ name: 'state-run', description: 'Needs state', inputSchema: { type: 'object' } },
		],
	}));
	server.setRequestHandler('tools/call', async (request, ctx) => {
		calls.push(request.params);
		const { name, arguments: args } = request.params;
		if (name === 'note-save' || name === 'afd-save') {
			const body = {
				success: !args?.failed,
				data: { id: 42 },
				undoCommand: args?.meta ? 'afd-delete' : 'note-delete',
				undoArgs: args?.ack ? { confirm: true } : { id: 42 },
			};
			return {
				content: [{ type: 'text', text: JSON.stringify(body) }],
				isError: args?.toolError === true,
			};
		}
		if (request.params.name === 'state-run') {
			return inputRequired({ requestState: 'opaque' }) as never;
		}
		const answer = acceptedContent<{ confirm?: boolean }>(ctx.mcpReq.inputResponses, 'confirm');
		if (answer?.confirm !== true) {
			return inputRequired({
				inputRequests: {
					confirm: inputRequired.elicit({
						message: 'Wipe everything?',
						requestedSchema: {
							type: 'object',
							properties: { confirm: { type: 'boolean' } },
							required: ['confirm'],
						},
					}),
				},
			}) as never;
		}
		const body = { success: true, data: { wiped: true } };
		return { content: [{ type: 'text', text: JSON.stringify(body) }], isError: false };
	});
	return server;
}

async function serve(calls: unknown[] = []) {
	const handler = createMcpHandler(() => sdkServer(calls));
	const http = createServer(toNodeHandler(handler));
	await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
	cleanups.push(async () => {
		await handler.close();
		http.closeAllConnections();
		await new Promise<void>((resolve) => http.close(() => resolve()));
	});
	return `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
}

function client(url: string, extra: Partial<ConstructorParameters<typeof McpClient>[0]> = {}) {
	const created = new McpClient({ url, autoReconnect: false, timeout: 5000, ...extra });
	cleanups.push(() => created.disconnect());
	return created;
}

describe('elicitation', () => {
	it('answers through onElicitation and returns the final result', async () => {
		const asked: ElicitationRequest[] = [];
		const mcp = client(await serve(), {
			onElicitation: async (request) => {
				asked.push(request);
				return { action: 'accept', content: { confirm: true } };
			},
		});
		await mcp.connect();
		expect(await mcp.call('wipe-run', {})).toMatchObject({ success: true, data: { wiped: true } });
		expect(asked).toEqual([
			{
				message: 'Wipe everything?',
				requestedSchema: {
					type: 'object',
					properties: { confirm: { type: 'boolean' } },
					required: ['confirm'],
				},
			},
		]);
	});

	it('returns INPUT_REQUIRED with what the server asked when there is no handler', async () => {
		const mcp = client(await serve());
		await mcp.connect();
		const result = await mcp.call('state-run', {});
		expect(result).toMatchObject({
			success: false,
			error: { code: 'INPUT_REQUIRED', retryable: false },
			data: { inputRequests: {} },
		});
	});
});

describe('undo offers', () => {
	it('keeps the original result and runs the requested inverse through its own confirmation', async () => {
		const calls: unknown[] = [];
		const mcp = client(await serve(calls), {
			onElicitation: async ({ requestedSchema }) => {
				const key = Object.hasOwn(requestedSchema.properties as object, 'undo')
					? 'undo'
					: 'confirm';
				return { action: 'accept', content: { [key]: true } };
			},
		});
		await mcp.connect();
		const outcome = await mcp.callWithUndo('note-save', { title: 'Plan' }, 'note-delete');
		expect(outcome).toMatchObject({
			result: { success: true, data: { id: 42 } },
			undo: { success: true, data: { wiped: true } },
		});
		expect(calls).toMatchObject([
			{ name: 'note-save' },
			{ name: 'afd-call', arguments: { command: 'note-delete', input: { id: 42 } } },
			{ name: 'afd-call', arguments: { command: 'note-delete', input: { id: 42 } } },
		]);
	});

	it('never treats refusal, an unchecked box, or an unrelated acceptance as permission', async () => {
		const calls: unknown[] = [];
		const replies: ElicitationResponse[] = [
			{ action: 'decline' },
			{ action: 'cancel' },
			{ action: 'accept', content: { undo: false } },
			{ action: 'accept', content: { confirm: true } },
		];
		for (const reply of replies) {
			const mcp = client(await serve(calls), { onElicitation: async () => reply });
			await mcp.connect();
			const outcome = await mcp.callWithUndo('note-save', {}, 'note-delete');
			expect(outcome.undo).toBeUndefined();
			expect(outcome.result.success).toBe(true);
		}
		expect(calls).toHaveLength(4);
	});

	it('does not offer undo after failure, for reserved names or with a pre-confirmed inverse', async () => {
		const calls: unknown[] = [];
		const offered: string[] = [];
		const mcp = client(await serve(calls), {
			onElicitation: async ({ message }) => {
				offered.push(message);
				return { action: 'decline' };
			},
		});
		await mcp.connect();
		for (const [name, args, inverse] of [
			['note-save', { failed: true }, 'note-delete'],
			['note-save', { toolError: true }, 'note-delete'],
			['afd-save', {}, 'note-delete'],
			['note-save', { meta: true }, 'afd-delete'],
			['note-save', { ack: true }, 'note-delete'],
		] as const) {
			expect((await mcp.callWithUndo(name, args, inverse)).undo).toBeUndefined();
		}
		expect(offered).toEqual([]);
		expect(calls).toHaveLength(5);
	});

	it('ignores an unexpected inverse and preserves the result if the prompt fails', async () => {
		const offered: string[] = [];
		const mcp = client(await serve(), {
			onElicitation: async ({ message }) => {
				offered.push(message);
				throw new Error('terminal closed');
			},
		});
		await mcp.connect();
		for (const name of ['other-run', 'note-delete']) {
			const outcome = await mcp.callWithUndo('note-save', {}, name);
			expect(outcome.result.data).toEqual({ id: 42 });
			expect(outcome.undo).toBeUndefined();
		}
		expect(offered).toHaveLength(1);
	});
});
