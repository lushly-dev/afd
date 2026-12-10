/**
 * @fileoverview Regression test for Mail F8c finding ID 5: `upstreamExpiresAt` is computed from
 * `createdAt + ttlMs` per SEP-2663 / `spec/tasks.md` (not `finishedAt + ttlMs`), and
 * `f8-mail-fixture.ts` reports `(finishedAt - createdAt) + RETENTION_MS`.
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import type { ManifestV5, ProjectionV5 } from '@lushly-dev/loam-manifest';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
import { createF8MailFixture } from '../../scenarios/f8-mail-fixture.js';
import { createKernel } from '../kernel.js';
import { createFixedEnvironment } from '../testing.js';
import type {
	KernelPorts,
	McpTaskInfo,
	McpTaskState,
	McpToolCallResult,
	MountTransport,
} from '../types.js';
import type { TaskRecordV1 } from './tasks.js';

const asResult = (body: unknown): McpToolCallResult => ({
	structuredContent: body,
	content: [{ type: 'text', text: JSON.stringify(body) }],
});

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (disposers.length > 0) await disposers.pop()?.();
});

describe('F8c ID 5: upstreamExpiresAt uses createdAt + ttlMs', () => {
	it('tightens upstreamExpiresAt from createdAt + ttlMs instead of finishedAt + ttlMs', async () => {
		const startMs = Date.parse('2026-12-08T09:00:00Z');
		let clockMs = startMs;
		let getTaskCalls = 0;

		const mailManifest = {
			manifest_version: 2,
			protocol: 1,
			plugin: {
				id: 'mail',
				title: 'Mail',
				version: '0.1.0',
				description: 'Fixture mail mount.',
				kind: 'mounted',
				domains: ['mail'],
			},
			mount: { prefix: 'mail', transport: 'http' },
		} as unknown as ManifestV5;

		const transport: MountTransport = {
			async connect() {
				return { protocolVersion: '2026-07-28' };
			},
			async listTools() {
				return [];
			},
			async callTool(name, args) {
				if (name === 'afd-help') {
					return asResult({
						success: true,
						data: {
							toolStrategy: 'hybrid',
							firstClassTools: ['mail-sync'],
							commands: [{ name: 'mail-sync', description: 'Sync' }],
						},
					});
				}
				if (name === 'afd-detail') {
					const asked = (args as { command: string[] }).command;
					return asResult({
						success: true,
						data: asked.map((cmd) => ({
							name: cmd,
							title: cmd,
							description: `Tool ${cmd}`,
							mutation: true,
							task: 'optional',
							inputSchema: { type: 'object', properties: {} },
							found: true,
							callable: true,
						})),
					});
				}
				return asResult({ success: true, data: {} });
			},
			async callToolAsTask() {
				const info: McpTaskInfo = {
					taskId: 'up_id5_1',
					status: 'working',
					createdAt: new Date(startMs).toISOString(),
					ttlMs: 3_600_000,
					pollIntervalMs: 2_000,
				};
				return { task: info };
			},
			async getTask(): Promise<McpTaskState> {
				getTaskCalls += 1;
				// Finished at startMs + 60_000 with 60_000 ms retention => total ttlMs from createdAt = 120_000.
				return {
					taskId: 'up_id5_1',
					status: 'completed',
					createdAt: new Date(startMs).toISOString(),
					lastUpdatedAt: new Date(startMs + 60_000).toISOString(),
					ttlMs: 120_000,
					result: asResult({ success: true, data: { ok: true } }),
				};
			},
			async cancelTask() {},
			async close() {},
		};

		const deployment: ProjectionV5 = {
			deployment_version: 5,
			generation: 'id5-test',
			workspace: { id: 'personal', name: 'Personal' },
			sandbox_origin: null,
			identity: { mode: 'local' },
			host: { kind: 'desktop' },
			apps: [
				{
					instance: 'mail',
					app: 'mail',
					package: 'apps/mail/',
					order: 1,
					prefix: 'mail',
					audience: 'person',
					transport: 'http',
					route: 'mounts/mail/mcp',
					labels: 'per-part',
					approvals: 'none',
					tasks: true,
					expose: { agent: true, palette: true },
					commands: { 'mail-sync': { expose: { agent: true, palette: true } } },
				} as never,
			],
		};

		const ports: KernelPorts = {
			baseUrl: 'http://loam.test/',
			async fetchJson() {
				return structuredClone(mailManifest);
			},
			async fetchText() {
				throw new Error('no text');
			},
			async importNative() {
				throw new Error('no native');
			},
			openHandlerFrame() {
				throw new Error('no frame');
			},
			async mountTransport() {
				return transport;
			},
		};

		const kernel = await createKernel({
			store: new MemoryAdapter(),
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'desktop',
			clock: () => clockMs,
			deployment,
			ports,
		});
		disposers.push(() => kernel.dispose());
		await kernel.call('auth-sign-in', {
			method: 'credentials',
			email: 'ada@example.com',
			password: 'dev',
		});
		await kernel.startInstances();

		const started = await kernel.call<{ task: TaskRecordV1 }>('task-start', {
			command: 'mail-sync',
			input: {},
		});
		const taskId = started.data?.task.id as string;

		// Read at startMs + 110_000 (just before createdAt + 120_000 expiry).
		clockMs = startMs + 110_000;
		const first = await kernel.call('task-get', { task: taskId });
		expect(first.success).toBe(true);
		expect(getTaskCalls).toBe(1);

		// At startMs + 125_000 (past createdAt + 120_000, but before finishedAt(110_000) + 120_000 = 230_000),
		// Loam must NOT send getTask again and must return HOST_LOAM_TASK_RESULT_GONE.
		clockMs = startMs + 125_000;
		const second = await kernel.call('task-get', { task: taskId });
		expect(second.success).toBe(true);
		expect(getTaskCalls).toBe(1);
		expect(second.warnings?.some((w) => w.code === 'HOST_LOAM_TASK_RESULT_GONE')).toBe(true);

		// Also verify f8-mail-fixture reports (finishedAt - createdAt) + RETENTION_MS.
		let fixtureNow = startMs;
		const fixture = createF8MailFixture(() => fixtureNow);
		const fixtureTransport = fixture.transport();
		const created = (await fixtureTransport.callToolAsTask?.('mail-sync', { account: 1 })) as {
			task: McpTaskInfo;
		};
		fixtureNow += 120_000; // pass ends at start + 90_000 (PASS_DURATION_MS)
		const state = await fixtureTransport.getTask?.(created.task.taskId);
		expect(state?.status).toBe('completed');
		// ttlMs must exceed RETENTION_MS (3_600_000) by elapsed runtime (90_000).
		expect(state?.ttlMs).toBe(90_000 + 3_600_000);
	});
});
