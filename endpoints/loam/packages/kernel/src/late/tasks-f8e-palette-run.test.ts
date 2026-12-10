/**
 * @fileoverview Kernel unit test for Mail step F8e `palette-run { command, asTask: true }` (§9.1):
 * opening a command's own form for "Run as a task" uses `confirmLabel: 'Run as a task'` and
 * filling that prompt dispatches `task-start { command, input }` instead of running the command inline.
 */

import { MemoryJournalSink } from '@lushly-dev/afd-core';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { describe, expect, it } from 'vitest';
import { createKernel } from '../kernel.js';
import { LocalAuthAdapter } from '../local-auth.js';
import { createFixedEnvironment } from '../testing.js';
import type { MountTransport } from '../types.js';
import type { TaskRecordV1 } from './tasks.js';

function createTaskFixtureTransport(): {
	transport: MountTransport;
	calls: Array<{ kind: 'inline' | 'task'; name: string; args: unknown }>;
} {
	const calls: Array<{ kind: 'inline' | 'task'; name: string; args: unknown }> = [];
	const transport: MountTransport = {
		async connect() {
			return { protocolVersion: '2026-07-28' };
		},
		async listTools() {
			return [
				{
					name: 'afd-help',
					description: 'List commands',
					inputSchema: { type: 'object', properties: {} },
				},
				{
					name: 'afd-detail',
					description: 'Describe commands',
					inputSchema: {
						type: 'object',
						properties: { commands: { type: 'array', items: { type: 'string' } } },
					},
				},
			];
		},
		async callTool(name, args) {
			if (name === 'afd-help') {
				const body = {
					success: true,
					data: {
						toolStrategy: 'hybrid',
						firstClassTools: ['mail-sync', 'mail-status', 'mail-draft-send'],
						commands: [
							{ name: 'mail-sync', title: 'Sync mail', description: 'Sync accounts' },
							{ name: 'mail-status', title: 'Mail status', description: 'Sync status' },
							{ name: 'mail-draft-send', title: 'Send draft', description: 'Send a draft' },
						],
					},
				};
				return {
					structuredContent: body,
					content: [{ type: 'text', text: JSON.stringify(body) }],
				};
			}
			if (name === 'afd-detail') {
				const asked = Array.isArray((args as { command?: unknown })?.command)
					? (args as { command: string[] }).command
					: [];
				const details: Record<string, Record<string, unknown>> = {
					'mail-sync': {
						name: 'mail-sync',
						title: 'Sync mail',
						description: 'Sync accounts',
						mutation: true,
						task: 'optional',
						inputSchema: {
							type: 'object',
							properties: {
								account: { type: 'integer', title: 'Account' },
							},
						},
						found: true,
						callable: true,
					},
					'mail-status': {
						name: 'mail-status',
						title: 'Mail status',
						description: 'Sync status',
						mutation: false,
						inputSchema: { type: 'object', properties: {} },
						found: true,
						callable: true,
					},
					'mail-draft-send': {
						name: 'mail-draft-send',
						title: 'Send draft',
						description: 'Send a draft',
						mutation: true,
						task: 'optional',
						approval: 'required',
						inputSchema: {
							type: 'object',
							properties: {
								draft: { type: 'string', title: 'Draft' },
							},
						},
						found: true,
						callable: true,
					},
				};
				const body = {
					success: true,
					data: asked.map((cmd) => details[cmd] ?? { name: cmd, found: false }),
				};
				return {
					structuredContent: body,
					content: [{ type: 'text', text: JSON.stringify(body) }],
				};
			}
			calls.push({ kind: 'inline', name, args });
			return { structuredContent: { success: true, data: { inline: true } } };
		},
		async callToolAsTask(name, args) {
			calls.push({ kind: 'task', name, args });
			return {
				task: {
					taskId: 'up_palette_1',
					status: 'working',
					statusMessage: 'syncing account 2',
					createdAt: new Date(1_700_000_000_000).toISOString(),
					ttlMs: 3_600_000,
					pollIntervalMs: 2_000,
				},
			};
		},
		async getTask(taskId) {
			return {
				taskId,
				status: 'working',
				statusMessage: 'syncing account 2',
				createdAt: new Date(1_700_000_000_000).toISOString(),
				ttlMs: 3_600_000,
				pollIntervalMs: 2_000,
			};
		},
		async cancelTask() {
			return { status: 'cancelled' };
		},
		async close() {},
	};
	return { transport, calls };
}

