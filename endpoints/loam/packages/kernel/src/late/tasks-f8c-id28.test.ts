/**
 * @fileoverview Regression test for Mail F8c finding ID 28: agent `task-cancel` on a running
 * mutation task past `upstreamExpiresAt` reconciles it to `unreadable`, journals `task-settle`,
 * and projects `mount-mutated` instead of short-circuiting in `cancelPreflight`.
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

describe('F8c ID 28: agent task-cancel reconciles and settles expired running tasks', () => {
	it('starts a workspace write as the agent, then settles the expired mutation as unreadable and projects mount-mutated', async () => {
		let clockMs = Date.parse('2026-12-08T09:00:00Z');
		const journal = new MemoryJournalSink();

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

		let taskMeta: unknown;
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
			async callToolAsTask(_name, _args, _signal, meta) {
				taskMeta = meta;
				const info: McpTaskInfo = {
					taskId: 'up_id28_1',
					status: 'working',
					createdAt: new Date(clockMs).toISOString(),
					ttlMs: 3_600_000,
					pollIntervalMs: 2_000,
				};
				return { task: info };
			},
			async getTask() {
				throw new Error('unused');
			},
			async cancelTask() {
				throw new Error('should not contact upstream past upstreamExpiresAt');
			},
			async close() {},
		};

		const deployment: ProjectionV5 = {
			deployment_version: 5,
			generation: 'id28-test',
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
					workspace_folder: 'exports',
					expose: { agent: true, palette: true },
					commands: {
						'mail-sync': { effects: ['workspace-write'], expose: { agent: true, palette: true } },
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

		const store = new MemoryAdapter();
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
		await kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'mail',
			command: 'mail-sync',
			mode: 'act',
		});
		await kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'shell',
			command: 'task-cancel',
			mode: 'act',
		});

		const started = await kernel.agent.call<{ task: TaskRecordV1 }>('task-start', {
			command: 'mail-sync',
			input: {},
		});
		expect(started.success).toBe(true);
		expect(taskMeta).toMatchObject({
			'dev.loam/callerKind': 'agent',
			'dev.loam/workspaceFolder': 'exports',
		});
		const taskId = started.data?.task.id as string;

		// Advance clock past upstreamExpiresAt (3_600_000 ms).
		clockMs += 3_600_001;

		const cancelled = await kernel.agent.call('task-cancel', { task: taskId });
		expect(cancelled.success).toBe(false);
		expect(cancelled.error?.code).toBe('HOST_LOAM_TASK_UNREADABLE');

		// Row must now be reconciled to unreadable in store, task-settle journaled once, and mount-mutated projected.
		const stored = await store.get<{ state: string; settled?: boolean }>('task', taskId);
		expect(stored?.state).toBe('unreadable');
		expect(stored?.settled).toBe(true);
		const entries = await journal.read();
		const settles = entries.filter((e) => e.command === 'task-settle');
		expect(settles).toHaveLength(1);
		const listed = await kernel.call<{
			events: Array<{ kind: string; instance?: string; command: string }>;
		}>('event-list', {});
		const mountMutated = (listed.data?.events ?? []).filter((e) => e.kind === 'mount-mutated');
		expect(mountMutated).toHaveLength(1);
		expect(mountMutated[0]).toMatchObject({
			kind: 'mount-mutated',
			instance: 'mail',
			command: 'task-settle',
		});
	});
});
