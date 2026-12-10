/**
 * @fileoverview Browser lane MCP Tasks tests (Mail F8d, tasks/spec.md §5.1–§5.2, §7.2):
 * lazy second modern-only transport with `tasks: true`, 2025 fallback with no second transport,
 * `-32021` -> `MOUNT_TASK_REQUIRED` on `callTool` alone, `-32602` -> `MOUNT_TASK_UNKNOWN` on
 * `getTask`/`cancelTask`, `429 RATE_LIMITED` on hosted lane vs static deployment, and `ports.ts` wiring.
 */

import {
	MODERN_PROTOCOL_VERSION,
	type StreamableHttpTransportOptions,
} from '@lushly-dev/afd-client/streamable-http';
import type { McpRequest, McpResponse } from '@lushly-dev/afd-core';
import type { MountTransport } from '@lushly-dev/loam-kernel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMountTransport, RELAY_REFUSAL } from './mount.js';
import { webPorts } from './ports.js';

interface RecordedTransport {
	url: string;
	options: StreamableHttpTransportOptions;
	connected: boolean;
	disconnected: number;
	sent: McpRequest[];
}

function makeFakeTransport(config: {
	primaryVersion?: string;
	tasksVersion?: string;
	onSend?: (
		req: McpRequest,
		instance: RecordedTransport,
		index: number
	) => Promise<McpResponse> | McpResponse;
}) {
	const instances: RecordedTransport[] = [];
	class FakeTransport {
		readonly record: RecordedTransport;
		readonly index: number;
		protocolVersion: string | undefined;

		constructor(url: string, options: StreamableHttpTransportOptions) {
			this.index = instances.length;
			this.record = { url, options, connected: false, disconnected: 0, sent: [] };
			instances.push(this.record);
		}

		async connect(): Promise<void> {
			this.record.connected = true;
			this.protocolVersion =
				this.index === 0
					? (config.primaryVersion ?? MODERN_PROTOCOL_VERSION)
					: (config.tasksVersion ?? MODERN_PROTOCOL_VERSION);
		}

		disconnect(): void {
			this.record.connected = false;
			this.record.disconnected += 1;
		}

		async send(req: McpRequest): Promise<McpResponse> {
			this.record.sent.push(req);
			if (config.onSend) return config.onSend(req, this.record, this.index);
			return { jsonrpc: '2.0', id: req.id, result: {} };
		}
	}
	return { FakeTransport: FakeTransport as never, instances };
}

