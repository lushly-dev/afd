/**
 * @fileoverview Regression test for Mail F8c finding ID 6: concurrency serialization in `tasks.ts`:
 * 1. Overlapping `task-get` calls on a newly completed task journal `task-settle` ONCE.
 * 2. Concurrent `task-start` calls at 7 running tasks respect the 8-per-instance bound.
 * 3. A `starting` row settled to `unreadable` while `callToolAsTask` is in flight is NOT overwritten
 *    with `working` when `callToolAsTask` later resolves.
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { type JournalEntry, MemoryJournalSink } from '@lushly-dev/afd-core';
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
import { type StoredTaskV1, TASK_TABLE, type TaskRecordV1 } from './tasks.js';

const asResult = (body: unknown): McpToolCallResult => ({
	structuredContent: body,
	content: [{ type: 'text', text: JSON.stringify(body) }],
});

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (disposers.length > 0) await disposers.pop()?.();
});

describe('F8c ID 6: per-task-id and per-person concurrency serialization', () => {
	it('prevents double task-settle, concurrent 8-per-instance bypass, and working overwriting unreadable', async () => {
		let clockMs = Date.parse('2026-12-08T09:00:00Z');
		const store = new MemoryAdapter();
		const journal = new MemoryJournalSink();
		let seq = 0;
		const tasks = new Map<string, McpTaskState>();
		let getGate: (() => void) | undefined;
		let startGate: (() => void) | undefined;
		const cancelledUpstream: string[] = [];

		const mailManifest = {
			manifest_version: 2,
			protocol: 1,
			plugin: {
				id: 'mail',
				title: 'Mail',
				version: '0.1.0',
				description: 'Mail mount.',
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
				if (startGate) {
					await new Promise<void>((resolve) => {
						const prev = startGate;
						startGate = undefined;
						prev?.();
						setTimeout(resolve, 15);
					});
				}
				const id = `up_conc_${++seq}`;
				const info: McpTaskInfo = {
					taskId: id,
					status: 'working',
					createdAt: new Date(clockMs).toISOString(),
					ttlMs: 3_600_000,
					pollIntervalMs: 2_000,
				};
				tasks.set(id, { ...info });
				return { task: info };
			},
			async getTask(id) {
				if (getGate) {
					await new Promise<void>((resolve) => {
						setTimeout(resolve, 15);
					});
				}
				const found = tasks.get(id);
				if (!found) throw Object.assign(new Error('unknown'), { code: 'MOUNT_TASK_UNKNOWN' });
				return structuredClone(found);
			},
			async cancelTask(id) {
				cancelledUpstream.push(id);
				return { status: 'cancelled' };
			},
			async close() {},
		};

		const deployment: ProjectionV5 = {
			deployment_version: 5,
			generation: 'id6-test',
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
			store,
			storeKind: 'memory',
			journal,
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

		// 1. Overlapping task-get calls on a newly completed task must journal task-settle ONCE.
		const s1 = await kernel.call<{ task: TaskRecordV1 }>('task-start', {
			command: 'mail-sync',
			input: {},
		});
		const taskId = s1.data?.task.id as string;
		const up1 = (await store.get<StoredTaskV1>(TASK_TABLE, taskId))?.upstream as string;
		tasks.set(up1, {
			...(tasks.get(up1) as McpTaskState),
			status: 'completed',
			result: asResult({ success: true, data: { ok: true } }),
		});
		clockMs += 5_000;
		getGate = () => {};
		const [g1, g2] = await Promise.all([
			kernel.call('task-get', { task: taskId }),
			kernel.call('task-get', { task: taskId }),
		]);
		getGate = undefined;
		expect(g1.success && g2.success).toBe(true);
		const settles = (await journal.read()).filter(
			(e: JournalEntry) =>
				e.command === 'task-settle' && (e.input as { task: string }).task === taskId
		);
		expect(settles).toHaveLength(1);

		// 2. Concurrent task-start calls cannot bypass 8-per-instance running limit.
		for (let i = 0; i < 7; i++) {
			const r = await kernel.call('task-start', { command: 'mail-sync', input: {} });
			expect(r.success).toBe(true);
		}
		const [r8, r9] = await Promise.all([
			kernel.call('task-start', { command: 'mail-sync', input: {} }),
			kernel.call('task-start', { command: 'mail-sync', input: {} }),
		]);
		const successes = [r8, r9].filter((r) => r.success);
		const limited = [r8, r9].filter((r) => !r.success && r.error?.code === 'RATE_LIMITED');
		expect(successes).toHaveLength(1);
		expect(limited).toHaveLength(1);

		// 3. A starting row settled to unreadable while callToolAsTask is in flight is NOT overwritten with working.
		// Cancel all 8 running tasks first so we have room to start one more.
		const running =
			(await kernel.call<{ tasks: TaskRecordV1[] }>('task-list', { state: 'running' })).data
				?.tasks ?? [];
		for (const row of running) {
			await kernel.call('task-cancel', { task: row.id });
		}
		let releaseStart!: () => void;
		const inFlight = new Promise<void>((resolve) => {
			releaseStart = resolve;
		});
		let enteredStart!: () => void;
		const startReached = new Promise<void>((resolve) => {
			enteredStart = resolve;
		});
		transport.callToolAsTask = async () => {
			enteredStart();
			await inFlight;
			const id = `up_late_${++seq}`;
			const info: McpTaskInfo = {
				taskId: id,
				status: 'working',
				createdAt: new Date(clockMs).toISOString(),
				ttlMs: 3_600_000,
				pollIntervalMs: 2_000,
			};
			tasks.set(id, { ...info });
			return { task: info };
		};

		const lateStartPromise = kernel.call('task-start', { command: 'mail-sync', input: {} });
		await startReached;
		// Advance past 60 s and reconcile via task-list so the starting row settles to unreadable!
		clockMs += 65_000;
		const listedAfterTimeout = await kernel.call<{ tasks: TaskRecordV1[] }>('task-list', {
			state: 'unreadable',
		});
		expect(listedAfterTimeout.data?.tasks.length).toBeGreaterThanOrEqual(1);
		const unreadableId = listedAfterTimeout.data?.tasks[0]?.id as string;

		releaseStart();
		const lateResult = await lateStartPromise;
		expect(lateResult.success).toBe(false);
		expect(lateResult.error?.code).toBe('HOST_LOAM_TASK_UNREADABLE');
		const storedAfter = await store.get<StoredTaskV1>(TASK_TABLE, unreadableId);
		expect(storedAfter?.state).toBe('unreadable');
		expect(cancelledUpstream.some((id) => id.startsWith('up_late_'))).toBe(true);
	});
});
