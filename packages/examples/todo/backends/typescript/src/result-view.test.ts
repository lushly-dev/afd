/**
 * @fileoverview Unit and MCP wire tests for the todo example's `ui://todo/result-view` MCP Apps
 * resource and its `CommandResult`-to-card mapping.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createMcpHandler, MCP_APP_MIME_TYPE } from '@lushly-dev/afd-server';
import { afterEach, describe, expect, it } from 'vitest';
import {
	extractCommandResult,
	formatToolInputSummary,
	mapCommandResultToCardModel,
} from '../result-view/bridge.js';
import { listTodos } from './commands/list.js';
import { TODO_RESULT_VIEW_URI } from './result-view-resource.js';
import { createTodoServerOptions } from './server-options.js';

const MODERN = '2026-07-28';
const META = {
	'io.modelcontextprotocol/protocolVersion': MODERN,
	'io.modelcontextprotocol/clientCapabilities': {},
	'io.modelcontextprotocol/clientInfo': { name: 'todo-result-view-test', version: '0' },
};

let server: Server | undefined;

afterEach(async () => {
	const running = server;
	server = undefined;
	if (!running) return;
	running.closeAllConnections();
	await new Promise<void>((resolve) => running.close(() => resolve()));
});

async function start(overrides: Partial<ReturnType<typeof createTodoServerOptions>> = {}) {
	server = createServer(
		createMcpHandler({
			...createTodoServerOptions({ LOG_LEVEL: 'warn', TODO_STORE_TYPE: 'memory' }),
			...overrides,
		})
	);
	await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function mcp(base: string, method: string, params: Record<string, unknown> = {}) {
	const res = await fetch(`${base}/mcp`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Accept: 'application/json, text/event-stream',
			'MCP-Protocol-Version': MODERN,
			'Mcp-Method': method,
			...(typeof params.name === 'string'
				? { 'Mcp-Name': params.name }
				: typeof params.uri === 'string'
					? { 'Mcp-Name': params.uri }
					: {}),
		},
		body: JSON.stringify({
			jsonrpc: '2.0',
			id: 1,
			method,
			params: { ...params, _meta: META },
		}),
	});
	const text = await res.text();
	const data = /^data: (.*)$/m.exec(text)?.[1];
	return JSON.parse(data ?? text) as {
		result?: Record<string, unknown>;
		error?: { code: number; message: string };
	};
}

describe('todo-list MCP Apps result view', () => {
	it('declares toolMeta.ui.resourceUri on todo-list', () => {
		expect(listTodos.toolMeta).toEqual({ ui: { resourceUri: TODO_RESULT_VIEW_URI } });
	});

	it('advertises toolMeta.ui in tools/list and serves the inlined HTML at ui://todo/result-view', async () => {
		const base = await start();

		// Default grouped strategy exposes ui on the todo-list action entry.
		const listedTools = await mcp(base, 'tools/list');
		const tools = (listedTools.result?.tools ?? []) as Array<{
			name: string;
			_meta?: { actions?: Array<{ command?: string; ui?: { resourceUri?: string } }> };
		}>;
		const todoAction = tools
			.find((tool) => tool.name === 'todo')
			?._meta?.actions?.find((action) => action.command === 'todo-list');
		expect(todoAction?.ui).toEqual({ resourceUri: TODO_RESULT_VIEW_URI });

		// resources/list advertises ui://todo/result-view with MCP Apps MIME type, size and digest.
		const listedResources = await mcp(base, 'resources/list');
		const resources = (listedResources.result?.resources ?? []) as Array<{
			uri: string;
			name: string;
			mimeType?: string;
			size?: number;
			_meta?: Record<string, unknown>;
		}>;
		const entry = resources.find((item) => item.uri === TODO_RESULT_VIEW_URI);
		expect(entry).toMatchObject({
			uri: TODO_RESULT_VIEW_URI,
			name: 'todo-result-view',
			mimeType: MCP_APP_MIME_TYPE,
		});
		expect(entry?.size).toBeGreaterThan(10_000);
		expect(entry?._meta?.['dev.afd/digest']).toMatch(/^sha256:/);

		// resources/read returns one self-contained HTML document with no external scripts or styles.
		const read = await mcp(base, 'resources/read', { uri: TODO_RESULT_VIEW_URI });
		const contents = (read.result?.contents ?? []) as Array<{
			uri: string;
			mimeType?: string;
			text?: string;
		}>;
		expect(contents).toHaveLength(1);
		expect(contents[0]?.uri).toBe(TODO_RESULT_VIEW_URI);
		expect(contents[0]?.mimeType).toBe(MCP_APP_MIME_TYPE);
		const html = contents[0]?.text ?? '';
		expect(html).toContain('<violet-tool-result-card');
		expect(html).toContain('<script type="module">');
		expect(html).not.toMatch(/<script[^>]+src=/i);
		expect(html).not.toMatch(/<link[^>]+rel=["']stylesheet["']/i);
	});

	it('emits _meta.ui directly on todo-list under individual toolStrategy', async () => {
		const base = await start({ toolStrategy: 'individual' });
		const listedTools = await mcp(base, 'tools/list');
		const tools = (listedTools.result?.tools ?? []) as Array<{
			name: string;
			_meta?: { ui?: { resourceUri?: string } };
		}>;
		expect(tools.find((tool) => tool.name === 'todo-list')?._meta?.ui).toEqual({
			resourceUri: TODO_RESULT_VIEW_URI,
		});
	});

	it('does not serve resources/* on the legacy /message route (spec/mcp-resources.md)', async () => {
		const base = await start();
		const res = await fetch(`${base}/message`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				method: 'resources/read',
				params: { uri: TODO_RESULT_VIEW_URI },
			}),
		});
		const body = (await res.json()) as { error?: { code: number; message: string } };
		expect(body.error?.code).toBe(-32601);
	});
});

describe('result-view bridge mapping', () => {
	it('extracts a CommandResult from structuredContent or falls back to content text', () => {
		const structured = extractCommandResult({
			structuredContent: { success: true, data: { todos: [], total: 0, hasMore: false } },
			content: [{ type: 'text', text: '{"success":false}' }],
		});
		expect(structured).toMatchObject({ success: true, data: { total: 0 } });

		const fromText = extractCommandResult({
			content: [
				{
					type: 'text',
					text: JSON.stringify({
						success: false,
						error: { code: 'NOT_FOUND', message: 'Missing', suggestion: 'List todos first.' },
					}),
				},
			],
			isError: true,
		});
		expect(fromText).toMatchObject({
			success: false,
			error: { code: 'NOT_FOUND', message: 'Missing', suggestion: 'List todos first.' },
		});
	});

	it('maps success and error CommandResults to VioletToolResultCard models', () => {
		const ok = mapCommandResultToCardModel({
			success: true,
			data: {
				todos: [{ id: '1', title: 'Write tests', completed: false, priority: 'high' }],
				total: 1,
				hasMore: false,
			},
			reasoning: 'Found 1 todos, returning 1 starting at offset 0',
		});
		expect(ok).toEqual({
			state: 'output-available',
			summary: '1 todo',
			todos: [{ id: '1', title: 'Write tests', completed: false, priority: 'high' }],
			footer: 'Found 1 todos, returning 1 starting at offset 0',
		});

		const err = mapCommandResultToCardModel({
			success: false,
			error: {
				code: 'NOT_FOUND',
				message: 'Todo todo-99 not found',
				suggestion: 'Call todo-list to inspect valid todo IDs.',
				retryable: true,
			},
		});
		expect(err).toEqual({
			state: 'output-error',
			summary: 'NOT_FOUND: Todo todo-99 not found',
			suggestion: 'Call todo-list to inspect valid todo IDs.',
			footer: 'This operation can be retried.',
		});
	});

	it('formats active filters for tool-input status', () => {
		expect(formatToolInputSummary({})).toBe('Loading todos…');
		expect(formatToolInputSummary({ completed: false, priority: 'high', search: 'milk' })).toBe(
			'Loading todos (pending, high priority, matching "milk")…'
		);
	});
});