describe('Browser lane MCP Tasks (F8d §5.1–§5.2, §7.2)', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('opens the second modern+tasks transport lazily only for task methods and keeps inline calls on the first (T-K10)', async () => {
		const { FakeTransport, instances } = makeFakeTransport({
			onSend: (req, rec) => {
				if (req.method === 'tools/call' && rec.options.tasks) {
					return {
						jsonrpc: '2.0',
						id: req.id,
						result: {
							resultType: 'task',
							taskId: 'up_browser_1',
							status: 'working',
							createdAt: '2026-12-08T09:00:00Z',
							ttlMs: 3_600_000,
							pollIntervalMs: 2_000,
						},
					};
				}
				if (req.method === 'tools/call') {
					return {
						jsonrpc: '2.0',
						id: req.id,
						result: { structuredContent: { success: true, data: { inline: true } } },
					};
				}
				if (req.method === 'tasks/get') {
					return {
						jsonrpc: '2.0',
						id: req.id,
						result: {
							taskId: 'up_browser_1',
							status: 'working',
							statusMessage: '50%',
							createdAt: '2026-12-08T09:00:00Z',
							ttlMs: 3_600_000,
							pollIntervalMs: 2_000,
						},
					};
				}
				if (req.method === 'tasks/cancel') {
					return {
						jsonrpc: '2.0',
						id: req.id,
						result: { status: 'cancelled', statusMessage: 'stopped' },
					};
				}
				return { jsonrpc: '2.0', id: req.id, result: {} };
			},
		});

		const transport = createMountTransport('https://loam.test/mounts/mail/mcp', FakeTransport, {
			tasks: true,
		});
		expect(await transport.connect()).toEqual({ protocolVersion: MODERN_PROTOCOL_VERSION });
		// Primary transport only; second is NOT opened at connect time.
		expect(instances).toHaveLength(1);
		expect(instances[0]?.options.mode).toBe('auto');
		expect(instances[0]?.options.tasks).toBeUndefined();

		// Inline call uses primary transport without tasks extension.
		const inline = await transport.callTool('mail-sync', { account: 1 });
		expect(inline).toEqual({ structuredContent: { success: true, data: { inline: true } } });
		expect(instances).toHaveLength(1);

		// First task call lazily opens second transport with `mode: 'modern'` and `tasks: true`.
		const started = await transport.callToolAsTask?.('mail-sync', { account: 1 });
		expect(instances).toHaveLength(2);
		expect(instances[1]?.options.mode).toBe('modern');
		expect(instances[1]?.options.tasks).toBe(true);
		expect(started).toMatchObject({ task: { taskId: 'up_browser_1', status: 'working' } });

		// Subsequent getTask and cancelTask reuse the same second transport.
		const state = await transport.getTask?.('up_browser_1');
		expect(state).toMatchObject({
			taskId: 'up_browser_1',
			status: 'working',
			statusMessage: '50%',
		});
		const cancelled = await transport.cancelTask?.('up_browser_1');
		expect(cancelled).toEqual({ status: 'cancelled', statusMessage: 'stopped' });
		expect(instances).toHaveLength(2);
		expect(instances[1]?.sent.map((m) => m.method)).toEqual([
			'tools/call',
			'tasks/get',
			'tasks/cancel',
		]);

		await transport.close();
		expect(instances[0]?.disconnected).toBe(1);
		expect(instances[1]?.disconnected).toBe(1);
	});

	it('returns `{ result }` from callToolAsTask when the server answers inline', async () => {
		const { FakeTransport } = makeFakeTransport({
			onSend: (req) => ({
				jsonrpc: '2.0',
				id: req.id,
				result: { structuredContent: { success: true, data: { ranInline: true } } },
			}),
		});
		const transport = createMountTransport('https://loam.test/mounts/mail/mcp', FakeTransport, {
			tasks: true,
		});
		await transport.connect();
		const res = await transport.callToolAsTask?.('mail-sync', {});
		expect(res).toEqual({
			result: { structuredContent: { success: true, data: { ranInline: true } } },
		});
	});

	it('never opens the second transport when the primary negotiated a 2025 era (§5.2)', async () => {
		const { FakeTransport, instances } = makeFakeTransport({ primaryVersion: '2025-11-25' });
		const transport = createMountTransport('https://loam.test/mounts/mail/mcp', FakeTransport, {
			tasks: true,
		});
		expect(await transport.connect()).toEqual({ protocolVersion: '2025-11-25' });
		await expect(transport.callToolAsTask?.('mail-sync', {})).rejects.toMatchObject({
			code: 'HOST_LOAM_TASK_NOT_SUPPORTED',
		});
		await expect(transport.getTask?.('up_1')).rejects.toMatchObject({
			code: 'HOST_LOAM_TASK_NOT_SUPPORTED',
		});
		await expect(transport.cancelTask?.('up_1')).rejects.toMatchObject({
			code: 'HOST_LOAM_TASK_NOT_SUPPORTED',
		});
		expect(instances).toHaveLength(1);
	});

	it('maps -32021 to MOUNT_TASK_REQUIRED on callTool only, and -32602 to MOUNT_TASK_UNKNOWN on getTask/cancelTask (T-K6, T-K7)', async () => {
		const { FakeTransport } = makeFakeTransport({
			onSend: (req) => {
				if (req.method === 'tools/call') {
					return {
						jsonrpc: '2.0',
						id: req.id,
						error: { code: -32021, message: 'Tasks capability required' },
					};
				}
				return {
					jsonrpc: '2.0',
					id: req.id,
					error: { code: -32602, message: 'Task not found' },
				};
			},
		});
		const transport = createMountTransport('https://loam.test/mounts/mail/mcp', FakeTransport, {
			tasks: true,
		});
		await transport.connect();
		await expect(transport.callTool('mail-big', {})).rejects.toMatchObject({
			code: 'MOUNT_TASK_REQUIRED',
		});
		// On callToolAsTask, -32021 is NOT mapped to MOUNT_TASK_REQUIRED (extension was already declared).
		await expect(transport.callToolAsTask?.('mail-big', {})).rejects.toMatchObject({
			code: 'MOUNT_RESULT_INVALID',
		});
		await expect(transport.getTask?.('missing')).rejects.toMatchObject({
			code: 'MOUNT_TASK_UNKNOWN',
		});
		await expect(transport.cancelTask?.('missing')).rejects.toMatchObject({
			code: 'MOUNT_TASK_UNKNOWN',
		});
	});

	it('propagates 429 RATE_LIMITED from the hosted relay mark, while static deployments ignore the mark (§7.2, §7.3)', async () => {
		const rateLimitedBody = JSON.stringify({
			code: 'RATE_LIMITED',
			message: 'Too many tasks',
			suggestion: 'Wait',
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => {
				return new Response(rateLimitedBody, {
					status: 429,
					headers: { 'content-type': 'application/json', [RELAY_REFUSAL]: '1' },
				});
			})
		);

		const makeFetchDrivingTransport = () => {
			class FetchTransport {
				protocolVersion = MODERN_PROTOCOL_VERSION;
				constructor(
					private readonly url: string,
					private readonly options: StreamableHttpTransportOptions
				) {}
				async connect(): Promise<void> {}
				disconnect(): void {}
				async send(req: McpRequest): Promise<McpResponse> {
					const fn = this.options.fetch ?? fetch;
					const res = await fn(this.url, { method: 'POST', body: JSON.stringify(req) });
					if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
					return (await res.json()) as McpResponse;
				}
			}
			return FetchTransport as never;
		};

		// Hosted lane (`relay` set): reads `Loam-Relay-Refusal: 1` -> `RATE_LIMITED`.
		const hosted = createMountTransport(
			'https://loam.test/mounts/work/mcp',
			makeFetchDrivingTransport(),
			{ relay: () => {}, tasks: true }
		);
		await hosted.connect();
		await expect(hosted.callToolAsTask?.('work-rebuild', {})).rejects.toMatchObject({
			code: 'RATE_LIMITED',
		});

		// Static deployment (`relay` unset): never reads `Loam-Relay-Refusal` (#3837) -> `MOUNT_UNREACHABLE`.
		const staticLane = createMountTransport(
			'https://static.test/mounts/mail/mcp',
			makeFetchDrivingTransport(),
			{ relay: false, tasks: true }
		);
		await staticLane.connect();
		await expect(staticLane.callToolAsTask?.('mail-sync', {})).rejects.toMatchObject({
			code: 'MOUNT_UNREACHABLE',
		});
	});

	it('omits task methods when `tasks: false`, and webPorts forwards `entry.tasks` without claiming approvals', async () => {
		const { FakeTransport } = makeFakeTransport({});
		const withoutTasks = createMountTransport('https://loam.test/mounts/a/mcp', FakeTransport, {
			tasks: false,
		});
		expect(withoutTasks.callToolAsTask).toBeUndefined();
		expect(withoutTasks.getTask).toBeUndefined();
		expect(withoutTasks.cancelTask).toBeUndefined();

		const calls: Array<{ url: string; relayed?: boolean; tasks?: boolean }> = [];
		const stub = {
			connect: async () => ({ protocolVersion: MODERN_PROTOCOL_VERSION }),
			callTool: async () => ({ structuredContent: { success: true } }),
			listTools: async () => [],
			close: async () => {},
		} as unknown as MountTransport;
		const ports = webPorts(
			{} as Document,
			'https://loam.test/',
			null,
			() => Promise.reject(new Error('no view')),
			async () => ({
				createMountTransport: (url, relayed, tasks) => {
					calls.push({ url, relayed, tasks });
					return stub;
				},
				createDesktopMountTransport: () => Promise.reject(new Error('no desktop')) as never,
			}),
			false,
			true
		);
		const t1 = await ports.mountTransport(
			{ instance: 'work', tasks: true } as never,
			'https://loam.test/mounts/work/mcp'
		);
		expect(await t1.connect()).toEqual({ protocolVersion: MODERN_PROTOCOL_VERSION });
		const t2 = await ports.mountTransport(
			{ instance: 'plain' } as never,
			'https://loam.test/mounts/plain/mcp'
		);
		expect(await t2.connect()).toEqual({ protocolVersion: MODERN_PROTOCOL_VERSION });
		expect(calls).toEqual([
			{ url: 'https://loam.test/mounts/work/mcp', relayed: true, tasks: true },
			{ url: 'https://loam.test/mounts/plain/mcp', relayed: true, tasks: false },
		]);
	});

	it('resets the lazy tasks transport on MOUNT_SESSION_UNKNOWN and on close(), and fails cut tasks/get SSE streams immediately', async () => {
		// 1. MOUNT_SESSION_UNKNOWN resets tasks transport so the next task call reconnects and opens a fresh tasks transport.
		const unknownBody = JSON.stringify({
			code: 'MOUNT_SESSION_UNKNOWN',
			message: 'Unknown session',
			suggestion: 'Retry',
		});
		let fetchStep = 0;
		vi.stubGlobal(
			'fetch',
			vi.fn(async (_url: unknown, init?: RequestInit) => {
				const parsed = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
				fetchStep++;
				if (fetchStep === 1) {
					return new Response(unknownBody, {
						status: 404,
						headers: { 'content-type': 'application/json', [RELAY_REFUSAL]: '1' },
					});
				}
				return new Response(
					JSON.stringify({
						jsonrpc: '2.0',
						id: parsed.id,
						result: { taskId: 'up_1', status: 'working', createdAt: '2026-12-08T09:00:00Z' },
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			})
		);
		const created: Array<{ options: StreamableHttpTransportOptions; disconnected: number }> = [];
		class SessionFetchTransport {
			protocolVersion = MODERN_PROTOCOL_VERSION;
			readonly rec: { options: StreamableHttpTransportOptions; disconnected: number };
			constructor(
				private readonly url: string,
				private readonly options: StreamableHttpTransportOptions
			) {
				this.rec = { options, disconnected: 0 };
				created.push(this.rec);
			}
			async connect(): Promise<void> {}
			disconnect(): void {
				this.rec.disconnected += 1;
			}
			async send(req: McpRequest): Promise<McpResponse> {
				const fn = this.options.fetch ?? fetch;
				const res = await fn(this.url, { method: 'POST', body: JSON.stringify(req) });
				return (await res.json()) as McpResponse;
			}
		}
		const sessionTransport = createMountTransport(
			'https://loam.test/mounts/work/mcp',
			SessionFetchTransport as never,
			{ relay: () => {}, tasks: true }
		);
		await sessionTransport.connect();
		await expect(sessionTransport.getTask?.('up_1')).rejects.toMatchObject({
			code: 'MOUNT_SESSION_UNKNOWN',
		});
		// Both primary and lazy tasks transport were disconnected on MOUNT_SESSION_UNKNOWN.
		expect(created).toHaveLength(2);
		expect(created[0]?.disconnected).toBe(1);
		expect(created[1]?.disconnected).toBe(1);
		// Next getTask reconnects primary and opens a fresh 3rd (2nd tasks) transport.
		const recovered = await sessionTransport.getTask?.('up_1');
		expect(recovered).toMatchObject({ taskId: 'up_1', status: 'working' });
		expect(created).toHaveLength(3);

		// 2. close() resets the tasks transport; reconnecting and calling getTask opens a fresh tasks transport.
		await sessionTransport.close();
		expect(created[2]?.disconnected).toBe(1);
		await sessionTransport.connect();
		await sessionTransport.getTask?.('up_1');
		expect(created).toHaveLength(4);

		// 3. tasks/get SSE stream cut without a JSON-RPC response emits synthetic cut error -> MOUNT_UNREACHABLE.
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => {
				const body = new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(
							new TextEncoder().encode(
								'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n'
							)
						);
						controller.close();
					},
				});
				return new Response(body, {
					status: 200,
					headers: { 'content-type': 'text/event-stream' },
				});
			})
		);
		let sawCut = false;
		class SseTransport {
			protocolVersion = MODERN_PROTOCOL_VERSION;
			constructor(
				private readonly url: string,
				private readonly options: StreamableHttpTransportOptions
			) {}
			async connect(): Promise<void> {}
			disconnect(): void {}
			async send(req: McpRequest): Promise<McpResponse> {
				const fn = this.options.fetch ?? fetch;
				const res = await fn(this.url, { method: 'POST', body: JSON.stringify(req) });
				const text = await res.text();
				const events = text
					.split('\n\n')
					.map((block) => block.trim())
					.filter(Boolean)
					.map((block) => JSON.parse(block.replace(/^data:\s*/, '')) as McpResponse);
				const answer = events.find((e) => e.id === req.id);
				if (!answer) throw new Error('stream ended without response');
				if (
					typeof (answer.error?.data as Record<string, unknown> | undefined)?.['dev.loam/cut'] ===
					'string'
				) {
					sawCut = true;
				}
				return answer;
			}
		}
		const cutTransport = createMountTransport(
			'https://loam.test/mounts/work/mcp',
			SseTransport as never,
			{ tasks: true }
		);
		await cutTransport.connect();
		await expect(cutTransport.getTask?.('up_cut')).rejects.toMatchObject({
			code: 'MOUNT_UNREACHABLE',
		});
		expect(sawCut).toBe(true);
	});
});