describe('F8e palette-run asTask', () => {
	it('opens the command form with Run as a task and dispatches task-start on fill', async () => {
		const { transport, calls } = createTaskFixtureTransport();
		const deployment = {
			deployment_version: 5 as const,
			generation: 'f8e-palette-run',
			workspace: { id: 'personal', name: 'Personal' },
			identity: { mode: 'local' as const },
			host: { kind: 'desktop' as const },
			apps: [
				{
					instance: 'mail',
					app: 'mail',
					package: 'apps/mail/',
					order: 1,
					prefix: 'mail',
					audience: 'person' as const,
					transport: 'http' as const,
					route: 'mounts/mail/mcp',
					tasks: true,
					commands: {
						'mail-sync': {
							expose: { palette: true, agent: true },
							task_state: 'mail-status',
						},
						'mail-status': {
							expose: { palette: true, agent: true },
						},
					},
				},
			],
		};

		const manifest = {
			manifest_version: 5,
			protocol: 1,
			plugin: {
				id: 'mail',
				title: 'Mail',
				version: '0.1.0',
				description: 'Mail fixture',
				kind: 'mounted',
				domains: ['mail'],
			},
			mount: { prefix: 'mail', transport: 'http' },
		};

		const kernel = await createKernel({
			store: new MemoryAdapter(),
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth: new LocalAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'desktop',
			deployment: deployment as never,
			ports: {
				baseUrl: 'http://127.0.0.1/',
				fetchJson: async () => manifest,
				fetchBytes: async () => new Uint8Array(),
				fetchText: async () => '',
				importNative: async () => ({ views: {} }) as never,
				openHandlerFrame: () => {
					throw new Error('unused');
				},
				openHandlerWorker: async () => {
					throw new Error('unused');
				},
				mountTransport: async () => transport,
			},
		});
		await kernel.startApps();
		await kernel.startInstances();

		const opened = await kernel.call<{ prompt: { overlayId: string } }>('palette-run', {
			command: 'mail-sync',
			asTask: true,
		});
		expect(opened.success, JSON.stringify(opened.error)).toBe(true);
		const overlayId = opened.data?.prompt.overlayId;
		expect(overlayId).toBeTruthy();

		const listedOverlays = await kernel.call<{
			overlays: Array<{ overlayId: string; input: { confirmLabel?: string } }>;
		}>('overlay-list', {});
		const prompt = listedOverlays.data?.overlays.find((o) => o.overlayId === overlayId);
		expect(prompt?.input.confirmLabel).toBe('Run as a task');

		const filled = await kernel.call<{ task: TaskRecordV1 }>('palette-run', {
			command: 'mail-sync',
			prompt: overlayId,
			input: { account: 2 },
		});
		expect(filled.success, JSON.stringify(filled.error)).toBe(true);
		expect(filled.data?.task.command).toBe('mail-sync');
		expect(filled.data?.task.state).toBe('working');
		expect(calls).toEqual([{ kind: 'task', name: 'mail-sync', args: { account: 2 } }]);

		await kernel.dispose();
	});

	it('refuses asTask on pack commands, suggestions, and filling an ordinary open prompt (ID 12)', async () => {
		const { transport, calls } = createTaskFixtureTransport();
		const deployment = {
			deployment_version: 5 as const,
			generation: 'f8e-palette-run-guards',
			workspace: { id: 'personal', name: 'Personal' },
			identity: { mode: 'local' as const },
			host: { kind: 'desktop' as const },
			apps: [
				{
					instance: 'mail',
					app: 'mail',
					package: 'apps/mail/',
					order: 1,
					prefix: 'mail',
					audience: 'person' as const,
					transport: 'http' as const,
					route: 'mounts/mail/mcp',
					tasks: true,
					commands: {
						'mail-sync': {
							expose: { palette: true, agent: true },
							task_state: 'mail-status',
						},
						'mail-status': {
							expose: { palette: true, agent: true },
						},
					},
				},
			],
		};
		const manifest = {
			manifest_version: 5,
			protocol: 1,
			plugin: {
				id: 'mail',
				title: 'Mail',
				version: '0.1.0',
				description: 'Mail fixture',
				kind: 'mounted',
				domains: ['mail'],
			},
			mount: { prefix: 'mail', transport: 'http' },
		};
		const kernel = await createKernel({
			store: new MemoryAdapter(),
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth: new LocalAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'desktop',
			deployment: deployment as never,
			ports: {
				baseUrl: 'http://127.0.0.1/',
				fetchJson: async () => manifest,
				fetchBytes: async () => new Uint8Array(),
				fetchText: async () => '',
				importNative: async () => ({ views: {} }) as never,
				openHandlerFrame: () => {
					throw new Error('unused');
				},
				openHandlerWorker: async () => {
					throw new Error('unused');
				},
				mountTransport: async () => transport,
			},
		});
		await kernel.startApps();
		await kernel.startInstances();

		const packRefused = await kernel.call('palette-run', {
			command: 'pack:mail:triage',
			asTask: true,
		});
		expect(packRefused.success).toBe(false);
		expect(packRefused.error?.code).toBe('VALIDATION_ERROR');

		const suggestionRefused = await kernel.call('palette-run', {
			command: 'mail-sync',
			suggestion: 'sug_123',
			asTask: true,
		});
		expect(suggestionRefused.success).toBe(false);
		expect(suggestionRefused.error?.code).toBe('VALIDATION_ERROR');

		// Open an ordinary (non-task) prompt, then try to fill it with asTask: true -> MUST refuse instead of silently ignoring.
		const ordinary = await kernel.call<{ prompt: { overlayId: string } }>('palette-run', {
			command: 'mail-sync',
		});
		expect(ordinary.success, JSON.stringify(ordinary.error)).toBe(true);
		const overlayId = ordinary.data?.prompt.overlayId;
		expect(overlayId).toBeTruthy();

		const fillWithAsTask = await kernel.call('palette-run', {
			command: 'mail-sync',
			prompt: overlayId,
			input: { account: 2 },
			asTask: true,
		});
		expect(fillWithAsTask.success).toBe(false);
		expect(fillWithAsTask.error?.code).toBe('VALIDATION_ERROR');
		expect(calls).toEqual([]);

		await kernel.dispose();
	});
});
