/**
 * @fileoverview Regression test for Mail F8c finding ID 8: under `suggest` autonomy, an agent's
 * `task-start` stores a task suggestion so running it via `palette-run` dispatches `task-start`
 * (succeeding on a `required` command instead of calling it directly and failing `HOST_LOAM_TASK_REQUIRED`).
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { type CommandResult, MemoryJournalSink } from '@lushly-dev/afd-core';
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

describe('F8c ID 8: running a task suggestion dispatches task-start', () => {
	it('runs a suggested task-start on a required command via task-start instead of direct call', async () => {
		const clockMs = Date.parse('2026-12-08T09:00:00Z');
		let directCalls = 0;
		let taskCalls = 0;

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
							firstClassTools: ['mail-required'],
							commands: [{ name: 'mail-required', description: 'Required task' }],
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
							task: 'required',
							inputSchema: {
								type: 'object',
								properties: { account: { type: 'integer' } },
								additionalProperties: false,
							},
							found: true,
							callable: true,
						})),
					});
				}
				directCalls += 1;
				throw Object.assign(new Error('MOUNT_TASK_REQUIRED'), { code: 'MOUNT_TASK_REQUIRED' });
			},
			async callToolAsTask() {
				taskCalls += 1;
				const info: McpTaskInfo = {
					taskId: 'up_id8_1',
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
			async cancelTask() {},
			async close() {},
		};

		const deployment: ProjectionV5 = {
			deployment_version: 5,
			generation: 'id8-test',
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
					commands: { 'mail-required': { expose: { agent: true, palette: true } } },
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

		let suggestedId = '';
		let done!: () => void;
		const finished = new Promise<void>((resolve) => {
			done = resolve;
		});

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
			copilot: {
				providers: [{ id: 'mock', kind: 'anthropic', model: 'm1' }],
				runner: {
					start(run) {
						void (async () => {
							const res = await run.agent.call('task-start', {
								command: 'mail-required',
								input: { account: 3 },
							});
							suggestedId =
								(res.error?.details as { suggestion?: string } | undefined)?.suggestion ?? '';
							run.settle({
								state: 'done',
								reply: 'suggested',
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
		await kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'mail',
			command: 'mail-required',
			mode: 'suggest',
		});

		const session = await kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		expect(session.success, JSON.stringify(session.error)).toBe(true);
		const sent = await kernel.call('copilot-message-send', {
			session: session.data?.session.id,
			text: 'run required sync',
		});
		expect(sent.success, JSON.stringify(sent.error)).toBe(true);
		await finished;
		expect(suggestedId).toMatch(/^sug_/);

		// Person opens and runs the suggestion through palette-run.
		const opened = await kernel.call<{ prompt: { overlayId: string } }>('palette-run', {
			command: 'mail-required',
			suggestion: suggestedId,
		});
		expect(opened.success, JSON.stringify(opened.error)).toBe(true);
		const ran = (await kernel.call('palette-run', {
			command: 'mail-required',
			prompt: opened.data?.prompt.overlayId,
			input: { account: 3 },
		})) as CommandResult<{ task: TaskRecordV1 }>;

		expect(ran.success, JSON.stringify(ran.error)).toBe(true);
		expect(ran.data?.task.command).toBe('mail-required');
		expect(taskCalls).toBe(1);
		expect(directCalls).toBe(0);
	});
});
