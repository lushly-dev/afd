/**
 * @fileoverview Regression test for Mail F8c finding ID 4:
 * - `task-start` step-1 refusals (`COMMAND_NOT_FOUND`, `COMMAND_NOT_EXPOSED`) equal direct calls whole.
 * - Store write failure emits registered `INTERNAL_ERROR` (`retryable: true`), not unregistered `STORE_UNAVAILABLE`.
 * - `input_required` does not emit unregistered `HOST_LOAM_TASK_INPUT_REQUIRED`.
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import type { ManifestV5, ProjectionV5 } from '@lushly-dev/loam-manifest';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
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

describe('F8c ID 4: step-1 refusal parity and registered error/warning codes', () => {
	it('matches direct-call error objects, uses INTERNAL_ERROR on store failure, and omits unregistered input_required code', async () => {
		let clockMs = Date.parse('2026-12-08T09:00:00Z');
		const baseStore = new MemoryAdapter();
		let failTaskWrites = false;
		const store = new Proxy(baseStore, {
			get(target, prop, receiver) {
				if (prop === 'batchTyped') {
					return async (ops: readonly { table?: string }[]) => {
						if (failTaskWrites && ops.some((o) => o.table === 'task')) {
							return { results: [], summary: { total: ops.length, succeeded: 0, failed: 1 } };
						}
						return target.batchTyped(ops as never);
					};
				}
				const value = Reflect.get(target, prop, receiver);
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});

		const tasks = new Map<string, McpTaskState>();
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
							firstClassTools: ['mail-sync', 'mail-hidden'],
							commands: [
								{ name: 'mail-sync', description: 'Sync' },
								{ name: 'mail-hidden', description: 'Hidden' },
							],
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
					taskId: 'up_id4_1',
					status: 'working',
					createdAt: new Date(clockMs).toISOString(),
					ttlMs: 3_600_000,
					pollIntervalMs: 2_000,
				};
				tasks.set(info.taskId, { ...info });
				return { task: info };
			},
			async getTask(id) {
				const found = tasks.get(id);
				if (!found) throw Object.assign(new Error('unknown'), { code: 'MOUNT_TASK_UNKNOWN' });
				return structuredClone(found);
			},
			async cancelTask() {},
			async close() {},
		};

		const deployment: ProjectionV5 = {
			deployment_version: 5,
			generation: 'id4-test',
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
					commands: {
						'mail-sync': { expose: { agent: true, palette: true } },
						'mail-hidden': { expose: { agent: false, palette: false } },
					},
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
			store,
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

		// 1. Step-1 refusals equal direct calls whole (palette & agent).
		const directMissing = await kernel.call('does-not-exist', {});
		const taskMissing = await kernel.call('task-start', { command: 'does-not-exist', input: {} });
		expect(taskMissing.error).toEqual(directMissing.error);

		const directUnexposed = await kernel.agent.call('mail-hidden', {});
		const taskUnexposed = await kernel.agent.call('task-start', {
			command: 'mail-hidden',
			input: {},
		});
		expect(taskUnexposed.error).toEqual(directUnexposed.error);

		// 2. Store failure emits registered INTERNAL_ERROR (retryable: true), never STORE_UNAVAILABLE.
		failTaskWrites = true;
		const storeFailed = await kernel.call('task-start', { command: 'mail-sync', input: {} });
		failTaskWrites = false;
		expect(storeFailed.success).toBe(false);
		expect(storeFailed.error?.code).toBe('INTERNAL_ERROR');
		expect(storeFailed.error?.retryable).toBe(true);

		// 3. input_required does not emit unregistered HOST_LOAM_TASK_INPUT_REQUIRED warning.
		const started = await kernel.call<{ task: TaskRecordV1 }>('task-start', {
			command: 'mail-sync',
			input: {},
		});
		expect(started.success).toBe(true);
		tasks.set('up_id4_1', {
			...(tasks.get('up_id4_1') as McpTaskState),
			status: 'input_required',
		});
		clockMs += 5_000;
		const got = await kernel.call<{ task: TaskRecordV1 }>('task-get', {
			task: started.data?.task.id,
		});
		expect(got.success).toBe(true);
		expect(got.data?.task.state).toBe('input_required');
		expect((got.warnings ?? []).some((w) => w.code === 'HOST_LOAM_TASK_INPUT_REQUIRED')).toBe(
			false
		);
	});
});
