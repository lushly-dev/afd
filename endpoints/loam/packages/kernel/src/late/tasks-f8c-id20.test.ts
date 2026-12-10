/**
 * @fileoverview Regression test for Mail F8c finding ID 20:
 * - Untrusted `statusMessage` returned by `task-start` and `task-cancel` taints copilot context.
 * - `task-list` called by an app (`callerapp`) records app-level taint in `copilot-app-taint`
 *   for every unique instance whose returned row has a non-empty `statusMessage`.
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import type { ManifestV5, ProjectionV5 } from '@lushly-dev/loam-manifest';
import { type AppDefinitionV1, defineApp, success } from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
import { APP_TAINT_TABLE, type AppTaintV1 } from '../copilot/taint.js';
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

describe('F8c ID 20: taint on task-start, task-cancel, and app task-list statusMessage', () => {
	it('taints copilot on task-start/task-cancel statusMessage and records app-level taint on app task-list', async () => {
		const clockMs = Date.parse('2026-12-08T09:00:00Z');
		const store = new MemoryAdapter();
		let seq = 0;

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

		const callerAppManifest = {
			manifest_version: 3,
			protocol: 1,
			plugin: {
				id: 'callerapp',
				title: 'Caller App',
				version: '0.1.0',
				description: 'App calling mail-sync.',
				kind: 'native',
				domains: ['callerapp'],
			},
			native: { entry: 'dist/native.js' },
			app: { scope_levels: ['workspace', 'project'] },
			grants: [{ name: 'calls', reason: 'Calls mail.' }],
			calls: [{ app: 'mail', commands: ['mail-sync'] }],
			commands: [
				{
					name: 'callerapp-noop',
					title: 'Noop',
					description: 'Noop',
					effects: ['inspect'],
					input_schema: { type: 'object', properties: {}, additionalProperties: false },
				},
			],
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
					taskId: `up_taint_${++seq}`,
					status: 'working',
					statusMessage: 'untrusted start message from mail',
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
				return { status: 'cancelled', statusMessage: 'untrusted cancel message from mail' };
			},
			async close() {},
		};

		const deployment: ProjectionV5 = {
			deployment_version: 5,
			generation: 'id20-test',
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
					labels: 'whole',
					approvals: 'none',
					tasks: true,
					expose: { agent: true, palette: true },
					commands: { 'mail-sync': { expose: { agent: true, palette: true, apps: true } } },
				} as never,
				{ instance: 'callerapp', app: 'callerapp', package: 'apps/callerapp/', order: 2 },
			],
		};

		const manifests: Record<string, ManifestV5> = {
			mail: mailManifest,
			callerapp: callerAppManifest,
		};
		const defs: Record<string, AppDefinitionV1> = {
			callerapp: defineApp({
				sdk: 1,
				handlers: { 'callerapp-noop': async () => success({ ok: true }) },
			}),
		};

		const ports: KernelPorts = {
			baseUrl: 'http://loam.test/',
			async fetchJson(url) {
				const m = /\/apps\/([^/]+)\/app-manifest\.json$/.exec(url);
				return structuredClone(manifests[m?.[1] ?? ''] as ManifestV5);
			},
			async fetchText() {
				throw new Error('no text');
			},
			async importNative(url) {
				const m = /\/apps\/([^/]+)\//.exec(url);
				return defs[m?.[1] ?? ''] as AppDefinitionV1;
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

		// 1. task-start returning non-empty statusMessage MUST taint via onLabels.
		let startLabels: { sources?: string[] } | undefined;
		const started = await kernel.agent.call<{ task: TaskRecordV1 }>(
			'task-start',
			{ command: 'mail-sync', input: {} },
			{
				onLabels: (labels) => {
					startLabels = labels;
				},
			}
		);
		expect(started.success).toBe(true);
		expect(startLabels?.sources).toContain('mail');

		// 2. task-cancel returning non-empty statusMessage MUST taint via onLabels.
		let cancelLabels: { sources?: string[] } | undefined;
		const cancelled = await kernel.agent.call(
			'task-cancel',
			{ task: started.data?.task.id },
			{
				onLabels: (labels) => {
					cancelLabels = labels;
				},
			}
		);
		expect(cancelled.success).toBe(true);
		expect(cancelLabels?.sources).toContain('mail');

		// 3. App calling task-list with a row carrying non-empty statusMessage MUST record app-level taint!
		const appStarted = await kernel
			.appPort('callerapp')
			.call<{ task: TaskRecordV1 }>('task-start', { command: 'mail-sync', input: {} });
		expect(appStarted.success).toBe(true);
		// Clear app-taint table to isolate task-list's own recording.
		const before = (await store.list<AppTaintV1>(APP_TAINT_TABLE)).data;
		for (const row of before) await store.remove(APP_TAINT_TABLE, row.id);

		const appListed = await kernel.appPort('callerapp').call('task-list', {});
		expect(appListed.success).toBe(true);
		const after = (await store.list<AppTaintV1>(APP_TAINT_TABLE)).data;
		expect(after.some((row) => row.instance === 'callerapp' && row.source === 'mail')).toBe(true);
	});
});
