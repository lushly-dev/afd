/**
 * @fileoverview Regression test for Mail F8c finding ID 2: while a mounted instance is loading or
 * offline (`record.state !== 'ready'` / transport absent), `task-list` still answers from the
 * persisted record and `task-get`/`task-cancel` return `MOUNT_UNREACHABLE` instead of `NOT_FOUND`.
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import type { ManifestV5, ProjectionV5 } from '@lushly-dev/loam-manifest';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernel } from '../kernel.js';
import { createFixedEnvironment } from '../testing.js';
import type { KernelPorts, McpTaskInfo, McpToolCallResult, MountTransport } from '../types.js';
import type { TaskRecordV1 } from './tasks.js';

const asResult = (body: unknown): McpToolCallResult => ({
	structuredContent: body,
	content: [{ type: 'text', text: JSON.stringify(body) }],
});

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (disposers.length > 0) await disposers.pop()?.();
});

describe('F8c ID 2: persisted tasks remain visible when mounted instance is offline', () => {
	it('lists persisted tasks and returns MOUNT_UNREACHABLE on task-get/task-cancel while instance is failed/offline', async () => {
		let clockMs = Date.parse('2026-12-08T09:00:00Z');
		const store = new MemoryAdapter();
		let failConnect = false;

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

		const deployment: ProjectionV5 = {
			deployment_version: 5,
			generation: 'id2-test',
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
						'mail-sync': { expose: { agent: true, palette: true }, task_state: 'mail-status' },
						'mail-status': { expose: { agent: true, palette: true } },
					},
				} as never,
			],
		};

		const makeTransport = (): MountTransport => ({
			async connect() {
				if (failConnect) throw Object.assign(new Error('offline'), { code: 'MOUNT_UNREACHABLE' });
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
							firstClassTools: ['mail-sync', 'mail-status'],
							commands: [
								{ name: 'mail-sync', description: 'Sync' },
								{ name: 'mail-status', description: 'Status' },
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
							mutation: cmd === 'mail-sync',
							...(cmd === 'mail-sync' ? { task: 'optional' } : {}),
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
					taskId: 'up_offline_1',
					status: 'working',
					statusMessage: 'syncing 10%',
					createdAt: new Date(clockMs).toISOString(),
					ttlMs: 3_600_000,
					pollIntervalMs: 2_000,
				};
				return { task: info };
			},
			async getTask() {
				throw Object.assign(new Error('offline'), { code: 'MOUNT_UNREACHABLE' });
			},
			async cancelTask() {
				throw Object.assign(new Error('offline'), { code: 'MOUNT_UNREACHABLE' });
			},
			async close() {},
		});

		const makePorts = (): KernelPorts => ({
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
				return makeTransport();
			},
		});

		// Boot 1: start a task while online.
		const k1 = await createKernel({
			store,
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'desktop',
			clock: () => clockMs,
			deployment,
			ports: makePorts(),
		});
		disposers.push(() => k1.dispose());
		await k1.call('auth-sign-in', {
			method: 'credentials',
			email: 'ada@example.com',
			password: 'dev',
		});
		await k1.startInstances();

		const started = await k1.call<{ task: TaskRecordV1 }>('task-start', {
			command: 'mail-sync',
			input: {},
		});
		expect(started.success, JSON.stringify(started.error)).toBe(true);
		const taskId = started.data?.task.id as string;
		await k1.dispose();

		// Boot 2: reload while the instance is offline (`connect` fails -> record.state === 'failed').
		failConnect = true;
		clockMs += 5_000; // past pollIntervalMs so task-get hits the lane
		const k2 = await createKernel({
			store,
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'desktop',
			clock: () => clockMs,
			deployment,
			ports: makePorts(),
		});
		disposers.push(() => k2.dispose());
		await k2.call('auth-sign-in', {
			method: 'credentials',
			email: 'ada@example.com',
			password: 'dev',
		});
		await k2.startInstances();

		// task-list must still show the persisted task!
		const listed = await k2.call<{ tasks: TaskRecordV1[] }>('task-list', {});
		expect(listed.success).toBe(true);
		expect(listed.data?.tasks.map((t) => t.id)).toContain(taskId);

		// task-get and task-cancel must reach the lane and answer MOUNT_UNREACHABLE (NOT NOT_FOUND!).
		const got = await k2.call('task-get', { task: taskId });
		expect(got.success).toBe(false);
		expect(got.error?.code).toBe('MOUNT_UNREACHABLE');

		const cancelled = await k2.call('task-cancel', { task: taskId });
		expect(cancelled.success).toBe(false);
		expect(cancelled.error?.code).toBe('MOUNT_UNREACHABLE');
	});
});
