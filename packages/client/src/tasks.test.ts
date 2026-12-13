/**
 * @fileoverview Unit tests for `McpClient` and `StreamableHttpTransport` MCP Tasks support
 * against a minimal MCP 2026-07-28 SDK server.
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { toNodeHandler } from '@modelcontextprotocol/node';
import {
	CLIENT_CAPABILITIES_META_KEY,
	createMcpHandler,
	ProtocolError,
	ProtocolErrorCode,
	Server,
} from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { McpClient } from './client.js';
import type { ElicitationResponse, TaskInfo } from './types.js';

const TASKS_EXT = 'io.modelcontextprotocol/tasks';
const PASS_PARAMS = {
	'~standard': { version: 1, vendor: 'test', validate: (v: unknown) => ({ value: v }) },
};

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()?.();
	}
});

class CreateTaskSignal {
	constructor(readonly result: Record<string, unknown>) {}
}

async function startSdkTaskServer() {
	const tasks = new Map<
		string,
		{
			polls: number;
			status: string;
			cancelled: boolean;
			statusMessage?: string;
			mode: string;
			updates: Array<Record<string, unknown>>;
			step: number;
			stalePollsAfterAnswer: number;
		}
	>();
	let seq = 0;

	const factory = () => {
		const server = new Server(
			{ name: 'sdk-tasks', version: '1.0.0' },
			{ capabilities: { tools: {}, extensions: { [TASKS_EXT]: {} } } as never }
		);
		const sdk = server as unknown as {
			_wrapHandler(
				method: string,
				handler: (req: unknown, ctx: unknown) => Promise<unknown>
			): (req: unknown, extra: unknown) => Promise<unknown>;
		};
		const origWrap = sdk._wrapHandler.bind(server);
		sdk._wrapHandler = (method, handler) => {
			if (method !== 'tools/call') return origWrap(method, handler);
			const wrapped = origWrap(method, handler);
			return async (req, extra) => {
				try {
					return await wrapped(req, extra);
				} catch (error) {
					if (error instanceof CreateTaskSignal) return error.result;
					throw error;
				}
			};
		};
		server.setRequestHandler('tools/list', async () => ({
			tools: [
				{ name: 'job-ok', description: 'Completes after 1 poll', inputSchema: { type: 'object' } },
				{
					name: 'job-hang',
					description: 'Stays working until cancelled',
					inputSchema: { type: 'object' },
				},
				{
					name: 'job-rpc-fail',
					description: 'Fails with JSON-RPC error',
					inputSchema: { type: 'object' },
				},
				{
					name: 'job-read-rpc-fail',
					description: 'Read-only task that fails with JSON-RPC error',
					inputSchema: { type: 'object' },
					_meta: { mutation: false },
					annotations: { readOnlyHint: true },
				},
				{
					name: 'job-expired',
					description: 'Task whose record disappears before tasks/get completes',
					inputSchema: { type: 'object' },
				},
				{
					name: 'job-read-expired',
					description: 'Read-only task whose record disappears before tasks/get completes',
					inputSchema: { type: 'object' },
					_meta: { mutation: false },
				},
				{
					name: 'job-input-repeat',
					description:
						'Repeats the same input_required key once after tasks/update before completing',
					inputSchema: { type: 'object' },
				},
				{
					name: 'job-input-two-steps',
					description: 'Asks two sequential input_required questions with distinct keys',
					inputSchema: { type: 'object' },
				},
				{
					name: 'job-input-unknown-mode',
					description: 'Asks an elicitation with an unknown future mode',
					inputSchema: { type: 'object' },
				},
			],
		}));
		server.setRequestHandler('tools/call', async (request, ctx) => {
			const caps = (ctx.mcpReq.envelope as Record<string, unknown> | undefined)?.[
				CLIENT_CAPABILITIES_META_KEY
			] as { extensions?: Record<string, unknown> } | undefined;
			const hasTasks = Boolean(caps?.extensions?.[TASKS_EXT]);
			if (!hasTasks) {
				throw new ProtocolError(
					ProtocolErrorCode.MissingRequiredClientCapability,
					'Client must declare io.modelcontextprotocol/tasks',
					{ requiredCapabilities: { extensions: { [TASKS_EXT]: {} } } }
				);
			}
			const taskId = `task${String(++seq).padStart(22, 'a')}`;
			tasks.set(taskId, {
				polls: 0,
				status: 'working',
				cancelled: false,
				mode: request.params.name,
				updates: [],
				step: 0,
				stalePollsAfterAnswer: 0,
			});
			const now = new Date().toISOString();
			throw new CreateTaskSignal({
				resultType: 'task',
				taskId,
				status: 'working',
				createdAt: now,
				lastUpdatedAt: now,
				ttlMs: 60_000,
				pollIntervalMs: 15,
			});
		});
		server.setRequestHandler('tasks/get', { params: PASS_PARAMS as never }, async (params) => {
			const { taskId } = params as { taskId: string };
			const state = tasks.get(taskId);
			if (!state) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Task not found');
			if (state.mode === 'job-expired' || state.mode === 'job-read-expired') {
				tasks.delete(taskId);
				throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Task expired');
			}
			state.polls += 1;
			const now = new Date().toISOString();
			if (state.cancelled) {
				return {
					taskId,
					status: 'cancelled',
					createdAt: now,
					lastUpdatedAt: now,
					ttlMs: 60_000,
					pollIntervalMs: 15,
				} as never;
			}
			if (state.mode === 'job-input-unknown-mode') {
				return {
					taskId,
					status: 'input_required',
					statusMessage: 'Unknown mode',
					createdAt: now,
					lastUpdatedAt: now,
					ttlMs: 60_000,
					pollIntervalMs: 15,
					inputRequests: {
						'future-key': {
							method: 'elicitation/create',
							params: {
								mode: 'oauth',
								message: 'Future mode',
							},
						},
					},
				} as never;
			}
			if (state.mode === 'job-input-repeat') {
				if (state.updates.length === 0 || state.stalePollsAfterAnswer === 0) {
					if (state.updates.length > 0) state.stalePollsAfterAnswer += 1;
					return {
						taskId,
						status: 'input_required',
						statusMessage: 'Waiting for confirm',
						createdAt: now,
						lastUpdatedAt: now,
						ttlMs: 60_000,
						pollIntervalMs: 15,
						inputRequests: {
							'confirm-fixedkey': {
								method: 'elicitation/create',
								params: {
									mode: 'form',
									message: 'Proceed?',
									requestedSchema: {
										type: 'object',
										properties: { confirm: { type: 'boolean' } },
										required: ['confirm'],
									},
								},
							},
						},
					} as never;
				}
				const body = { success: true, data: { answers: state.updates.length } };
				return {
					taskId,
					status: 'completed',
					createdAt: now,
					lastUpdatedAt: now,
					ttlMs: 60_000,
					pollIntervalMs: 15,
					result: {
						content: [{ type: 'text', text: JSON.stringify(body) }],
						structuredContent: body,
						isError: false,
					},
				} as never;
			}
			if (state.mode === 'job-input-two-steps') {
				if (state.step === 0) {
					return {
						taskId,
						status: 'input_required',
						statusMessage: 'Step 1',
						createdAt: now,
						lastUpdatedAt: now,
						ttlMs: 60_000,
						pollIntervalMs: 15,
						inputRequests: {
							'confirm-step1': {
								method: 'elicitation/create',
								params: {
									mode: 'form',
									message: 'Confirm step 1?',
									requestedSchema: {
										type: 'object',
										properties: { confirm: { type: 'boolean' } },
										required: ['confirm'],
									},
								},
							},
						},
					} as never;
				}
				if (state.step === 1) {
					return {
						taskId,
						status: 'input_required',
						statusMessage: 'Step 2',
						createdAt: now,
						lastUpdatedAt: now,
						ttlMs: 60_000,
						pollIntervalMs: 15,
						inputRequests: {
							'approval-step2': {
								method: 'elicitation/create',
								params: {
									mode: 'form',
									message: 'Approve step 2?',
									requestedSchema: {
										type: 'object',
										properties: { approve: { type: 'boolean' } },
										required: ['approve'],
									},
								},
							},
						},
					} as never;
				}
				const body = { success: true, data: { steps: state.step } };
				return {
					taskId,
					status: 'completed',
					createdAt: now,
					lastUpdatedAt: now,
					ttlMs: 60_000,
					pollIntervalMs: 15,
					result: {
						content: [{ type: 'text', text: JSON.stringify(body) }],
						structuredContent: body,
						isError: false,
					},
				} as never;
			}
			if (state.mode === 'job-ok' && state.polls === 1) {
				state.statusMessage = 'halfway';
				return {
					taskId,
					status: 'working',
					statusMessage: 'halfway',
					createdAt: now,
					lastUpdatedAt: now,
					ttlMs: 60_000,
					pollIntervalMs: 15,
				} as never;
			}
			if (state.mode === 'job-ok') {
				const body = { success: true, data: { ok: true } };
				return {
					taskId,
					status: 'completed',
					createdAt: now,
					lastUpdatedAt: now,
					ttlMs: 60_000,
					pollIntervalMs: 15,
					result: {
						content: [{ type: 'text', text: JSON.stringify(body) }],
						structuredContent: body,
						isError: false,
					},
				} as never;
			}
			if (state.mode === 'job-rpc-fail' || state.mode === 'job-read-rpc-fail') {
				return {
					taskId,
					status: 'failed',
					createdAt: now,
					lastUpdatedAt: now,
					ttlMs: 60_000,
					pollIntervalMs: 15,
					error: { code: -32603, message: 'Worker crashed' },
				} as never;
			}
			return {
				taskId,
				status: 'working',
				createdAt: now,
				lastUpdatedAt: now,
				ttlMs: 60_000,
				pollIntervalMs: 15,
			} as never;
		});
		server.setRequestHandler(
			'tasks/update',
			{ params: PASS_PARAMS as never },
			async (params, ctx) => {
				const { taskId } = params as { taskId: string };
				const state = tasks.get(taskId);
				if (!state) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Task not found');
				const responses =
					(params as { inputResponses?: Record<string, unknown> }).inputResponses ??
					(ctx.mcpReq as { inputResponses?: Record<string, unknown> }).inputResponses ??
					{};
				state.updates.push(responses);
				if (state.mode === 'job-input-two-steps') {
					if ('confirm-step1' in responses && state.step === 0) state.step = 1;
					else if ('approval-step2' in responses && state.step === 1) state.step = 2;
				}
				return {} as never;
			}
		);
		server.setRequestHandler('tasks/cancel', { params: PASS_PARAMS as never }, async (params) => {
			const { taskId } = params as { taskId: string };
			const state = tasks.get(taskId);
			if (!state) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Task not found');
			state.cancelled = true;
			return {} as never;
		});
		return server;
	};

	const handler = createMcpHandler(factory);
	const http = createServer(toNodeHandler(handler));
	await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', () => resolve()));
	cleanups.push(async () => {
		await handler.close();
		http.closeAllConnections();
		await new Promise<void>((resolve) => http.close(() => resolve()));
	});
	return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`, tasks };
}

describe('McpClient MCP Tasks protocol handling', () => {
	it('polls tasks/get, reports progress transitions, handles failed status and AbortSignal cancel', async () => {
		const { url, tasks } = await startSdkTaskServer();
		const client = new McpClient({
			url,
			protocolMode: 'modern',
			tasks: true,
			autoReconnect: false,
		});
		await client.connect();
		cleanups.push(() => client.disconnect());

		const updates: TaskInfo[] = [];
		const ok = await client.call<{ ok: boolean }>(
			'job-ok',
			{},
			{ onTaskProgress: (t) => updates.push(t) }
		);
		expect(ok.success).toBe(true);
		expect(ok.data).toEqual({ ok: true });
		expect(updates.map((u) => `${u.status}:${u.statusMessage ?? ''}`)).toEqual([
			'working:',
			'working:halfway',
			'completed:',
		]);

		const rpcFail = await client.call('job-rpc-fail', {});
		expect(rpcFail.success).toBe(false);
		expect(rpcFail.error).toMatchObject({
			code: 'OUTCOME_UNKNOWN',
			retryable: false,
			details: { cause: 'INTERNAL_ERROR', jsonRpcCode: -32603 },
		});

		const readRpcFail = await client.call('job-read-rpc-fail', {});
		expect(readRpcFail.success).toBe(false);
		expect(readRpcFail.error?.code).toBe('INTERNAL_ERROR');
		expect(readRpcFail.error?.retryable).toBe(true);

		const expired = await client.call('job-expired', {});
		expect(expired.success).toBe(false);
		expect(expired.error).toMatchObject({
			code: 'OUTCOME_UNKNOWN',
			retryable: false,
			details: { cause: 'INVALID_INPUT', jsonRpcCode: -32602 },
		});

		const readExpired = await client.call('job-read-expired', {});
		expect(readExpired.success).toBe(false);
		expect(readExpired.error?.code).toBe('INVALID_INPUT');
		expect(readExpired.error?.retryable).toBe(false);

		const ac = new AbortController();
		const cancelled = await client.call(
			'job-hang',
			{},
			{
				signal: ac.signal,
				onTaskProgress: () => ac.abort(),
			}
		);
		expect(cancelled.success).toBe(false);
		expect(cancelled.error?.code).toBe('COMMAND_CANCELLED');
		expect(cancelled.error?.retryable).toBe(false);
		await vi.waitFor(
			() => {
				const hangTask = [...tasks.values()].find((t) => t.mode === 'job-hang');
				expect(hangTask?.cancelled).toBe(true);
			},
			{ timeout: 2000 }
		);
	});

	it('maps -32021 to MISSING_CLIENT_CAPABILITY when tasks is disabled', async () => {
		const { url } = await startSdkTaskServer();
		const client = new McpClient({
			url,
			protocolMode: 'modern',
			tasks: false,
			autoReconnect: false,
		});
		await client.connect();
		cleanups.push(() => client.disconnect());

		const denied = await client.call('job-ok', {});
		expect(denied.success).toBe(false);
		expect(denied.error?.code).toBe('MISSING_CLIENT_CAPABILITY');
		expect(denied.error?.retryable).toBe(false);
	});

	it('answers input_required via onElicitation and tasks/update once per key even on repeated polls', async () => {
		const { url, tasks } = await startSdkTaskServer();
		const prompts: string[] = [];
		const client = new McpClient({
			url,
			protocolMode: 'modern',
			tasks: true,
			autoReconnect: false,
			onElicitation: async (req): Promise<ElicitationResponse> => {
				prompts.push(req.message);
				const props = (req.requestedSchema.properties ?? {}) as Record<string, unknown>;
				if ('approve' in props) return { action: 'accept', content: { approve: true } };
				return { action: 'accept', content: { confirm: true } };
			},
		});
		await client.connect();
		cleanups.push(() => client.disconnect());

		// Repeated poll with same key must invoke onElicitation and tasks/update exactly once.
		const repeated = await client.call<{ answers: number }>('job-input-repeat', {});
		expect(repeated.success).toBe(true);
		expect(repeated.data).toEqual({ answers: 1 });
		expect(prompts).toEqual(['Proceed?']);
		const repeatTask = [...tasks.values()].find((t) => t.mode === 'job-input-repeat');
		expect(repeatTask?.updates).toHaveLength(1);
		expect(repeatTask?.stalePollsAfterAnswer).toBe(1);

		// Two sequential questions with distinct keys invoke onElicitation once per key.
		prompts.length = 0;
		const twoSteps = await client.call<{ steps: number }>('job-input-two-steps', {});
		expect(twoSteps.success).toBe(true);
		expect(twoSteps.data).toEqual({ steps: 2 });
		expect(prompts).toEqual(['Confirm step 1?', 'Approve step 2?']);
	});

	it('returns INPUT_REQUIRED with taskId and inputRequests when onElicitation is not configured', async () => {
		const { url } = await startSdkTaskServer();
		const client = new McpClient({
			url,
			protocolMode: 'modern',
			tasks: true,
			autoReconnect: false,
		});
		await client.connect();
		cleanups.push(() => client.disconnect());

		const result = await client.call<{ taskId: string; inputRequests: Record<string, unknown> }>(
			'job-input-repeat',
			{}
		);
		expect(result.success).toBe(false);
		expect(result.error?.code).toBe('INPUT_REQUIRED');
		expect(result.data?.taskId).toBeDefined();
		expect(result.data?.inputRequests).toHaveProperty('confirm-fixedkey');
	});

	it('returns INPUT_REQUIRED for unknown elicitation mode and cancels best-effort when onElicitation throws', async () => {
		const { url, tasks } = await startSdkTaskServer();
		let calls = 0;
		const client = new McpClient({
			url,
			protocolMode: 'modern',
			tasks: true,
			autoReconnect: false,
			onElicitation: async (): Promise<ElicitationResponse> => {
				calls += 1;
				throw new Error('user prompt crashed');
			},
		});
		await client.connect();
		cleanups.push(() => client.disconnect());

		// Unknown future mode (`oauth`) must NOT be routed to onElicitation; returns INPUT_REQUIRED.
		const unknownMode = await client.call<{
			taskId: string;
			inputRequests: Record<string, unknown>;
		}>('job-input-unknown-mode', {});
		expect(unknownMode.success).toBe(false);
		expect(unknownMode.error?.code).toBe('INPUT_REQUIRED');
		expect(unknownMode.data?.inputRequests).toHaveProperty('future-key');
		expect(calls).toBe(0);

		// Throwing onElicitation sends best-effort tasks/cancel and surfaces error.
		await expect(client.callTool('job-input-repeat', {})).rejects.toThrow('user prompt crashed');
		await vi.waitFor(
			() => {
				const repeatTask = [...tasks.values()].find((t) => t.mode === 'job-input-repeat');
				expect(repeatTask?.cancelled).toBe(true);
			},
			{ timeout: 2000 }
		);
	});

	it('enforces timeout, AbortSignal cancellation, and disconnect while onElicitation is pending', async () => {
		const { url, tasks } = await startSdkTaskServer();
		let resolvePrompt: ((r: ElicitationResponse) => void) | undefined;
		// Resolved on entry to onElicitation, so steps 2 and 3 act only once the
		// prompt is pending rather than after a fixed sleep that a slow host outruns.
		let markElicitationEntered = (): void => {};
		const nextElicitation = (): Promise<void> =>
			new Promise<void>((resolve) => {
				markElicitationEntered = resolve;
			});
		const client = new McpClient({
			url,
			protocolMode: 'modern',
			tasks: true,
			autoReconnect: false,
			onElicitation: () =>
				new Promise<ElicitationResponse>((resolve) => {
					resolvePrompt = resolve;
					markElicitationEntered();
				}),
		});
		await client.connect();
		cleanups.push(() => client.disconnect());

		// 1. Timeout while onElicitation hangs
		await expect(client.callTool('job-input-repeat', {}, { timeout: 100 })).rejects.toThrow(
			/timed out/i
		);
		await vi.waitFor(
			() => {
				const task = [...tasks.values()].at(-1);
				expect(task?.cancelled).toBe(true);
			},
			{ timeout: 2000 }
		);
		// Late resolution of abandoned callback is ignored (no tasks/update sent).
		const timedOutTask = [...tasks.values()].at(-1);
		resolvePrompt?.({ action: 'accept', content: { confirm: true } });
		await new Promise((r) => setTimeout(r, 30));
		expect(timedOutTask?.updates).toHaveLength(0);

		// 2. Caller AbortSignal while onElicitation hangs
		const ac = new AbortController();
		const abortGate = nextElicitation();
		const callPromise = client.call('job-input-repeat', {}, { signal: ac.signal });
		await abortGate;
		ac.abort();
		const aborted = await callPromise;
		expect(aborted.success).toBe(false);
		expect(aborted.error?.code).toBe('COMMAND_CANCELLED');
		await vi.waitFor(
			() => {
				const task = [...tasks.values()].at(-1);
				expect(task?.cancelled).toBe(true);
			},
			{ timeout: 2000 }
		);

		// 3. Disconnect while onElicitation hangs
		const disconnectGate = nextElicitation();
		const disconnectPromise = client.callTool('job-input-repeat', {});
		await disconnectGate;
		await client.disconnect();
		await expect(disconnectPromise).rejects.toThrow(/not connected/i);
	});

	it('does not spuriously time out onElicitation when timeout exceeds 32-bit timer limit', async () => {
		const { url } = await startSdkTaskServer();
		const client = new McpClient({
			url,
			protocolMode: 'modern',
			tasks: true,
			autoReconnect: false,
			onElicitation: async (): Promise<ElicitationResponse> => {
				await new Promise((r) => setTimeout(r, 30));
				return { action: 'accept', content: { confirm: true } };
			},
		});
		await client.connect();
		cleanups.push(() => client.disconnect());

		// A timeout > 2^31 - 1 ms overflows Node's 32-bit setTimeout if unclamped and would fire in 1ms.
		const result = await client.call<{ answers: number }>(
			'job-input-repeat',
			{},
			{ timeout: 3_000_000_000 }
		);
		expect(result.success).toBe(true);
		expect(result.data).toEqual({ answers: 1 });
	});
});
