/**
 * @fileoverview Regression test for Mail F8c finding ID 11: copilot mounted tool descriptors expose
 * `task` and `taskState` (and describe task support / state command) so the model knows which
 * commands `task-start` takes and which command reads their work state (spec §6.7).
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import type { ManifestV5, ProjectionV5 } from '@lushly-dev/loam-manifest';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
import type { ToolDescriptorV1 } from '../copilot/types.js';
import { createKernel } from '../kernel.js';
import { createFixedEnvironment } from '../testing.js';
import type { KernelPorts, McpToolCallResult, MountTransport } from '../types.js';

const asResult = (body: unknown): McpToolCallResult => ({
	structuredContent: body,
	content: [{ type: 'text', text: JSON.stringify(body) }],
});

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (disposers.length > 0) await disposers.pop()?.();
});

describe('F8c ID 11: copilot tool descriptors carry task and taskState', () => {
	it('includes task support and taskState on mounted tool descriptors listed for the copilot model', async () => {
		let seenTools: ToolDescriptorV1[] = [];
		let done!: () => void;
		const finished = new Promise<void>((resolve) => {
			done = resolve;
		});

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
							firstClassTools: ['mail-sync', 'mail-required', 'mail-status'],
							commands: [
								{ name: 'mail-sync', description: 'Sync accounts' },
								{ name: 'mail-required', description: 'Heavy sync' },
								{ name: 'mail-status', description: 'Read mail status' },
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
							mutation: cmd !== 'mail-status',
							...(cmd === 'mail-sync' ? { task: 'optional' } : {}),
							...(cmd === 'mail-required' ? { task: 'required' } : {}),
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
			generation: 'id11-test',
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
						'mail-required': { expose: { agent: true, palette: true }, task_state: 'mail-status' },
						'mail-status': { expose: { agent: true, palette: true } },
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
			store: new MemoryAdapter(),
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'desktop',
			deployment,
			ports,
			copilot: {
				providers: [{ id: 'mock', kind: 'anthropic', model: 'm1' }],
				runner: {
					start(run) {
						void (async () => {
							seenTools = await run.agent.listCommands();
							run.settle({
								state: 'done',
								reply: 'ok',
								usage: { inputTokens: 1, outputTokens: 1 },
							});
							done();
						})();
					},
				},
			},
		});
		disposers.push(() => kernel.dispose());

		await kernel.call('auth-sign-in', {
			method: 'credentials',
			email: 'ada@example.com',
			password: 'dev',
		});
		await kernel.startInstances();

		const opened = await kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		expect(opened.success, JSON.stringify(opened.error)).toBe(true);
		const sent = await kernel.call('copilot-message-send', {
			session: opened.data?.session.id,
			text: 'hello',
		});
		expect(sent.success, JSON.stringify(sent.error)).toBe(true);
		await finished;

		const syncTool = seenTools.find((t) => t.name === 'mail-sync') as
			| (ToolDescriptorV1 & { task?: string; taskState?: string })
			| undefined;
		const reqTool = seenTools.find((t) => t.name === 'mail-required') as
			| (ToolDescriptorV1 & { task?: string; taskState?: string })
			| undefined;

		expect(syncTool).toBeDefined();
		expect(syncTool?.task === 'optional' || /task-start/i.test(syncTool?.description ?? '')).toBe(
			true
		);
		expect(
			syncTool?.taskState === 'mail-status' || (syncTool?.description ?? '').includes('mail-status')
		).toBe(true);

		expect(reqTool).toBeDefined();
		expect(reqTool?.task === 'required' || /task-start/i.test(reqTool?.description ?? '')).toBe(
			true
		);
		expect(
			reqTool?.taskState === 'mail-status' || (reqTool?.description ?? '').includes('mail-status')
		).toBe(true);
	});
});
