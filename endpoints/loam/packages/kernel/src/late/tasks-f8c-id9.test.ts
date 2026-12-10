/**
 * @fileoverview Regression test for Mail F8c finding ID 9: `task-cancel` on a `starting` record
 * younger than 60 s does NOT return `HOST_LOAM_TASK_UNREADABLE` ("never saw it finish"); it
 * answers the current `starting` state (or a retryable refusal) until the 60 s rule makes it `unreadable`.
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import type { ManifestV5, ProjectionV5 } from '@lushly-dev/loam-manifest';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernel } from '../kernel.js';
import { createFixedEnvironment } from '../testing.js';
import type { KernelPorts, McpToolCallResult, MountTransport } from '../types.js';
import { type StoredTaskV1, TASK_TABLE, type TaskRecordV1 } from './tasks.js';

const ADA = 'mock-user-ada@example.com';

const asResult = (body: unknown): McpToolCallResult => ({
	structuredContent: body,
	content: [{ type: 'text', text: JSON.stringify(body) }],
});

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (disposers.length > 0) await disposers.pop()?.();
});

describe('F8c ID 9: task-cancel on starting record younger than 60 s', () => {
	it('does not answer HOST_LOAM_TASK_UNREADABLE before 60 s, then becomes unreadable at 60 s', async () => {
		let clockMs = Date.parse('2026-12-08T09:00:00Z');
		const store = new MemoryAdapter();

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
				return { result: asResult({ success: true, data: {} }) };
			},
			async getTask() {
				throw new Error('unused');
			},
			async cancelTask() {},
			async close() {},
		};

		const deployment: ProjectionV5 = {
			deployment_version: 5,
			generation: 'id9-test',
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

		const id = 'tsk_cccccccccccccccccccccccccc';
		await store.create<StoredTaskV1>(TASK_TABLE, {
			id,
			workspace: 'personal',
			scope: { workspace: 'personal' },
			person: ADA,
			startedBy: 'person',
			instance: 'mail',
			command: 'mail-sync',
			mutation: true,
			state: 'starting',
			createdAt: clockMs,
			lastReadAt: clockMs,
			expiresAt: clockMs + 86_400_000,
			cancelRequested: false,
		});

		// 5 s old starting record: MUST NOT return HOST_LOAM_TASK_UNREADABLE.
		clockMs += 5_000;
		const early = await kernel.call<{ task: TaskRecordV1 }>('task-cancel', { task: id });
		expect(early.error?.code).not.toBe('HOST_LOAM_TASK_UNREADABLE');
		expect(early.success).toBe(true);
		expect(early.data?.task.state).toBe('starting');

		// At 60 s: becomes unreadable and returns HOST_LOAM_TASK_UNREADABLE.
		clockMs += 55_000;
		const late = await kernel.call('task-cancel', { task: id });
		expect(late.success).toBe(false);
		expect(late.error?.code).toBe('HOST_LOAM_TASK_UNREADABLE');
	});
});
