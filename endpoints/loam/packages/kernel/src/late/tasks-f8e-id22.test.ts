/**
 * Regression test for F8e finding ID 22: `palette-run { asTask: true }` preflights task eligibility
 * BEFORE opening an input form, and `listCommands()` omits `task` when the mount disables tasks or
 * the command requires approval/preview so the palette never offers "Run as a task".
 */
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { describe, expect, it } from 'vitest';
import { createKernel } from '../kernel.js';
import { LocalAuthAdapter } from '../local-auth.js';
import { createFixedEnvironment } from '../testing.js';
import type { MountTransport } from '../types.js';

function createFixtureTransport(): MountTransport {
	return {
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
							properties: { account: { type: 'integer', title: 'Account' } },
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
							properties: { draft: { type: 'string', title: 'Draft' } },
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
			return { structuredContent: { success: true, data: {} } };
		},
		async callToolAsTask() {
			return {
				task: {
					taskId: 'up_1',
					status: 'working',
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
				createdAt: new Date(1_700_000_000_000).toISOString(),
				ttlMs: 3_600_000,
			};
		},
		async cancelTask() {
			return { status: 'cancelled' };
		},
		async close() {},
	};
}

describe('F8e ID 22: palette-run task eligibility preflight and mount gating', () => {
	it('preflights task eligibility before opening a form and omits summary.task when ineligible', async () => {
		const bootWith = async (tasksEnabled: boolean) => {
			const transport = createFixtureTransport();
			const deployment = {
				deployment_version: 5 as const,
				generation: `f8e-id22-${String(tasksEnabled)}`,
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
						...(tasksEnabled ? { tasks: true } : {}),
						commands: {
							'mail-sync': { expose: { palette: true, agent: true }, task_state: 'mail-status' },
							'mail-status': { expose: { palette: true, agent: true } },
							'mail-draft-send': { expose: { palette: true, agent: true } },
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
			return kernel;
		};

		const enabled = await bootWith(true);
		try {
			expect(enabled.listCommands().find((c) => c.name === 'mail-sync')?.task).toBe('optional');
			expect(
				enabled.listCommands().find((c) => c.name === 'mail-draft-send')?.task
			).toBeUndefined();

			const nonTask = await enabled.call('palette-run', { command: 'mail-status', asTask: true });
			expect(nonTask.success).toBe(false);
			expect(nonTask.error?.code).toBe('HOST_LOAM_TASK_NOT_SUPPORTED');

			const approvalHeld = await enabled.call('palette-run', {
				command: 'mail-draft-send',
				asTask: true,
			});
			expect(approvalHeld.success).toBe(false);
			expect(approvalHeld.error?.code).toBe('HOST_LOAM_TASK_NOT_SUPPORTED');

			const overlays = await enabled.call<{ overlays: unknown[] }>('overlay-list', {});
			expect(overlays.data?.overlays).toEqual([]);
		} finally {
			await enabled.dispose();
		}

		const disabled = await bootWith(false);
		try {
			expect(disabled.listCommands().find((c) => c.name === 'mail-sync')?.task).toBeUndefined();
			const refused = await disabled.call('palette-run', { command: 'mail-sync', asTask: true });
			expect(refused.success).toBe(false);
			expect(refused.error?.code).toBe('HOST_LOAM_TASK_NOT_SUPPORTED');

			const overlays = await disabled.call<{ overlays: unknown[] }>('overlay-list', {});
			expect(overlays.data?.overlays).toEqual([]);
		} finally {
			await disabled.dispose();
		}
	});
});
